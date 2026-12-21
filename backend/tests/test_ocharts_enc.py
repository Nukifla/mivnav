# SPDX-License-Identifier: GPL-2.0-only
"""ENC charts from the OpenCPN chart catalogues (``enc.py``, ``enc_install.py``).

Offline: the catalogues are trimmed copies of the real ones (NOAA's
``ENCProdCat.xml``/``13CGD_ENCProdCat.xml``, chartcatalogs'
``NL_IENC_Catalog.xml``, USACE's ``IENCU37ProductsCatalog.xml``, and
OpenCPN's ``chart_sources.xml``) under ``tests/fixtures/enc/``; the zips are
built here, with the NOAA layout (``ENC_ROOT/<CELL>/<CELL>.000`` …) and a
stand-in cell that has a real ISO 8211 leader.
"""

from __future__ import annotations

import io
import json
import os
import time
import zipfile
from pathlib import Path

import httpx
import pytest

from mivnav.features.ocharts import editions, enc, enc_install
from mivnav.features.ocharts.install import Installer
from mivnav.features.ocharts.service import OchartsService
from mivnav.features.ocharts.updates import Updater

FIXTURES = Path(__file__).parent / "fixtures" / "enc"
NOAA_XML = (FIXTURES / "noaa_ENCProdCat.xml").read_bytes()
NL_XML = (FIXTURES / "NL_IENC_Catalog.xml").read_bytes()
IENC_XML = (FIXTURES / "IENCU37ProductsCatalog.xml").read_bytes()
SOURCES_XML = (FIXTURES / "chart_sources.xml").read_bytes()

NOAA_URL = "https://www.charts.noaa.gov/ENCs/ENCProdCat.xml"
NOAA_ZIP = "https://www.charts.noaa.gov/ENCs/{}.zip"


def cell_bytes(tag: str = "") -> bytes:
    """A DDR leader as S-57 files start (``…3LE1 09…``), then filler."""
    return b"001203LE1 0900073 ! 3404" + tag.encode() + b"\x1e" * 40


def noaa_zip(cell: str, updates: int = 1, tag: str = "") -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr(f"ENC_ROOT/{cell}/{cell}.000", cell_bytes(tag))
        for n in range(1, updates + 1):
            zf.writestr(f"ENC_ROOT/{cell}/{cell}.{n:03d}", cell_bytes(f"{tag}u{n}"))
        zf.writestr(f"ENC_ROOT/{cell}/{cell[:-1]}A.TXT", "notes")
        zf.writestr("ENC_ROOT/CATALOG.031", "catalog")
        zf.writestr("ENC_ROOT/README.TXT", "readme")
        zf.writestr("ENC_ROOT/USERAGREEMENT.TXT", "agreement")
    return buf.getvalue()


def with_version(xml: bytes, cell: str, edtn: str, updn: str) -> bytes:
    """The catalogue, with one cell's edition/update changed."""
    import xml.etree.ElementTree as ET

    root = ET.fromstring(xml)
    for c in root.findall("cell"):
        if c.findtext("name") == cell:
            c.find("edtn").text = edtn  # type: ignore[union-attr]
            c.find("updn").text = updn  # type: ignore[union-attr]
    return ET.tostring(root)


class Server:
    """A MockTransport over a dict of URL → body; records every GET."""

    def __init__(self, files: dict[str, bytes]) -> None:
        self.files = dict(files)
        self.asked: list[str] = []
        self.down = False

    def handler(self, request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        self.asked.append(url)
        if self.down:
            raise httpx.ConnectError("no route to host")
        body = self.files.get(url)
        if body is None and url.endswith("_ENCProdCat.xml"):
            # NOAA's district/state catalogues: here, the same cells as "All".
            body = self.files.get(NOAA_URL)
        if body is None:
            return httpx.Response(404)
        etag = f'"{hash(body) & 0xFFFFFFFF:x}"'
        if request.headers.get("if-none-match") == etag:
            return httpx.Response(304, headers={"etag": etag})
        return httpx.Response(200, content=body, headers={"etag": etag})

    def client(self) -> httpx.Client:
        return httpx.Client(transport=httpx.MockTransport(self.handler))

    def zips(self) -> list[str]:
        return [u for u in self.asked if u.endswith(".zip")]


def noaa_server() -> Server:
    files = {NOAA_URL: NOAA_XML}
    for cell in ("US5WA1BE", "US5WA4KT", "US5WA3CB", "US1EEZ1M"):
        files[NOAA_ZIP.format(cell)] = noaa_zip(cell)
    return Server(files)


@pytest.fixture()
def service(tmp_path: Path) -> OchartsService:
    return OchartsService(
        sets_dir=tmp_path / "data" / "ocharts",
        daemon_dir=tmp_path / "daemon",
        work_dir=tmp_path / "work",
        s52_path=tmp_path / "no-s52-data",
        warm_overview=False,
    )


def catalogs_for(service: OchartsService, server: Server) -> enc.EncCatalogs:
    store = enc.EncCatalogs(enc.cache_dir_for(service.sets_dir), http=server.client())
    store.cache_dir.mkdir(parents=True, exist_ok=True)
    (store.cache_dir / enc.SOURCES_FILE).write_bytes(SOURCES_XML)
    store._write_meta(enc.SOURCES_FILE, {"fetched_at": time.time()})
    return store


def wait(installer: Installer, timeout: float = 30.0) -> dict:
    deadline = time.time() + timeout
    while time.time() < deadline:
        if not installer.busy():
            st = installer.status()
            if st["state"] in ("done", "error"):
                return st
        time.sleep(0.02)
    raise TimeoutError(installer.status())


def install(
    service: OchartsService,
    server: Server,
    add: list[str] = (),  # type: ignore[assignment]
    remove: list[str] = (),  # type: ignore[assignment]
    refresh: bool = False,
) -> dict:
    store = catalogs_for(service, server)
    cat = store.catalog("noaa-all")
    contents, _ = store.contents(cat, refresh=refresh)
    plan = enc_install.plan_install(service.sets_dir, cat, contents, add, remove)
    installer = Installer(service, http=server.client())
    installer.install_job(
        "test", enc_install.EncInstallJob(service.sets_dir, plan, installer.http, retry_wait=0)
    )
    return wait(installer)


def listing(service: OchartsService) -> dict[str, list[str]]:
    return {
        d.name: sorted(p.name for p in d.iterdir())
        for d in sorted(service.sets_dir.iterdir())
    }


# -- the list of catalogues ----------------------------------------------------


def test_only_enc_catalogues_are_offered_with_stable_ids() -> None:
    cats = {c.id: c for c in enc.parse_sources(SOURCES_XML)}
    assert {"noaa-all", "noaa-13cgd", "noaa-wa", "noaa-15region"} <= set(cats)
    assert {"nl-ienc", "de-ienc", "euris-ienc", "usace-iencu37", "usace-iencbuoy"} <= set(cats)
    # Typed RNC upstream but an inland ENC catalogue by name and contents.
    assert "br-ienc" in cats
    # Raster, basemaps, MBTiles: never.
    assert not {"nz-rnc", "pilot", "gshhg", "osmshp", "noaa-mbtiles", "br-rnc"} & set(cats)
    assert all("RNC" not in c.label.split() for c in cats.values())
    noaa = cats["noaa-13cgd"]
    assert noaa.group == "noaa"
    assert noaa.provider.licence.startswith("Public domain")
    assert noaa.section == "USA - NOAA & Inland charts / ENC / by Coast Guard Districts"
    assert cats["usace-iencu37"].group == "usace"
    # Not a known publisher: its own set, its terms left to it.
    assert cats["nl-ienc"].group == "nl-ienc" and cats["nl-ienc"].provider.licence == ""


def test_the_list_is_fetched_on_demand_and_reused_for_a_day(tmp_path: Path) -> None:
    server = Server({enc.SOURCES_URL: SOURCES_XML.replace(b"All ENCs", b"Every ENC")})
    store = enc.EncCatalogs(tmp_path / "cache", http=server.client())
    assert store.catalog("noaa-all").section.endswith("Every ENC")
    store.sources()
    assert server.asked == [enc.SOURCES_URL]
    # The whole-US catalogue is offered last, flagged large.
    cats = store.sources()
    noaa = [c.id for c in cats if c.group == "noaa"]
    assert noaa[-1] == "noaa-all" and noaa[0] != "noaa-all"
    assert cats[[c.id for c in cats].index("noaa-all")].as_dict()["large"] is True


def test_no_list_and_offline_is_an_error(tmp_path: Path) -> None:
    server = Server({})
    server.down = True
    with pytest.raises(enc.EncError, match="cannot fetch"):
        enc.EncCatalogs(tmp_path / "cache", http=server.client()).sources()


# -- parsing ------------------------------------------------------------------


def test_noaa_cells_carry_edition_update_size_and_coverage() -> None:
    charts = enc.parse_catalog(NOAA_XML).by_id()
    cell = charts["US5WA4KT"]
    assert cell.version == "1.0" and cell.edition == "1" and cell.update == "0"
    assert cell.size == 7912 and cell.scale is not None
    assert cell.url == NOAA_ZIP.format("US5WA4KT")
    assert cell.coverage and len(cell.coverage[0]) >= 4
    w, s, e, n = cell.bbox  # type: ignore[misc]
    assert -125 < w < e < -116 and 45 < s < n < 50
    assert charts["US1EEZ1M"].withdrawn


def test_chartcatalogs_and_usace_shapes() -> None:
    nl = enc.parse_catalog(NL_XML)
    assert nl.title == "Netherlands Inland ENC Charts"
    first = nl.charts[0]
    assert first.id == "0" and first.size is None and first.coverage is None
    assert first.version.endswith("Z") and first.date == first.version[:10]

    ienc = enc.parse_catalog(IENC_XML).charts[0]
    assert ienc.id == "U37AG001"
    assert ienc.title.startswith("Allegheny: ")
    assert ienc.size == 7_700_000
    assert ienc.version.startswith(ienc.edition + "@") and ienc.date.count("-") == 2
    assert ienc.bbox and ienc.coverage


def test_a_repeated_chart_number_is_kept_not_merged() -> None:
    xml = (
        b"<RncProductCatalogChartCatalogs><Header><title>t</title></Header>"
        b"<chart><number>7</number><zipfile_location>http://x/a.zip</zipfile_location></chart>"
        b"<chart><number>7</number><zipfile_location>http://x/b.zip</zipfile_location></chart>"
        b"</RncProductCatalogChartCatalogs>"
    )
    assert [c.id for c in enc.parse_catalog(xml).charts] == ["7", "7~2"]


def test_what_is_not_a_catalogue_is_refused() -> None:
    with pytest.raises(enc.EncError):
        enc.parse_catalog(b"<html><body>maintenance</body></html>")
    with pytest.raises(enc.EncError):
        enc.parse_catalog(b"<EncProductCatalog><cell>")


# -- the on-disk cache --------------------------------------------------------


def test_catalogue_is_cached_and_used_offline(service: OchartsService) -> None:
    server = noaa_server()
    store = catalogs_for(service, server)
    cat = store.catalog("noaa-all")
    contents, fetched = store.contents(cat)
    assert len(contents.charts) == 4 and not fetched.error and fetched.fetched_at > 0
    # Cached: no second request unless asked.
    store.contents(cat)
    assert server.asked.count(NOAA_URL) == 1
    # Refresh is conditional: an unchanged catalogue costs a 304.
    store.contents(cat, refresh=True)
    assert server.asked.count(NOAA_URL) == 2
    # At sea: the refresh fails, the last copy still answers.
    server.down = True
    contents, fetched = store.contents(cat, refresh=True)
    assert len(contents.charts) == 4 and "cannot fetch" in fetched.error


def test_a_garbled_download_never_replaces_a_good_catalogue(service: OchartsService) -> None:
    server = noaa_server()
    store = catalogs_for(service, server)
    cat = store.catalog("noaa-all")
    store.contents(cat)
    server.files[NOAA_URL] = b"<html>502 Bad Gateway</html>"
    contents, fetched = store.contents(cat, refresh=True)
    assert len(contents.charts) == 4 and fetched.error


def test_never_fetched_and_offline_is_an_error(service: OchartsService) -> None:
    server = noaa_server()
    server.down = True
    store = catalogs_for(service, server)
    with pytest.raises(enc.EncError, match="cannot fetch"):
        store.contents(store.catalog("noaa-all"))


# -- install ------------------------------------------------------------------


def test_install_lays_cells_out_flat_with_provenance(service: OchartsService) -> None:
    server = noaa_server()
    st = install(service, server, add=["US5WA4KT", "US5WA3CB"])
    assert st["state"] == "done", st
    set_id = st["set_id"]
    assert set_id.startswith("enc-noaa-")
    assert listing(service) == {
        set_id: sorted(
            [
                ".enc-source.json",
                "Chartinfo.txt",
                "US5WA3CA.TXT",
                "US5WA3CB.000",
                "US5WA3CB.001",
                "US5WA4KA.TXT",
                "US5WA4KT.000",
                "US5WA4KT.001",
            ]
        )
    }
    marker = json.loads((service.sets_dir / set_id / ".enc-source.json").read_text())
    assert marker["source"] == "enc-catalog" and marker["group"] == "noaa"
    assert marker["provider"]["licence"].startswith("Public domain")
    assert marker["catalogs"]["noaa-all"]["url"] == NOAA_URL
    entry = marker["charts"]["US5WA4KT"]
    assert entry["catalog"] == "noaa-all"
    assert (entry["edition"], entry["update"], entry["version"]) == ("1", "0", "1.0")
    assert entry["url"] == NOAA_ZIP.format("US5WA4KT")
    assert entry["files"] == ["US5WA4KA.TXT", "US5WA4KT.000", "US5WA4KT.001"]
    assert entry["date"]
    # The set list shows a name, not the directory.
    assert service.get(set_id).name == "NOAA Office of Coast Survey ENC"  # type: ignore[union-attr]
    # No staging left beside the store.
    assert [p.name for p in service.sets_dir.parent.iterdir() if p.name.startswith(".enc")] == []


def test_adding_charts_downloads_only_the_new_ones(service: OchartsService) -> None:
    server = noaa_server()
    first = install(service, server, add=["US5WA4KT"])["set_id"]
    server.asked.clear()
    st = install(service, server, add=["US5WA4KT", "US5WA3CB"])
    assert st["state"] == "done"
    assert server.zips() == [NOAA_ZIP.format("US5WA3CB")]
    # One set per provider: the previous one is gone.
    assert list(listing(service)) == [st["set_id"]] and st["set_id"] != first
    assert editions.set_key(st["set_id"]) == editions.set_key(first) == "enc-noaa"


def test_an_update_replaces_only_the_changed_chart(service: OchartsService) -> None:
    server = noaa_server()
    install(service, server, add=["US5WA4KT", "US5WA3CB"])
    # NOAA issues update 2 of US5WA3CB; its new zip has two update files.
    server.files[NOAA_URL] = with_version(NOAA_XML, "US5WA3CB", "1", "2")
    server.files[NOAA_ZIP.format("US5WA3CB")] = noaa_zip("US5WA3CB", updates=2, tag="new")
    store = catalogs_for(service, server)
    contents, _ = store.contents(store.catalog("noaa-all"), refresh=True)
    installed = enc_install.installed_charts(service.sets_dir, "noaa")
    updates, withdrawn = enc_install.find_updates(installed, {"noaa-all": contents})
    assert [c.id for _, c in updates] == ["US5WA3CB"] and withdrawn == []

    server.asked.clear()
    st = install(service, server, add=["US5WA4KT", "US5WA3CB"])
    assert st["state"] == "done"
    assert server.zips() == [NOAA_ZIP.format("US5WA3CB")]
    files = listing(service)[st["set_id"]]
    assert "US5WA3CB.002" in files and "US5WA4KT.000" in files
    marker = enc_install.read_marker(service.sets_dir / st["set_id"])
    assert marker["charts"]["US5WA3CB"]["version"] == "1.2"  # type: ignore[index]
    assert marker["charts"]["US5WA4KT"]["version"] == "1.0"  # type: ignore[index]


def test_a_new_edition_drops_the_old_update_files(service: OchartsService) -> None:
    server = noaa_server()
    server.files[NOAA_ZIP.format("US5WA3CB")] = noaa_zip("US5WA3CB", updates=3)
    install(service, server, add=["US5WA3CB"])
    server.files[NOAA_URL] = with_version(NOAA_XML, "US5WA3CB", "2", "0")
    server.files[NOAA_ZIP.format("US5WA3CB")] = noaa_zip("US5WA3CB", updates=0, tag="ed2")
    st = install(service, server, add=["US5WA3CB"], refresh=True)
    assert [f for f in listing(service)[st["set_id"]] if f.startswith("US5WA3CB")] == [
        "US5WA3CB.000"
    ]


def test_hard_links_never_write_through_to_the_previous_set(
    service: OchartsService, tmp_path: Path
) -> None:
    server = noaa_server()
    first = install(service, server, add=["US5WA4KT", "US5WA3CB"])["set_id"]
    keep = tmp_path / "keep"
    os.link(service.sets_dir / first / "US5WA4KT.000", keep)
    before = keep.read_bytes()
    server.files[NOAA_URL] = with_version(NOAA_XML, "US5WA4KT", "1", "1")
    server.files[NOAA_ZIP.format("US5WA4KT")] = noaa_zip("US5WA4KT", tag="changed")
    install(service, server, add=["US5WA4KT"], refresh=True)
    assert keep.read_bytes() == before


def test_remove_charts(service: OchartsService) -> None:
    server = noaa_server()
    install(service, server, add=["US5WA4KT", "US5WA3CB"])
    st = install(service, server, remove=["US5WA3CB"])
    assert st["state"] == "done"
    files = listing(service)[st["set_id"]]
    assert not [f for f in files if f.startswith("US5WA3C")]
    # Removing the last chart removes the set.
    st = install(service, server, remove=["US5WA4KT"])
    assert st["state"] == "done" and st["set_id"] == ""
    assert listing(service) == {}


def test_a_failed_download_installs_nothing(service: OchartsService) -> None:
    server = noaa_server()
    del server.files[NOAA_ZIP.format("US5WA4KT")]
    st = install(service, server, add=["US5WA4KT"])
    assert st["state"] == "error" and "could not be downloaded" in st["error"]
    assert not service.sets_dir.exists() or listing(service) == {}


def test_a_failed_update_keeps_the_installed_version(service: OchartsService) -> None:
    server = noaa_server()
    install(service, server, add=["US5WA4KT", "US5WA3CB"])
    server.files[NOAA_URL] = with_version(NOAA_XML, "US5WA3CB", "1", "2")
    server.files[NOAA_URL] = with_version(server.files[NOAA_URL], "US5WA4KT", "1", "1")
    server.files[NOAA_ZIP.format("US5WA4KT")] = noaa_zip("US5WA4KT", tag="new")
    del server.files[NOAA_ZIP.format("US5WA3CB")]
    st = install(service, server, add=["US5WA4KT", "US5WA3CB"], refresh=True)
    assert st["state"] == "error" and "1 of 2" in st["error"]
    (set_id,) = listing(service)
    marker = enc_install.read_marker(service.sets_dir / set_id)
    assert marker["charts"]["US5WA4KT"]["version"] == "1.1"  # type: ignore[index]
    assert marker["charts"]["US5WA3CB"]["version"] == "1.0"  # type: ignore[index]
    assert "US5WA3CB.000" in listing(service)[set_id]


def test_a_zip_without_s57_cells_is_refused(service: OchartsService) -> None:
    server = noaa_server()
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr("ENC_ROOT/US5WA4KT/US5WA4KT.000", b"<html>not a cell</html>")
    server.files[NOAA_ZIP.format("US5WA4KT")] = buf.getvalue()
    st = install(service, server, add=["US5WA4KT"])
    assert st["state"] == "error" and "not an S-57 file" in st["error"]


def test_zip_paths_never_leave_the_set(tmp_path: Path) -> None:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr("../../evil/US5EVIL1.000", cell_bytes())
    (tmp_path / "z.zip").write_bytes(buf.getvalue())
    (tmp_path / "out").mkdir()
    assert enc_install.extract_cells(tmp_path / "z.zip", tmp_path / "out") == ["US5EVIL1.000"]
    assert (tmp_path / "out" / "US5EVIL1.000").is_file()
    assert not (tmp_path.parent / "evil").exists()


# -- what an install may not do --------------------------------------------------


def test_withdrawn_and_unknown_charts_are_refused(service: OchartsService) -> None:
    store = catalogs_for(service, noaa_server())
    cat = store.catalog("noaa-all")
    contents, _ = store.contents(cat)
    with pytest.raises(enc_install.EncInstallError, match="withdrawn"):
        enc_install.plan_install(service.sets_dir, cat, contents, ["US1EEZ1M"])
    with pytest.raises(enc_install.EncInstallError, match="not in"):
        enc_install.plan_install(service.sets_dir, cat, contents, ["US9NOPE1"])
    with pytest.raises(enc_install.EncInstallError, match="not installed"):
        enc_install.plan_install(service.sets_dir, cat, contents, remove=["US5WA4KT"])


def test_a_cell_in_another_providers_set_is_not_installed_twice(service: OchartsService) -> None:
    server = noaa_server()
    install(service, server, add=["US5WA4KT"])
    # Another provider's catalogue (a chartcatalogs-style zip) that holds the
    # same cell plus one of its own.
    other_url = "https://example.invalid/other.zip"
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr("US5WA4KT.000", cell_bytes("dup"))
        zf.writestr("US5WA4KT.001", cell_bytes("dupu"))
        zf.writestr("XX5OWN01.000", cell_bytes("own"))
    server.files[other_url] = buf.getvalue()
    provider = enc.Provider("other", "Other")
    cat = enc.EncCatalog("other", "Other", "s", "https://example.invalid/c.xml", provider)
    chart = enc.EncChart(id="1", title="t", url=other_url, version="v")
    plan = enc_install.Plan(provider=provider, catalogs={"other": cat}, download=[("other", chart)])
    installer = Installer(service, http=server.client())
    installer.install_job("t", enc_install.EncInstallJob(service.sets_dir, plan, installer.http))
    assert wait(installer)["state"] == "done"
    other = [d for d in listing(service) if d.startswith("enc-other-")][0]
    assert [f for f in listing(service)[other] if not f.startswith((".", "Chart"))] == ["XX5OWN01.000"]
    # And a catalogue row for it says where it is installed.
    noaa_cat = catalogs_for(service, server).catalog("noaa-all")
    assert enc_install.cells_elsewhere(service.sets_dir, "other") == {
        "US5WA4KT": "NOAA Office of Coast Survey"
    }
    contents, _ = catalogs_for(service, server).contents(noaa_cat)
    plan = enc_install.plan_install(service.sets_dir, noaa_cat, contents, ["US5WA4KT"])
    assert plan.current == ["US5WA4KT"]  # its own provider: just current


def test_update_check_uses_small_catalogues_not_the_whole_us() -> None:
    known = {"noaa-all", "noaa-wa", "noaa-or", "noaa-13cgd"}
    installed = {
        "A": {"catalog": "noaa-all", "also_in": ["noaa-wa", "noaa-13cgd"]},
        "C": {"catalog": "noaa-all", "also_in": ["noaa-wa", "noaa-13cgd"]},
    }
    # A tie between a state and its district goes to the (smaller) state.
    assert enc_install.check_catalogs(installed, known, {"noaa-all"}) == ["noaa-wa"]
    installed["B"] = {"catalog": "noaa-or", "also_in": ["noaa-or", "noaa-13cgd"]}
    # B's own catalogue is small: used as is, and it covers nothing else.
    assert enc_install.check_catalogs(installed, known, {"noaa-all"}) == ["noaa-or", "noaa-wa"]
    # A chart no smaller catalogue lists: the big one is unavoidable for it.
    installed["D"] = {"catalog": "noaa-all", "also_in": []}
    assert "noaa-all" in enc_install.check_catalogs(installed, known, {"noaa-all"})


def test_updater_checks_a_state_catalogue_instead_of_the_whole_us(service: OchartsService) -> None:
    server = noaa_server()
    small_url = "https://www.charts.noaa.gov/ENCs/13CGD_ENCProdCat.xml"
    install(service, server, add=["US5WA4KT", "US5WA3CB"])
    marker = enc_install.installed_set(service.sets_dir, "noaa")[1]  # type: ignore[index]
    assert "noaa-13cgd" in marker["charts"]["US5WA4KT"]["also_in"]
    server.files[small_url] = with_version(NOAA_XML, "US5WA4KT", "1", "1")
    server.files[NOAA_ZIP.format("US5WA4KT")] = noaa_zip("US5WA4KT", tag="new")
    server.asked.clear()
    updater = Updater(enc_catalogs=lambda d: catalogs_for(service, server))
    updater.run(service, Installer(service, http=server.client()), None)
    # Both cells are in 13 CGD (and in different states): one small file.
    assert [u for u in server.asked if u.endswith(".xml")] == [small_url]
    assert server.zips() == [NOAA_ZIP.format("US5WA4KT")]
    assert not updater.status()["enc"]["error"]


def test_an_installed_current_chart_is_not_downloaded_again(service: OchartsService) -> None:
    server = noaa_server()
    install(service, server, add=["US5WA4KT"])
    store = catalogs_for(service, server)
    cat = store.catalog("noaa-all")
    contents, _ = store.contents(cat)
    plan = enc_install.plan_install(service.sets_dir, cat, contents, ["US5WA4KT"])
    assert plan.empty and plan.current == ["US5WA4KT"]


# -- the updater ----------------------------------------------------------------


def test_updater_downloads_only_changed_charts(service: OchartsService) -> None:
    server = noaa_server()
    install(service, server, add=["US5WA4KT", "US5WA3CB"])
    server.files[NOAA_URL] = with_version(NOAA_XML, "US5WA4KT", "1", "1")
    updater = Updater(enc_catalogs=lambda d: catalogs_for(service, server))
    installer = Installer(service, http=server.client())

    updater.run(service, installer, None, check_only=True)
    st = updater.status()["enc"]
    assert st["available"] == ["NOAA Office of Coast Survey (1 charts)"] and not st["error"]
    assert server.zips().count(NOAA_ZIP.format("US5WA4KT")) == 1  # only the install

    server.asked.clear()
    updater.run(service, installer, None)
    assert server.zips() == [NOAA_ZIP.format("US5WA4KT")]
    (set_id,) = listing(service)
    marker = enc_install.read_marker(service.sets_dir / set_id)
    assert marker["charts"]["US5WA4KT"]["version"] == "1.1"  # type: ignore[index]
    assert updater.status()["enc"]["available"] == []


def test_updater_offline_is_an_error_not_up_to_date(service: OchartsService) -> None:
    server = noaa_server()
    install(service, server, add=["US5WA4KT"])
    server.down = True
    updater = Updater(enc_catalogs=lambda d: catalogs_for(service, server))
    updater.run(service, Installer(service, http=server.client()), None)
    assert "cannot fetch" in updater.status()["enc"]["error"]


def test_updater_reports_withdrawn_charts_and_keeps_them(service: OchartsService) -> None:
    server = noaa_server()
    install(service, server, add=["US5WA4KT"])
    import xml.etree.ElementTree as ET

    root = ET.fromstring(NOAA_XML)
    for c in root.findall("cell"):
        if c.findtext("name") == "US5WA4KT":
            c.find("status").text = "Cancelled"  # type: ignore[union-attr]
    server.files[NOAA_URL] = ET.tostring(root)
    updater = Updater(enc_catalogs=lambda d: catalogs_for(service, server))
    updater.run(service, Installer(service, http=server.client()), None)
    assert updater.status()["enc"]["withdrawn"] == ["US5WA4KT"]
    (set_id,) = listing(service)
    assert "US5WA4KT.000" in listing(service)[set_id]


def test_updater_asks_nothing_without_installed_charts(service: OchartsService) -> None:
    server = noaa_server()
    updater = Updater(enc_catalogs=lambda d: catalogs_for(service, server))
    updater.run(service, Installer(service, http=server.client()), None)
    assert server.asked == []
    assert updater.status()["enc"]["checked_at"] is None


# -- routes ---------------------------------------------------------------------


def test_routes_list_browse_and_install(client, service_for_client) -> None:
    service, server = service_for_client
    body = client.get("/ocharts/enc/catalogs").json()
    ids = {c["id"] for c in body["catalogs"]}
    assert "noaa-all" in ids and body["installed"] == []

    cat = client.get("/ocharts/enc/catalogs/noaa-all").json()
    assert cat["error"] == "" and len(cat["charts"]) == 4
    row = next(c for c in cat["charts"] if c["id"] == "US5WA4KT")
    assert row["installed"] is None and row["coverage"]
    slim = client.get("/ocharts/enc/catalogs/noaa-all?coverage=false").json()
    assert "coverage" not in slim["charts"][0]

    r = client.post("/ocharts/enc/install", json={"catalog": "noaa-all", "add": ["US1EEZ1M"]})
    assert r.status_code == 422 and "withdrawn" in r.json()["detail"]
    assert client.get("/ocharts/enc/catalogs/nope").status_code == 404

    r = client.post("/ocharts/enc/install", json={"catalog": "noaa-all", "add": ["US5WA4KT"]})
    assert r.status_code == 200, r.text
    assert r.json()["plan"]["download"] == ["US5WA4KT"]
    deadline = time.time() + 30
    while client.get("/ocharts/install").json()["state"] not in ("done", "error"):
        assert time.time() < deadline
        time.sleep(0.05)
    assert client.get("/ocharts/install").json()["state"] == "done"

    body = client.get("/ocharts/enc/catalogs").json()
    assert body["installed"][0]["group"] == "noaa" and body["installed"][0]["charts"] == 1
    row = next(
        c for c in client.get("/ocharts/enc/catalogs/noaa-all").json()["charts"]
        if c["id"] == "US5WA4KT"
    )
    assert row["installed"]["version"] == "1.0" and row["update_available"] is False
    again = client.post("/ocharts/enc/install", json={"catalog": "noaa-all", "add": ["US5WA4KT"]})
    assert again.json()["state"] == "current"


@pytest.fixture()
def service_for_client(client, tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    """The client fixture's (empty) service, its catalogue cache seeded, and
    the network replaced by :class:`Server`."""
    from mivnav.api.app import app
    from mivnav.features.ocharts.routes import get_installer, get_service

    service = app.dependency_overrides[get_service]()
    server = noaa_server()
    server.files[enc.SOURCES_URL] = SOURCES_XML
    real = enc.EncCatalogs.__init__

    def init(self, cache_dir, http=None):
        real(self, cache_dir, http=server.client())

    monkeypatch.setattr(enc.EncCatalogs, "__init__", init)
    installer = Installer(service, http=server.client())
    app.dependency_overrides[get_installer] = lambda: installer
    yield service, server
    app.dependency_overrides.pop(get_installer, None)
