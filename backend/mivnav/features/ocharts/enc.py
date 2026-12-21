# SPDX-License-Identifier: GPL-2.0-only
"""Free official ENC (S-57) charts from the public catalogues OpenCPN's
chart downloader uses — the catalogue half: which catalogues exist, what
charts each lists, fetched when the sailor browses them (downloading
charts needs the internet anyway; a short-lived cache only saves refetching
while browsing). Installing them is :mod:`.enc_install`.

The list of catalogues is OpenCPN's own ``chart_sources.xml``
(plugins/chartdldr_pi/data/, GPLv2), fetched on demand. Only ENC catalogues are offered (no raster, CM93,
S-63 or anything encrypted).

The catalogue XML comes in three shapes, all handled the way chartdldr_pi
reads them (src/chartcatalog.cpp, ``ChartCatalog::ParseNoaaFullXml``):

- ``EncProductCatalog*`` — NOAA: one ``<cell>`` per ENC cell, with
  edition/update numbers, zip size and coverage polygons.
- ``RncProductCatalog*`` — the chartcatalogs project (European inland
  ENCs, …): one ``<chart>`` per zip, which may hold many cells; only a
  zip date to tell versions apart, no size, no coverage.
- ``IENC*ProductCatalog`` — US Army Corps of Engineers inland ENCs: one
  ``<Cell>`` per cell, an edition, a posting date and a bounding box.

See docs/architecture/enc-catalogues.md.
"""

from __future__ import annotations

import json
import logging
import re
import threading
import time
import xml.etree.ElementTree as ET
from dataclasses import asdict, dataclass, field
from functools import lru_cache
from pathlib import Path
from urllib.parse import urlparse

import httpx

log = logging.getLogger(__name__)

#: OpenCPN's list of chart catalogues (chartdldr_pi), fetched on request.
SOURCES_URL = (
    "https://raw.githubusercontent.com/OpenCPN/OpenCPN/master/"
    "plugins/chartdldr_pi/data/chart_sources.xml"
)
SOURCES_FILE = "chart_sources.xml"
#: How long a fetched list / catalogue is reused before asking again.
SOURCES_TTL_S = 24 * 3600.0
CATALOG_TTL_S = 3600.0
#: NOAA's whole-US catalogue (10.5 MB): offered last, flagged large.
LARGE_CATALOGS = {"noaa-all"}


class EncError(Exception):
    pass


# -- providers ----------------------------------------------------------------


@dataclass(frozen=True)
class Provider:
    """Who publishes a catalogue, and on what terms. Charts of one provider
    are installed into one chart set (see :mod:`.enc_install`)."""

    id: str
    name: str
    licence: str = ""
    terms_url: str = ""


#: Providers known by host. A catalogue from any other host is its own
#: provider, named after the catalogue, with its terms left to the
#: publisher (the chartcatalogs files say nothing about licences).
KNOWN_PROVIDERS: dict[str, Provider] = {
    "charts.noaa.gov": Provider(
        "noaa",
        "NOAA Office of Coast Survey",
        "Public domain (US government work)",
        "https://nauticalcharts.noaa.gov/charts/noaa-enc.html",
    ),
    "ienccloud.us": Provider(
        "usace",
        "US Army Corps of Engineers",
        "Public domain (US government work)",
        "https://ienccloud.us/",
    ),
}

_SLUG = re.compile(r"[^a-z0-9]+")
_ID_OK = re.compile(r"^[a-z0-9][a-z0-9-]*$")
_STEM_SUFFIXES = re.compile(r"(_?encprodcat|productscatalog|_?catalog)$", re.IGNORECASE)


def _slug(text: str) -> str:
    return _SLUG.sub("-", text.lower()).strip("-")


def known_provider(url: str) -> Provider | None:
    host = (urlparse(url).hostname or "").lower()
    for domain, provider in KNOWN_PROVIDERS.items():
        if host == domain or host.endswith("." + domain):
            return provider
    return None


def catalog_id_for(url: str) -> str:
    """A stable id for a catalogue, from its URL — stored in installed sets'
    markers, so it must not depend on anything but the URL.

    ``…/ENCs/13CGD_ENCProdCat.xml`` → ``noaa-13cgd``, ``…/ENCProdCat.xml``
    → ``noaa-all``, ``…/NL_IENC_Catalog.xml`` → ``nl-ienc``,
    ``…/IENCU37ProductsCatalog.xml`` → ``usace-iencu37``.
    """
    parsed = urlparse(url)
    stem = Path(parsed.path).stem
    core = _slug(_STEM_SUFFIXES.sub("", stem))
    known = known_provider(url)
    if known is not None:
        return f"{known.id}-{core or 'all'}"
    return core or _slug(stem) or "catalog"


# -- the list of catalogues ---------------------------------------------------


@dataclass(frozen=True)
class EncCatalog:
    """One catalogue from ``chart_sources.xml``."""

    id: str
    label: str
    #: Where it sits in OpenCPN's tree, e.g. ``USA - NOAA & Inland charts / ENC / by States``.
    section: str
    url: str
    provider: Provider

    @property
    def group(self) -> str:
        """The chart set this catalogue's charts are installed into."""
        return self.provider.id

    def as_dict(self) -> dict:
        return {
            "id": self.id,
            "label": self.label,
            "section": self.section,
            "url": self.url,
            "group": self.group,
            "provider": asdict(self.provider),
            "large": self.id in LARGE_CATALOGS,
        }


def _is_enc(kind: str | None, name: str) -> bool:
    """ENC catalogues only. Most entries say ``<type>ENC</type>``; the
    USACE inland ones have no type at all, and one Brazilian inland ENC
    catalogue is typed RNC — so a missing or wrong type falls back to the
    name. Raster (RNC), basemaps, MBTiles and the like never say ENC."""
    if (kind or "").strip().upper() == "ENC":
        return True
    return "ENC" in re.split(r"[^A-Za-z]+", name)


def parse_sources(xml_bytes: bytes) -> list[EncCatalog]:
    """The ENC catalogues in an OpenCPN ``chart_sources.xml``."""
    try:
        root = ET.fromstring(xml_bytes)
    except ET.ParseError as e:
        raise EncError(f"unreadable list of chart catalogues: {e}") from e
    out: list[EncCatalog] = []
    seen: set[str] = set()

    def walk(section: ET.Element, path: list[str]) -> None:
        name = (section.findtext("name") or "").strip()
        here = [*path, name] if name else path
        for cat in section.findall("catalogs/catalog"):
            label = (cat.findtext("name") or "").strip()
            url = (cat.findtext("location") or "").strip()
            if not url or not _is_enc(cat.findtext("type"), f"{label} {name}"):
                continue
            cid = catalog_id_for(url)
            if cid in seen or not _ID_OK.match(cid):
                continue
            seen.add(cid)
            provider = known_provider(url) or Provider(cid, label)
            out.append(EncCatalog(cid, label, " / ".join(here), url, provider))
        for sub in section.findall("sections/section"):
            walk(sub, here)

    for top in root.findall("sections/section"):
        walk(top, [])
    # The small district/state catalogues first; the whole-US one last.
    out.sort(key=lambda c: c.id in LARGE_CATALOGS)
    return out


# -- charts -------------------------------------------------------------------


@dataclass
class EncChart:
    """One downloadable chart (one zip) in a catalogue."""

    id: str
    title: str
    url: str
    #: What a change of means "a new version": NOAA's ``edtn.updn``, the
    #: zip date elsewhere. Compared for equality only.
    version: str
    edition: str = ""
    update: str = ""
    #: Issue/posting date, ``YYYY-MM-DD``, or "".
    date: str = ""
    scale: int | None = None
    #: "" when the catalogue does not say; NOAA marks withdrawn cells ``Cancelled``.
    status: str = ""
    #: Zip size in bytes; None when the catalogue does not say.
    size: int | None = None
    #: ``[w, s, e, n]`` degrees, or None.
    bbox: list[float] | None = None
    #: Coverage rings of ``[lon, lat]`` pairs, or None.
    coverage: list[list[list[float]]] | None = None
    #: Smaller catalogues of the same publisher that also list this chart
    #: (NOAA: its state and Coast Guard district catalogue ids) — what the
    #: update check fetches instead of the whole-US file.
    also_in: list[str] = field(default_factory=list)

    @property
    def withdrawn(self) -> bool:
        return self.status.lower() == "cancelled"

    def as_dict(self, coverage: bool = True) -> dict:
        d = asdict(self)
        d.pop("also_in")
        if not coverage:
            d.pop("coverage")
        d["withdrawn"] = self.withdrawn
        return d


@dataclass
class CatalogContents:
    title: str
    #: The catalogue's own creation date/time, as it states it.
    created: str
    charts: list[EncChart] = field(default_factory=list)

    def by_id(self) -> dict[str, EncChart]:
        return {c.id: c for c in self.charts}


def _text(el: ET.Element, path: str) -> str:
    return (el.findtext(path) or "").strip()


def _int(text: str) -> int | None:
    try:
        return int(text)
    except ValueError:
        return None


def _float(text: str) -> float | None:
    try:
        return float(text)
    except ValueError:
        return None


def _bbox_of(rings: list[list[list[float]]]) -> list[float] | None:
    pts = [p for ring in rings for p in ring]
    if not pts:
        return None
    lons = [p[0] for p in pts]
    lats = [p[1] for p in pts]
    return [min(lons), min(lats), max(lons), max(lats)]


def _date_from_stamp(stamp: str) -> str:
    """``20261221_004956`` or ``2026-12-21T05:49:56Z`` → ``2026-12-21``."""
    m = re.match(r"^(\d{4})-?(\d{2})-?(\d{2})", stamp)
    return f"{m.group(1)}-{m.group(2)}-{m.group(3)}" if m else ""


def _us_date(text: str) -> str:
    """USACE's ``MM/DD/YYYY`` → ``YYYY-MM-DD``."""
    m = re.match(r"^(\d{1,2})/(\d{1,2})/(\d{4})$", text)
    return f"{m.group(3)}-{int(m.group(1)):02d}-{int(m.group(2)):02d}" if m else ""


_SIZE = re.compile(r"^([\d.]+)\s*([KMG]?B)$", re.IGNORECASE)
_SIZE_UNIT = {"B": 1, "KB": 1e3, "MB": 1e6, "GB": 1e9}


def _human_size(text: str) -> int | None:
    m = _SIZE.match(text.strip())
    if not m:
        return None
    try:
        return int(float(m.group(1)) * _SIZE_UNIT[m.group(2).upper()])
    except ValueError:
        return None


def _parse_noaa_cell(cell: ET.Element) -> EncChart | None:
    name = _text(cell, "name")
    url = _text(cell, "zipfile_location")
    if not name or not url:
        return None
    rings = []
    for panel in cell.findall("cov/panel"):
        ring = []
        for v in panel.findall("vertex"):
            lat, lon = _float(_text(v, "lat")), _float(_text(v, "long"))
            if lat is not None and lon is not None:
                ring.append([round(lon, 5), round(lat, 5)])
        if len(ring) >= 3:
            rings.append(ring)
    edtn, updn = _text(cell, "edtn"), _text(cell, "updn")
    return EncChart(
        id=name,
        title=_text(cell, "lname") or name,
        url=url,
        version=f"{edtn}.{updn}",
        edition=edtn,
        update=updn,
        date=_text(cell, "isdt") or _text(cell, "uadt"),
        scale=_int(_text(cell, "cscale")),
        status=_text(cell, "status"),
        size=_int(_text(cell, "zipfile_size")),
        bbox=_bbox_of(rings),
        coverage=rings or None,
        also_in=[f"noaa-{_slug(st.text or '')}" for st in cell.findall("states/state")]
        + [f"noaa-{int(d.text):02d}cgd" for d in cell.findall("coast_guard_districts/coast_guard_district")
           if (d.text or "").strip().isdigit()],
    )


def _parse_rnc_style_chart(chart: ET.Element) -> EncChart | None:
    number = _text(chart, "number")
    url = _text(chart, "zipfile_location")
    if not number or not url:
        return None
    stamp = _text(chart, "zipfile_datetime_iso8601") or _text(chart, "zipfile_datetime")
    return EncChart(
        id=number,
        title=_text(chart, "title") or number,
        url=url,
        version=stamp,
        date=_date_from_stamp(stamp),
    )


def _parse_ienc_cell(cell: ET.Element) -> EncChart | None:
    name = _text(cell, "name")
    url = _text(cell, "s57_file/location")
    if not name or not url:
        return None
    river = _text(cell, "river_name")
    start, end = _text(cell, "location/from"), _text(cell, "location/to")
    where = " – ".join(p for p in (start, end) if p)
    title = ": ".join(p for p in (river, where) if p) or name
    edition = _text(cell, "edition")
    posted = _us_date(_text(cell, "s57_file/date_posted"))
    n, s, e, w = (_float(_text(cell, f"area/{k}")) for k in ("north", "south", "east", "west"))
    bbox = coverage = None
    if None not in (n, s, e, w):
        bbox = [w, s, e, n]
        coverage = [[[w, s], [e, s], [e, n], [w, n], [w, s]]]
    return EncChart(
        id=name,
        title=title,
        url=url,
        version=f"{edition}@{posted}",
        edition=edition,
        date=posted,
        size=_human_size(_text(cell, "s57_file/file_size")),
        bbox=bbox,  # type: ignore[arg-type]
        coverage=coverage,  # type: ignore[arg-type]
    )


def parse_catalog(xml_bytes: bytes) -> CatalogContents:
    """Any of the three catalogue shapes (see the module docstring)."""
    try:
        root = ET.fromstring(xml_bytes)
    except ET.ParseError as e:
        raise EncError(f"unreadable chart catalogue: {e}") from e
    tag = root.tag
    if tag.startswith("EncProductCatalog"):
        parse, child = _parse_noaa_cell, "cell"
    elif tag.startswith("RncProductCatalog"):
        parse, child = _parse_rnc_style_chart, "chart"
    elif tag.startswith("IENC") and tag.endswith("ProductCatalog"):
        parse, child = _parse_ienc_cell, "Cell"
    else:
        raise EncError(f"not a chart catalogue this version understands (<{tag}>)")
    header = root.find("Header")
    title = _text(header, "title") if header is not None else ""
    created = " ".join(
        p for p in (_text(header, "date_created"), _text(header, "time_created")) if p
    ) if header is not None else ""
    charts: list[EncChart] = []
    seen: dict[str, int] = {}
    for el in root.findall(child):
        chart = parse(el)
        if chart is None:
            continue
        # The chartcatalogs files repeat a number now and then: keep both.
        n = seen.get(chart.id, 0)
        seen[chart.id] = n + 1
        if n:
            chart.id = f"{chart.id}~{n + 1}"
        charts.append(chart)
    return CatalogContents(title=title, created=created, charts=charts)


@lru_cache(maxsize=4)
def _parse_file(path: str, mtime_ns: int, size: int) -> CatalogContents:
    """Parsed once per file version: NOAA's whole-US catalogue is 10 MB."""
    del mtime_ns, size  # cache key only
    return parse_catalog(Path(path).read_bytes())


# -- fetching and the on-disk cache ------------------------------------------


@dataclass
class Fetched:
    """A catalogue file, and how fresh our copy of it is."""

    path: Path
    fetched_at: float
    etag: str = ""
    last_modified: str = ""
    #: Why the last attempt to refresh it failed, "" if it did not.
    error: str = ""


class EncCatalogs:
    """The catalogues, fetched on demand into ``cache_dir``
    (``<data_root>/enc-catalogs``) and reused for a short while
    (:data:`CATALOG_TTL_S`) so browsing does not refetch. A failed fetch
    falls back to an older copy if there is one, with the error reported.
    """

    #: (read, connect). The whole-US catalogue is 10 MB over a slow uplink.
    DEFAULT_TIMEOUT = httpx.Timeout(60.0, connect=10.0)

    _locks: dict[str, threading.Lock] = {}
    _locks_guard = threading.Lock()

    def __init__(self, cache_dir: Path, http: httpx.Client | None = None) -> None:
        self.cache_dir = cache_dir
        self._http = http or httpx.Client(timeout=self.DEFAULT_TIMEOUT, follow_redirects=True)

    # -- sources --

    def sources(self, refresh: bool = False) -> list[EncCatalog]:
        """The ENC catalogues, fetched when the copy is missing or older than
        :data:`SOURCES_TTL_S` (or ``refresh``)."""
        path = self.cache_dir / SOURCES_FILE
        got = self._fetched(SOURCES_FILE)
        error = ""
        if refresh or not path.is_file() or time.time() - got.fetched_at > SOURCES_TTL_S:
            error = self._fetch(SOURCES_FILE, SOURCES_URL, validate=parse_sources).error
        try:
            return parse_sources(path.read_bytes())
        except OSError:
            raise EncError(error or "no list of chart catalogues") from None

    def sources_info(self) -> dict:
        meta = self._read_meta(SOURCES_FILE)
        return {"fetched_at": meta.get("fetched_at") if meta else None}

    def refresh_sources(self) -> list[EncCatalog]:
        """Fetch OpenCPN's current list; keep it only if it parses."""
        got = self._fetch(SOURCES_FILE, SOURCES_URL, validate=parse_sources)
        if got.error:
            raise EncError(got.error)
        return self.sources()

    def sources_cached(self) -> list[EncCatalog]:
        """The list as last fetched, never fetching (the updater's lookup)."""
        try:
            return parse_sources((self.cache_dir / SOURCES_FILE).read_bytes())
        except (OSError, EncError):
            return []

    def catalog(self, catalog_id: str) -> EncCatalog:
        for cat in self.sources():
            if cat.id == catalog_id:
                return cat
        raise EncError(f"unknown chart catalogue {catalog_id!r}")

    # -- catalogue contents --

    def contents(
        self, cat: EncCatalog, refresh: bool = False
    ) -> tuple[CatalogContents, Fetched]:
        """A catalogue's charts. Fetches when ``refresh`` is set, or the copy
        is missing or older than :data:`CATALOG_TTL_S`; a failed fetch falls back to the cached copy (with
        the error in the returned :class:`Fetched`), and raises only when
        there is none at all."""
        name = f"{cat.id}.xml"
        path = self.cache_dir / name
        got = self._fetched(name)
        if refresh or not path.is_file() or time.time() - got.fetched_at > CATALOG_TTL_S:
            got = self._fetch(name, cat.url, validate=parse_catalog)
        if not path.is_file():
            raise EncError(got.error or f"catalogue {cat.id} was never downloaded")
        st = path.stat()
        return _parse_file(str(path), st.st_mtime_ns, st.st_size), got

    def cached_at(self, catalog_id: str) -> float | None:
        meta = self._read_meta(f"{catalog_id}.xml")
        return meta.get("fetched_at") if meta else None

    # -- plumbing --

    def _lock(self, name: str) -> threading.Lock:
        key = str(self.cache_dir / name)
        with self._locks_guard:
            return self._locks.setdefault(key, threading.Lock())

    def _meta_path(self, name: str) -> Path:
        return self.cache_dir / f"{name}.meta.json"

    def _read_meta(self, name: str) -> dict | None:
        try:
            data = json.loads(self._meta_path(name).read_text())
        except (OSError, ValueError):
            return None
        return data if isinstance(data, dict) else None

    def _fetched(self, name: str, error: str = "") -> Fetched:
        meta = self._read_meta(name) or {}
        return Fetched(
            path=self.cache_dir / name,
            fetched_at=float(meta.get("fetched_at") or 0.0),
            etag=str(meta.get("etag") or ""),
            last_modified=str(meta.get("last_modified") or ""),
            error=error,
        )

    def _fetch(self, name: str, url: str, validate) -> Fetched:
        """Conditional GET into the cache. Written to a temp file, parsed,
        and only then renamed over the old copy: a truncated or garbled
        download never replaces a good catalogue."""
        with self._lock(name):
            path = self.cache_dir / name
            meta = self._read_meta(name) if path.is_file() else None
            headers = {}
            if meta and meta.get("etag"):
                headers["If-None-Match"] = meta["etag"]
            elif meta and meta.get("last_modified"):
                headers["If-Modified-Since"] = meta["last_modified"]
            try:
                resp = self._http.get(url, headers=headers)
                if resp.status_code == 304 and meta is not None:
                    meta["fetched_at"] = time.time()
                    self._write_meta(name, meta)
                    return self._fetched(name)
                resp.raise_for_status()
                body = resp.content
                validate(body)
            except (httpx.HTTPError, EncError) as e:
                log.info("chart catalogue %s not refreshed: %s", url, e)
                return self._fetched(name, error=f"cannot fetch {url}: {e}")
            self.cache_dir.mkdir(parents=True, exist_ok=True)
            tmp = path.with_name(f".{name}.tmp")
            tmp.write_bytes(body)
            tmp.replace(path)
            self._write_meta(
                name,
                {
                    "url": url,
                    "fetched_at": time.time(),
                    "etag": resp.headers.get("etag", ""),
                    "last_modified": resp.headers.get("last-modified", ""),
                },
            )
            return self._fetched(name)

    def _write_meta(self, name: str, meta: dict) -> None:
        self.cache_dir.mkdir(parents=True, exist_ok=True)
        tmp = self._meta_path(name).with_name(f".{name}.meta.tmp")
        tmp.write_text(json.dumps(meta, indent=2) + "\n")
        tmp.replace(self._meta_path(name))


def cache_dir_for(sets_dir: Path) -> Path:
    """``<data_root>/enc-catalogs`` — the set store is ``<data_root>/ocharts``."""
    return sets_dir.parent / "enc-catalogs"
