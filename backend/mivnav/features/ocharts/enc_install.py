# SPDX-License-Identifier: GPL-2.0-only
"""Installing charts from the ENC catalogues (:mod:`.enc`) into the set
store: one chart set per provider, cells flat, built in a staging
directory and renamed into place in one step.

The set layout (the contract with the S-57 reader):

- one directory under the set store, ``enc-<provider>-<YYYYMMDD-HHMMSS>``;
- every cell flat in it: ``<CELL>.000`` plus its updates ``<CELL>.001``,
  ``<CELL>.002``… as siblings (the zips' ``ENC_ROOT/<CELL>/…`` tree is
  flattened); text/picture files a cell refers to (``*.TXT``, ``*.TIF``
  from the cell's own directory) beside them; ``CATALOG.031`` and the
  zips' readme/licence files are left out;
- :data:`MARKER` (``.enc-source.json``): provider, catalogues, and per
  chart its catalogue, version, edition/update, date, URL and the files it
  brought;
- ``Chartinfo.txt``: only a title and date for the set list.

Adding, updating or removing charts builds a *new* directory: the
unchanged charts' files are hard-linked from the current set, only new or
changed charts are downloaded, and the previous set is deleted once the
new one is in place. A half-finished install is never visible as a set.
See docs/architecture/enc-catalogues.md.
"""

from __future__ import annotations

import json
import logging
import os
import re
import shutil
import tempfile
import time
import zipfile
from collections.abc import Callable, Iterable
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path, PurePosixPath

import httpx

from .enc import CatalogContents, EncCatalog, EncChart, EncError, Provider

log = logging.getLogger(__name__)

MARKER = ".enc-source.json"
SOURCE_ID = "enc-catalog"
MARKER_FORMAT = 1

#: Free space wanted per downloaded byte: the zip, the cells unpacked
#: (S-57 compresses about 3:1), and slack.
DISK_FACTOR = 5
DISK_RESERVE = 200_000_000

#: An S-57 cell or update: ``US5WA17M.000``, ``US5WA17M.001``… — but not
#: the exchange set's ``CATALOG.031``, which has the same shape of name.
CELL_FILE = re.compile(r"^(?!catalog\.)[A-Za-z0-9_-]{1,32}\.\d{3}$", re.IGNORECASE)
#: Files a cell refers to by name (TXTDSC/NTXTDS, PICREP), kept beside it.
SIDE_SUFFIXES = {".txt", ".tif", ".tiff"}
#: Uncompressed bytes one zip may unpack to — a guard, not a real limit
#: (NOAA's largest cell is ~10 MB).
MAX_UNPACKED_PER_ZIP = 4_000_000_000

STAGING_PREFIX = ".enc-staging-"
_STAGING_NAME = re.compile(rf"^{re.escape(STAGING_PREFIX)}(\d+)-[A-Za-z0-9_]+$")
_SET_NAME = re.compile(r"^enc-(.+)-\d{8}-\d{6}$")

#: ``progress(state=…, progress=…, detail=…)`` — the installer's status update.
Progress = Callable[..., None]


class EncInstallError(Exception):
    pass


# -- installed sets -----------------------------------------------------------


def read_marker(set_dir: Path) -> dict | None:
    try:
        data = json.loads((set_dir / MARKER).read_text())
    except (OSError, ValueError):
        return None
    if not isinstance(data, dict) or data.get("source") != SOURCE_ID:
        return None
    if not isinstance(data.get("charts"), dict):
        return None
    return data


def installed_sets(sets_dir: Path, group: str | None = None) -> list[tuple[Path, dict]]:
    """Installed ENC sets, oldest first (by the marker's install time, name
    as tiebreak), optionally of one provider."""
    if not sets_dir.is_dir():
        return []
    found = []
    for d in sorted(sets_dir.iterdir()):
        if not d.is_dir() or d.name.startswith("."):
            continue
        marker = read_marker(d)
        if marker is None or (group is not None and marker.get("group") != group):
            continue
        found.append((d, marker))
    found.sort(key=lambda p: (str(p[1].get("installed_at", "")), p[0].name))
    return found


def installed_set(sets_dir: Path, group: str) -> tuple[Path, dict] | None:
    """The newest installed set of one provider."""
    found = installed_sets(sets_dir, group)
    return found[-1] if found else None


def installed_charts(sets_dir: Path, group: str) -> dict[str, dict]:
    current = installed_set(sets_dir, group)
    return dict(current[1]["charts"]) if current else {}


# -- planning -----------------------------------------------------------------


@dataclass
class Plan:
    """What one install job does to one provider's set."""

    provider: Provider
    #: Catalogue id → its entry, for every catalogue a chart below comes from.
    catalogs: dict[str, EncCatalog] = field(default_factory=dict)
    #: (catalogue id, chart) to download — new, or a newer version.
    download: list[tuple[str, EncChart]] = field(default_factory=list)
    #: Installed chart ids to drop.
    remove: list[str] = field(default_factory=list)
    #: Asked for, but already installed at the catalogue's version.
    current: list[str] = field(default_factory=list)
    #: Asked for, but installed in another provider's set: never twice.
    elsewhere: list[str] = field(default_factory=list)

    @property
    def group(self) -> str:
        return self.provider.id

    @property
    def download_bytes(self) -> int:
        return sum(c.size or 0 for _, c in self.download)

    @property
    def unknown_sizes(self) -> int:
        return sum(1 for _, c in self.download if c.size is None)

    @property
    def empty(self) -> bool:
        return not self.download and not self.remove

    def summary(self) -> dict:
        return {
            "group": self.group,
            "download": [c.id for _, c in self.download],
            "remove": list(self.remove),
            "current": list(self.current),
            "elsewhere": list(self.elsewhere),
            "download_bytes": self.download_bytes,
            "unknown_sizes": self.unknown_sizes,
        }


def plan_install(
    sets_dir: Path,
    catalog: EncCatalog,
    contents: CatalogContents,
    add: Iterable[str] = (),
    remove: Iterable[str] = (),
    force: bool = False,
) -> Plan:
    """Check a request against the catalogue and the installed set. Raises
    :class:`EncInstallError` for anything it will not do: unknown or
    withdrawn charts. A chart whose cell is already installed in another
    provider's set is skipped (``elsewhere``), never installed twice."""
    plan = Plan(provider=catalog.provider, catalogs={catalog.id: catalog})
    installed = installed_charts(sets_dir, catalog.group)
    other = cells_elsewhere(sets_dir, catalog.group)
    by_id = contents.by_id()
    add = list(dict.fromkeys(add))
    remove = list(dict.fromkeys(remove))
    unknown = [i for i in add if i not in by_id]
    if unknown:
        raise EncInstallError(f"not in {catalog.label}: {', '.join(unknown[:10])}")
    for chart_id in add:
        chart = by_id[chart_id]
        if chart.withdrawn:
            raise EncInstallError(f"{chart.id} has been withdrawn by its publisher")
        if chart_id in other:
            plan.elsewhere.append(chart_id)
            continue
        have = installed.get(chart_id)
        if have is not None and have.get("version") == chart.version and not force:
            plan.current.append(chart_id)
            continue
        plan.download.append((catalog.id, chart))
    missing = [i for i in remove if i not in installed]
    if missing:
        raise EncInstallError(f"not installed: {', '.join(missing[:10])}")
    plan.remove = [i for i in remove if i not in add]
    return plan


def cells_elsewhere(sets_dir: Path, group: str) -> dict[str, str]:
    """Cell name → provider name, for the cells installed in *other*
    providers' ENC sets (newest set of each)."""
    newest: dict[str, dict] = {}
    for _, marker in installed_sets(sets_dir):
        newest[str(marker.get("group", ""))] = marker
    out: dict[str, str] = {}
    for g, marker in newest.items():
        if g == group:
            continue
        name = (marker.get("provider") or {}).get("name") or g
        for entry in marker["charts"].values():
            for f in entry.get("files", []):
                if f.endswith(".000"):
                    out.setdefault(f[:-4], name)
    return out


def check_disk(sets_dir: Path, plan: Plan) -> None:
    need = plan.download_bytes * DISK_FACTOR + DISK_RESERVE
    probe = sets_dir if sets_dir.exists() else sets_dir.parent
    while not probe.exists() and probe != probe.parent:
        probe = probe.parent
    free = shutil.disk_usage(probe).free
    if free < need:
        raise EncInstallError(
            f"not enough disk space: {free / 1e6:.0f} MB free, about {need / 1e6:.0f} MB needed"
        )


def find_updates(
    installed: dict[str, dict], contents: dict[str, CatalogContents]
) -> tuple[list[tuple[str, EncChart]], list[str]]:
    """Installed charts whose catalogue lists another version: ``(updates,
    withdrawn ids)``. A chart its catalogue no longer lists, or lists as
    withdrawn, is reported, never removed — that is the sailor's call.
    A chart is looked up in its own catalogue, else in a smaller one that
    also lists it (``also_in``); catalogues missing from ``contents`` (not
    fetched, not reachable) are skipped, and only the chart's own catalogue
    can say it was withdrawn by leaving it out."""
    updates: list[tuple[str, EncChart]] = []
    withdrawn: list[str] = []
    for chart_id, entry in sorted(installed.items()):
        cat_id = entry.get("catalog", "")
        own = cat_id in contents
        if not own:
            cat_id = next((c for c in entry.get("also_in", []) if c in contents), "")
            if not cat_id:
                continue
        chart = contents[cat_id].by_id().get(chart_id)
        if chart is None and not own:
            continue
        if chart is None or chart.withdrawn:
            withdrawn.append(chart_id)
            continue
        if chart.version != entry.get("version"):
            updates.append((cat_id, chart))
    return updates, withdrawn


def check_catalogs(installed: dict[str, dict], known: set[str], large: set[str]) -> list[str]:
    """Which catalogues the update check fetches for these charts: a chart's
    own catalogue unless that is a large one (NOAA's whole-US, 10.5 MB) and
    smaller ones also list it; then the fewest small catalogues covering
    them (greedy set cover over ``also_in``)."""
    picked: set[str] = set()
    todo: dict[str, set[str]] = {}
    for chart_id, entry in installed.items():
        own = str(entry.get("catalog", ""))
        small = {c for c in entry.get("also_in", []) if c in known and c not in large}
        if own not in large or not small:
            picked.add(own)
        else:
            todo[chart_id] = small
    for chart_id in [c for c, cands in todo.items() if cands & picked]:
        del todo[chart_id]
    while todo:
        counts: dict[str, int] = {}
        for cands in todo.values():
            for c in cands:
                counts[c] = counts.get(c, 0) + 1
        # Ties go to a state over a Coast Guard district: measured
        # 2026-12-21, WA 0.44 MB vs 13 CGD 0.76 MB, FL 1.0 vs 07 CGD 1.5.
        best = max(sorted(counts), key=lambda c: (counts[c], not c.endswith("cgd")))
        picked.add(best)
        todo = {k: v for k, v in todo.items() if best not in v}
    return sorted(picked)


# -- the job ------------------------------------------------------------------


def is_iso8211(path: Path) -> bool:
    """An S-57 file starts with an ISO 8211 DDR leader: a five-digit record
    length, then interchange level ``3`` and leader id ``L``."""
    try:
        with path.open("rb") as fh:
            head = fh.read(24)
    except OSError:
        return False
    return len(head) == 24 and head[:5].isdigit() and head[5:7] == b"3L"


def extract_cells(zip_path: Path, dest: Path, skip: frozenset[str] | set[str] = frozenset()) -> list[str]:
    """Unpack the cells (and their side files) of one chart zip flat into
    ``dest``; return the file names written. Every member is written by
    *name only* — directories in the zip never become paths on disk.
    Each file goes through a temp file and ``os.replace``: ``dest`` holds
    hard links into the installed set, which must never be written
    through. Cells (and their updates) named in ``skip`` — installed in
    another provider's set — are left out."""
    written: list[str] = []
    skipped = False
    with zipfile.ZipFile(zip_path) as zf:
        members = [m for m in zf.infolist() if not m.is_dir()]
        if sum(m.file_size for m in members) > MAX_UNPACKED_PER_ZIP:
            raise EncInstallError(f"{zip_path.name} unpacks to more than is plausible")
        cell_dirs = {
            str(PurePosixPath(m.filename).parent)
            for m in members
            if CELL_FILE.match(PurePosixPath(m.filename).name)
        }
        for m in members:
            p = PurePosixPath(m.filename)
            name = p.name
            if CELL_FILE.match(name):
                if PurePosixPath(name).stem.upper() in skip:
                    skipped = True
                    continue
            elif p.suffix.lower() in SIDE_SUFFIXES and str(p.parent) in cell_dirs:
                if name.upper() in ("README.TXT", "USERAGREEMENT.TXT"):
                    continue
            else:
                continue
            tmp = dest / f".{name}.part"
            with zf.open(m) as src, tmp.open("wb") as out:
                shutil.copyfileobj(src, out, 1 << 20)
            if CELL_FILE.match(name) and not is_iso8211(tmp):
                tmp.unlink()
                raise EncInstallError(f"{name} in {zip_path.name} is not an S-57 file")
            os.replace(tmp, dest / name)
            if name not in written:
                written.append(name)
    if not any(n.endswith(".000") for n in written) and not skipped:
        raise EncInstallError("no S-57 base cell (.000) in the download")
    return written


def _link_or_copy(src: Path, dst: Path) -> None:
    try:
        os.link(src, dst)
    except OSError:
        shutil.copy2(src, dst)


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _set_id(sets_dir: Path, group: str, when: datetime) -> str:
    """Dated, so successive versions of a provider's set never collide."""
    stamp = when.timestamp()
    while True:
        moment = datetime.fromtimestamp(stamp, timezone.utc)
        set_id = f"enc-{group}-{moment.strftime('%Y%m%d-%H%M%S')}"
        if not (sets_dir / set_id).exists():
            return set_id
        stamp += 1


def sweep_stale_staging(data_root: Path) -> None:
    """Remove staging dirs a crashed server left behind (pid not alive)."""
    try:
        entries = list(data_root.iterdir())
    except OSError:
        return
    for entry in entries:
        m = _STAGING_NAME.match(entry.name)
        if m is None or not entry.is_dir():
            continue
        pid = int(m.group(1))
        if pid == os.getpid():
            continue
        try:
            os.kill(pid, 0)
            continue  # alive
        except ProcessLookupError:
            pass
        except (PermissionError, OverflowError):
            continue
        shutil.rmtree(entry, ignore_errors=True)
        log.info("removed stale ENC staging dir %s", entry)


class EncInstallJob:
    """Carries out one :class:`Plan`. Run by the installer's worker thread
    (:meth:`Installer.install_job`), which owns the status it reports to."""

    #: Attempts per zip: the boat's uplink drops out, a retry is cheap.
    ATTEMPTS = 3

    def __init__(
        self,
        sets_dir: Path,
        plan: Plan,
        http: httpx.Client,
        on_done: Callable[[], None] = lambda: None,
        retry_wait: float = 2.0,
    ) -> None:
        self.sets_dir = sets_dir
        self.plan = plan
        self._http = http
        self._on_done = on_done
        self._retry_wait = retry_wait

    def __call__(self, progress: Progress) -> str:
        data_root = self.sets_dir.parent
        data_root.mkdir(parents=True, exist_ok=True)
        sweep_stale_staging(data_root)
        check_disk(self.sets_dir, self.plan)
        # Beside the set store, so the final step is a rename, not a copy.
        staging = Path(tempfile.mkdtemp(prefix=f"{STAGING_PREFIX}{os.getpid()}-", dir=data_root))
        try:
            return self._run(staging, progress)
        finally:
            shutil.rmtree(staging, ignore_errors=True)

    def _run(self, staging: Path, progress: Progress) -> str:
        plan = self.plan
        group = plan.group
        current = installed_set(self.sets_dir, group)
        old_dir, old_marker = current if current else (None, {"charts": {}})
        old_charts: dict[str, dict] = dict(old_marker.get("charts", {}))
        when = _now()
        set_id = _set_id(self.sets_dir, group, when)
        new_dir = staging / set_id
        new_dir.mkdir()

        # Charts that stay as they are: their files, linked.
        replacing = {c.id for _, c in plan.download}
        charts: dict[str, dict] = {}
        for chart_id, entry in old_charts.items():
            if chart_id in replacing or chart_id in plan.remove:
                continue
            assert old_dir is not None
            for name in entry.get("files", []):
                src = old_dir / name
                if src.is_file() and not (new_dir / name).exists():
                    _link_or_copy(src, new_dir / name)
            charts[chart_id] = entry

        failed: dict[str, str] = {}
        total = plan.download_bytes
        done_bytes = 0
        n = len(plan.download)
        skip = {k.upper() for k in cells_elsewhere(self.sets_dir, group)}
        for i, (cat_id, chart) in enumerate(plan.download):
            progress(
                state="download",
                detail=f"{plan.provider.name}: {chart.id} ({i + 1} of {n})",
                progress=int(100 * (done_bytes / total if total else i / n)),
            )
            zip_path = staging / "chart.zip"
            try:
                self._download(chart.url, zip_path)
                files = extract_cells(zip_path, new_dir, skip)
            except (httpx.HTTPError, OSError, zipfile.BadZipFile, EncInstallError) as e:
                log.warning("ENC chart %s not installed: %s", chart.id, e)
                failed[chart.id] = str(e)
                # An update that failed keeps the version installed before.
                if chart.id in old_charts and old_dir is not None:
                    entry = old_charts[chart.id]
                    for name in entry.get("files", []):
                        if (old_dir / name).is_file() and not (new_dir / name).exists():
                            _link_or_copy(old_dir / name, new_dir / name)
                    charts[chart.id] = entry
                continue
            finally:
                zip_path.unlink(missing_ok=True)
            done_bytes += chart.size or 0
            if files:  # else every cell of it is in another provider's set
                charts[chart.id] = _chart_entry(cat_id, chart, files, when)

        if plan.download and len(failed) == n and not plan.remove:
            raise EncInstallError(_failed_text(failed, n))

        progress(state="parse", progress=100, detail=f"{plan.provider.name}: installing")
        retired = [d for d, _ in installed_sets(self.sets_dir, group)]
        if charts:
            catalogs = dict(old_marker.get("catalogs", {}))
            for cat in plan.catalogs.values():
                catalogs[cat.id] = {"url": cat.url, "label": cat.label, "section": cat.section}
            used = {e.get("catalog") for e in charts.values()}
            _write_marker(new_dir, plan.provider, {k: v for k, v in catalogs.items() if k in used},
                          charts, when)
            (new_dir / "Chartinfo.txt").write_text(
                f"ChartInfo:{set_title(plan.provider)};{when.date().isoformat()}\n"
            )
            self.sets_dir.mkdir(parents=True, exist_ok=True)
            os.rename(new_dir, self.sets_dir / set_id)
        else:
            set_id = ""
        for d in retired:
            try:
                shutil.rmtree(d)
            except OSError as e:
                log.error("could not remove the previous ENC set %s: %s", d.name, e)
        self._on_done()
        if failed:
            raise EncInstallError(_failed_text(failed, n))
        log.info(
            "ENC %s: %d charts installed as %s (%d downloaded, %d removed)",
            group, len(charts), set_id or "(none)", n, len(plan.remove),
        )
        return set_id

    def _download(self, url: str, dest: Path) -> None:
        last: Exception | None = None
        for attempt in range(self.ATTEMPTS):
            try:
                with self._http.stream("GET", url) as resp:
                    resp.raise_for_status()
                    with dest.open("wb") as out:
                        for chunk in resp.iter_bytes(1 << 16):
                            out.write(chunk)
                return
            except httpx.HTTPStatusError as e:
                if e.response.status_code < 500:
                    raise
                last = e
            except httpx.TransportError as e:
                last = e
            if attempt + 1 < self.ATTEMPTS:
                time.sleep(self._retry_wait * (attempt + 1))
        assert last is not None
        raise last


def set_title(provider: Provider) -> str:
    """``NOAA Office of Coast Survey ENC``; a catalogue label that already
    says ENC (``Germany Inland ENC Charts``) as it is."""
    name = provider.name.replace(";", ",")
    return name if "ENC" in name.split() else f"{name} ENC"


def _failed_text(failed: dict[str, str], n: int) -> str:
    sample = "; ".join(f"{k}: {v}" for k, v in list(failed.items())[:3])
    more = f" (and {len(failed) - 3} more)" if len(failed) > 3 else ""
    return f"{len(failed)} of {n} charts could not be downloaded — {sample}{more}"


def _chart_entry(cat_id: str, chart: EncChart, files: list[str], when: datetime) -> dict:
    return {
        "catalog": cat_id,
        "title": chart.title,
        "version": chart.version,
        "edition": chart.edition,
        "update": chart.update,
        "date": chart.date,
        "url": chart.url,
        "size": chart.size,
        "scale": chart.scale,
        "bbox": chart.bbox,
        "also_in": list(chart.also_in),
        "files": sorted(files),
        "installed_at": when.isoformat(timespec="seconds"),
    }


def _write_marker(
    set_dir: Path, provider: Provider, catalogs: dict, charts: dict, when: datetime
) -> None:
    (set_dir / MARKER).write_text(
        json.dumps(
            {
                "source": SOURCE_ID,
                "format": MARKER_FORMAT,
                "group": provider.id,
                "provider": {
                    "id": provider.id,
                    "name": provider.name,
                    "licence": provider.licence,
                    "terms_url": provider.terms_url,
                },
                "installed_at": when.isoformat(timespec="seconds"),
                "catalogs": catalogs,
                "charts": dict(sorted(charts.items())),
            },
            indent=2,
        )
        + "\n"
    )


def set_group(set_id: str) -> str | None:
    """``enc-noaa-20261221-082911`` → ``noaa``."""
    m = _SET_NAME.match(set_id)
    return m.group(1) if m else None
