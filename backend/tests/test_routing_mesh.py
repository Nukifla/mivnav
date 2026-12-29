# SPDX-License-Identifier: GPL-2.0-only
"""The mesh router (`RoutingConfig.engine = "mesh"`): built, sealed, listed
and cleaned up like a `.mivnav`, its routes checked against the current
charts, and everything it cannot answer planned by the standard router with
the reason said — through the real HTTP layer and the real DE6OSTIM cell."""

from __future__ import annotations

import gc
import json
import os
import random
import shutil
import threading
import time
import weakref
from pathlib import Path
from types import SimpleNamespace

import chartcore
import pytest
from fastapi.testclient import TestClient
from mivnav.features.routing import artifact_build, autobuild, mesh_plan, routes
from mivnav.features.routing.artifact_editions import stale_artifacts
from mivnav.features.routing.artifact_seal import KEYRING, SEALER
from mivnav.features.routing.autobuild import MESH_CACHE_IDLE_S, AutoBuilder
from mivnav.features.routing.config import RoutingConfig
from mivnav.features.routing.memguard import MemorySnapshot
from mivnav.features.routing.ready import ReadyMaker
from mivnav.features.routing.runtime import RoutingRuntime

from mivnav.api.app import app
from mivnav.api.charts import get_ocharts
from mivnav.api.deps import get_signalk
from mivnav.features.ocharts.service import OchartsService
from mivnav.signalk import SignalKService
from tests.conftest import REPO

_FNC_FIXTURE = REPO / "backend" / "data" / "fnc" / "DE6OSTIM.S57"
_SET_ID = "oeuSENC-DE6OSTIM"
_NORTH = {"lat": 53.9930, "lon": 11.3711}
_BASIN = {"lat": 53.992133, "lon": 11.37513}


@pytest.fixture
def ocharts(tmp_path: Path) -> OchartsService:
    set_dir = tmp_path / "ocharts" / _SET_ID
    set_dir.mkdir(parents=True)
    shutil.copy(_FNC_FIXTURE, set_dir / "DE6OSTIM.senc")
    (set_dir / "keys.xml").write_text(
        "<keyList><Chart><FileName>DE6OSTIM</FileName>"
        "<RInstallKey>fabricated</RInstallKey></Chart>"
        "<ChartInfo>DE6OSTIM Set</ChartInfo><Edition>2026/01-1</Edition></keyList>"
    )
    return OchartsService(
        sets_dir=tmp_path / "ocharts",
        daemon_dir=tmp_path / "daemon",
        work_dir=tmp_path / "work",
        warm_overview=False,
    )


@pytest.fixture
def settings(isolated_runtime):
    """Patch the routing settings; put back afterwards."""
    before = isolated_runtime.config.get().routing.model_dump()

    def patch(**fields) -> None:
        isolated_runtime.config.patch({"routing": fields})

    yield patch
    patch(**before)


@pytest.fixture
def client(ocharts: OchartsService, isolated_runtime, settings, tmp_path: Path):
    signalk = SignalKService(None)
    app.dependency_overrides[get_ocharts] = lambda: ocharts
    app.dependency_overrides[get_signalk] = lambda: signalk
    previous = str(isolated_runtime.config.get().data_root)
    isolated_runtime.config.patch({"data_root": str(tmp_path / "artifact-data")})
    settings(engine="mesh", artifact_catzoc_allowance_mode="off", lateral_margin_m=0.0,
             under_keel_margin_m=0.0)
    chartcore.mivnav_artifact_cache_clear()
    yield TestClient(app)
    chartcore.mivnav_artifact_cache_clear()
    isolated_runtime.config.patch({"data_root": previous})
    app.dependency_overrides.pop(get_ocharts, None)
    app.dependency_overrides.pop(get_signalk, None)
    signalk.close()


def _wait(client: TestClient) -> dict:
    deadline = time.monotonic() + 60.0
    while time.monotonic() < deadline:
        body = client.get("/routing/mivnav/build").json()
        if body["state"] in ("done", "error"):
            return body
        time.sleep(0.02)
    raise AssertionError("build never finished")


def _build(client: TestClient) -> dict:
    resp = client.post("/routing/mivnav/build", json={})
    assert resp.status_code == 200, resp.text
    status = _wait(client)
    assert status["state"] == "done", status
    return status


def _plan(client: TestClient, **extra) -> dict:
    body = {"from": _NORTH, "to": _BASIN, "draft_m": 0.5, **extra}
    resp = client.post("/routing/plan", json=body)
    assert resp.status_code == 200, resp.text
    return resp.json()


def _listing(client: TestClient) -> dict:
    return client.get("/routing/mivnav/artifacts").json()["artifacts"][0]


def _fell_back(plan: dict, why: str) -> None:
    assert plan["engine"] == "mivnav"
    first = plan["warnings"][0]
    assert first.startswith("planned with the standard router") and why in first, first


def _no_key(_ocharts):
    raise RuntimeError("oexserverd binary missing")


# -- choosing it ---------------------------------------------------------------


def test_the_standard_router_is_the_default(client: TestClient, settings) -> None:
    assert RoutingConfig().engine == "mivnav"
    _build(client)
    settings(engine="mivnav")
    plan = _plan(client)
    assert plan["engine"] == "mivnav"
    assert not any("mesh" in w for w in plan["warnings"])


def test_a_mesh_route_reaches_the_basin_legally(client: TestClient) -> None:
    status = _build(client)
    assert status["engine"] == "mesh" and status["triangles"] > 100, status
    assert status["cell_count"] == 1
    plan = _plan(client, debug=True)
    assert plan["engine"] == "mesh"
    legs = len(plan["waypoints"]) - 1
    assert legs > 1  # the moles are in the way
    assert len(plan["check_manually_legs"]) == len(plan["approximate_legs"]) == legs
    assert plan["distance_nm"] > 0
    assert "mesh_check" in {t["step"] for t in plan["timings"]}
    # The other checker, which shares no code with the mesh.
    verdict = client.post(
        "/routing/verify", json={"waypoints": plan["waypoints"], "draft_m": 0.5}
    ).json()
    assert verdict["safe"], verdict["reasons"]


def test_a_check_decodes_no_chart_the_mesh_was_made_of(
    client: TestClient, ocharts: OchartsService, monkeypatch
) -> None:
    _build(client)
    decoded = []
    real = ocharts.load_cell
    monkeypatch.setattr(ocharts, "load_cell", lambda *a: decoded.append(a) or real(*a))
    plan = _plan(client)
    assert plan["engine"] == "mesh" and not decoded
    # The same chart by name, but not the file it was.
    chart = next(iter(ocharts.sets().values())).cells[0].path
    os.utime(chart, ns=(1, 1))
    assert _plan(client)["waypoints"] == plan["waypoints"]
    assert len(decoded) == 1


# -- at rest -------------------------------------------------------------------


def test_the_mesh_is_sealed_on_disk_and_listed(client: TestClient) -> None:
    assert _listing(client)["kind"] == "missing"
    status = _build(client)
    path = Path(status["path"])
    assert status["sealed"] is True
    assert path.name == f"{_SET_ID}.mesh.mivnav"
    raw = path.read_bytes()
    assert raw[:8] == b"MIVNAVS1"
    assert b"MIVNAV01" not in raw
    square, kept = sorted(path.parent.iterdir())
    assert kept == path and square.name.startswith("map-") and square.name.endswith(".square.mivnav")
    assert square.read_bytes()[:8] == b"MIVNAVS1"
    entry = _listing(client)
    assert entry["usable"] is True and entry["sealed"] is True and entry["engine"] == "mesh"


def test_a_licensed_mesh_is_never_built_or_read_without_the_key(
    client: TestClient, ocharts: OchartsService, monkeypatch
) -> None:
    status = _build(client)
    monkeypatch.setattr(ocharts, "licensed", lambda cs: True)
    chartcore.mesh_cache_clear()
    KEYRING.reset()
    KEYRING.source = _no_key
    resp = client.post("/routing/mivnav/build", json={})
    assert resp.status_code == 409 and "machine's key" in resp.text, resp.text
    _fell_back(_plan(client), "machine's key")
    entry = _listing(client)
    assert entry["kind"] == "locked" and entry["usable"] is False, entry
    assert Path(status["path"]).exists()


def test_a_free_plaintext_mesh_is_sealed_once_the_key_is_known(client: TestClient) -> None:
    KEYRING.reset()
    KEYRING.source = _no_key
    path = Path(_build(client)["path"])
    assert path.read_bytes()[:8] == b"MIVNAV01"
    assert _plan(client)["engine"] == "mesh"

    KEYRING.reset()
    KEYRING.source = lambda _o: bytes(range(32))
    _listing(client)
    SEALER.wait(60)
    assert path.read_bytes()[:8] == b"MIVNAVS1"
    assert _plan(client)["engine"] == "mesh"


def test_a_mesh_from_another_machine_is_deleted(client: TestClient) -> None:
    path = Path(_build(client)["path"])
    KEYRING.reset()
    KEYRING.source = lambda _o: b"\x01" * 32
    assert _listing(client)["kind"] == "foreign"
    SEALER.wait(60)
    assert not path.exists()


def test_a_mesh_goes_when_its_chart_set_does(tmp_path: Path) -> None:
    names = [
        "oeuSENC-DK-2026-1-46-base.mesh.mivnav",
        "oeuSENC-DK-2026-1-47-base.mesh.mivnav",
        "oeuSENC-DK-2026-1-46-base.ready.mivnav",
        "oeuSENC-DK-2026-1-47-base.ready.mivnav",
        "oeuSENC-DK-2026-1-46-base.catzoc-off.mivnav",
    ]
    for name in names:
        (tmp_path / name).write_bytes(b"x")
    installed = {"oeuSENC-DK-2026-1-47-base": 1}
    stale = [p.name for p, _why in stale_artifacts(tmp_path, installed, None, "off")]
    # The older graph stays, as the standard router's fallback.
    assert stale == [names[0], names[2]]


# -- when it cannot answer -----------------------------------------------------


def test_without_a_mesh_the_standard_router_plans_and_says_so(client: TestClient) -> None:
    plan = _plan(client)
    _fell_back(plan, "not built yet")
    assert len(plan["waypoints"]) > 2


def test_changed_charts_make_the_mesh_stale(
    client: TestClient, ocharts: OchartsService, tmp_path: Path
) -> None:
    _build(client)
    set_dir = tmp_path / "ocharts" / _SET_ID
    bumped = max(p.stat().st_mtime_ns for p in [set_dir, *set_dir.iterdir()]) + 5_000_000_000
    os.utime(set_dir / "keys.xml", ns=(bumped, bumped))
    ocharts.invalidate()
    assert _listing(client)["kind"] == "sequence"
    _fell_back(_plan(client), "not built yet")
    # Its charts are kept, but not all of the map they are in is there.
    _build(client)
    next(Path(_listing(client)["path"]).parent.glob("*.square.mivnav")).unlink()
    assert _listing(client)["kind"] == "unfinished"
    _fell_back(_plan(client), "not built yet")
    _build(client)
    assert _plan(client)["engine"] == "mesh"


def test_a_catzoc_allowance_goes_to_the_standard_router(client: TestClient, settings) -> None:
    _build(client)
    settings(artifact_catzoc_allowance_mode="depth_only")
    _fell_back(_plan(client), "CATZOC")


def test_an_end_on_land_gets_a_route_to_the_nearest_water(
    client: TestClient, settings
) -> None:
    _build(client)
    settings(artifact_endpoint_grace_radius_m=5.0)
    land = {"lat": 53.9930, "lon": 11.3766}
    plan = _plan(client, to=land)
    assert plan["engine"] == "mesh"
    ends = [plan["waypoints"][0], plan["waypoints"][-1]]
    assert ends[1] == land and ends[0] != land
    assert plan["approximate_legs"][-1] is True and not any(plan["approximate_legs"][:-1])
    legs = len(plan["waypoints"]) - 1
    assert legs >= 2 and len(plan["approximate_legs"]) == len(plan["check_manually_legs"]) == legs
    assert plan["warnings"][0].startswith("the destination is ")
    assert "not checked" in plan["warnings"][0]
    # The part at sea must be legal too.
    sea = {"waypoints": plan["waypoints"][:-1], "draft_m": 0.5}
    verdict = client.post("/routing/verify", json=sea)
    assert verdict.status_code == 200, verdict.text

    back = _plan(client, **{"from": land, "to": _NORTH})
    assert back["waypoints"][0] == land
    assert back["approximate_legs"][0] is True and not any(back["approximate_legs"][1:])
    assert back["warnings"][0].startswith("the start point is ")


def test_an_end_off_the_charts_is_not_joined_to_them(client: TestClient) -> None:
    _build(client)
    _fell_back(_plan(client, to={"lat": 53.9, "lon": 11.9}), "")


class _Check:
    """Refuses the first `bad` proposals at a fixed spot."""

    def __init__(self, bad: int) -> None:
        self.bad = bad
        self.calls = 0

    def __call__(self, _cells, **_boat):
        return self

    def check(self, waypoints):
        self.calls += 1
        n = len(waypoints) - 1
        hit = self.calls <= self.bad
        return [hit] + [False] * (n - 1), [False] * n, [False] * n, [waypoints[1]] if hit else []


def test_a_route_the_charts_refuse_is_searched_again(client: TestClient, monkeypatch) -> None:
    _build(client)
    first = _plan(client)["waypoints"]
    check = _Check(bad=1)
    monkeypatch.setattr(mesh_plan.chartcore, "MeshCheck", check)
    plan = _plan(client)
    assert plan["engine"] == "mesh" and check.calls == 2
    assert plan["waypoints"] != first


def test_a_route_that_stays_illegal_is_never_returned(client: TestClient, monkeypatch) -> None:
    _build(client)
    monkeypatch.setattr(mesh_plan.chartcore, "MeshCheck", _Check(bad=10**6))
    _fell_back(_plan(client), "could not be moved clear")


def test_preparing_opens_the_mesh_for_the_plan_that_follows(
    client: TestClient, settings, monkeypatch
) -> None:
    def prepare(**body) -> bool:
        resp = client.post("/routing/prepare", json=body)
        assert resp.status_code == 200, resp.text
        return resp.json()["ready"]

    assert prepare() is False  # no mesh yet
    _build(client)
    chartcore.mesh_cache_clear()
    assert prepare(at=_NORTH) is True and prepare() is True
    assert prepare(at={"lat": 10.0, "lon": 10.0}) is False  # no chart there
    # The same boat and settings as the plan's own.
    asked = []
    real = chartcore.mesh_route
    not_the_boats = ("max_ways", "avoid", "sketch", "reach_m", "bare_depth_m")

    def spy(*args, **kw):
        asked.append({k: v for k, v in kw.items() if k not in not_the_boats})
        return real(*args, **kw)

    monkeypatch.setattr(mesh_plan.chartcore, "mesh_route", spy)
    prepare()
    body = {"from": _NORTH, "to": _BASIN}
    client.post("/routing/plan", json=body)
    assert asked[0] == asked[1]
    assert chartcore.mesh_cache_clear() is True
    settings(engine="mivnav")
    assert prepare() is False


@pytest.mark.parametrize("broken", [False, True])
def test_the_charts_are_read_while_the_search_is_still_on(
    client: TestClient, monkeypatch, broken: bool
) -> None:
    _build(client)
    way = _plan(client)["waypoints"]
    real, readers = chartcore.mesh_cells, []

    def spy(*args, **kw):
        ahead = threading.current_thread().name == "mivnav-routing-charts"
        readers.append(ahead)
        if ahead and broken:
            raise RuntimeError("no luck")
        return real(*args, **kw)

    monkeypatch.setattr(mesh_plan.chartcore, "mesh_cells", spy)
    assert _plan(client)["waypoints"] == way
    assert readers[0] and all(readers) is not broken, "read once, or by the check after all"


def _maker(runtime, ocharts, own: dict | None = None, clock=time.monotonic) -> ReadyMaker:
    signalk = SimpleNamespace(snapshot=lambda: {"self": own or {}})
    return ReadyMaker(runtime.config.get, lambda: ocharts, lambda: signalk, lambda: False, clock)


def _all_ready(maker: ReadyMaker) -> None:
    for _ in range(20):
        if not maker.step():
            break
    assert maker.state.startswith("all "), maker.state


def _ready_files(client: TestClient) -> list[Path]:
    mesh = Path(client.get("/routing/mivnav/build").json()["path"])
    return sorted((mesh.parent / "ready").glob("*.ready.mivnav"))


def test_the_map_is_made_ready_for_the_boat_ahead_of_any_route(
    client: TestClient, settings, ocharts, isolated_runtime
) -> None:
    settings(default_draft_m=0.5)
    _build(client)
    way = _plan(client)["waypoints"]
    assert not _ready_files(client), "a route keeps nobody waiting for that"
    maker = _maker(isolated_runtime, ocharts, {"draftM": 0.5, "lat": 53.99, "lng": 11.37})
    _all_ready(maker)
    kept = _ready_files(client)
    assert kept and all(f.read_bytes()[:8] == b"MIVNAVS1" for f in kept), "sealed"
    assert chartcore.mesh_has_home()
    # Routes use what is open round the own position, and are the same ones.
    chartcore.mesh_cache_clear(home=False)
    assert _plan(client)["waypoints"] == way
    assert chartcore.mesh_cache_clear(home=False) is False, "no other map was opened for it"
    times = [f.stat().st_mtime_ns for f in kept]
    _all_ready(_maker(isolated_runtime, ocharts, {"draftM": 0.5}))
    assert [f.stat().st_mtime_ns for f in kept] == times, "read again after a restart"
    settings(safety_depth_m=0.8)
    _all_ready(maker)
    assert [f.stat().st_mtime_ns for f in kept] != times, "another boat"


def test_a_map_kept_open_for_another_boat_counts_as_not_searched(monkeypatch) -> None:
    file = (Path("/a"), "a", 1), (Path("/b"), "b", 1)
    monkeypatch.setattr(mesh_plan, "_home", mesh_plan._Home(frozenset(file), {"deep": 1.0}))
    monkeypatch.setattr(mesh_plan, "_open_now", [])
    some = [file[0]], None
    assert mesh_plan._searched(some, {"deep": 1.0}) == set(file)
    assert mesh_plan._searched(some, {"deep": 2.0}) == {file[0]}
    mesh_plan._opened(some, {"deep": 1.0})
    assert mesh_plan._open_now == []
    mesh_plan._opened(some, {"deep": 2.0})
    assert mesh_plan._open_now == [file[0]]


@pytest.mark.parametrize("dearer", [False, True])
def test_only_the_spot_the_charts_refuse_is_searched_again(dearer: bool) -> None:
    # A hundred km east along 56 N, refused at one spot in the middle.
    line = [(10.0 + i * 0.2, 56.0) for i in range(9)]
    spot = (10.85, 56.0)
    asked = []

    def search(start, end, avoid, _ways, after_s=0.0) -> dict:
        asked.append((start, end, list(avoid)))
        round_it = [start, (10.85, 56.01), end] if avoid else [start, end]
        worth = 20_000.0 + (5_000.0 if dearer and avoid else 1.0 if avoid else 0.0)
        way = {"waypoints": round_it, "worth_m": worth, "relaxed": False}
        way["engine"] = [False] * (len(round_it) - 1)
        return {"ways": [{**way, "start_snap_m": 0.0, "end_snap_m": 0.0}]}

    class Charts:
        def check(self, points):
            bad = [p[1] == q[1] == 56.0 and p[0] < 10.85 < q[0] for p, q in zip(points, points[1:])]
            no = [False] * len(bad)
            return bad, no, no, [spot] if any(bad) else []

    refused = mesh_plan._look_at(Charts(), line)
    assert refused.failing == 1
    new = mesh_plan._patched(refused, (line[0], line[-1]), search, Charts())
    start, end, _ = asked[-1]
    assert 10.6 < start[0] < 10.75 and 10.95 < end[0] < 11.1, "10 km to either side"
    assert asked[-1][2] == [spot] and len(asked) == 2
    if dearer:
        assert new is refused, "another way altogether may be better"
        return
    assert not new.failing and (10.85, 56.01) in new.points
    assert new.points[0] == line[0] and new.points[-1] == line[-1]
    assert len(new.manual) == len(new.band) == len(new.blocked) == len(new.points) - 1


def test_the_map_waits_for_the_boats_draught(
    client: TestClient, settings, ocharts, isolated_runtime
) -> None:
    _build(client)
    now = [0.0]
    maker = _maker(isolated_runtime, ocharts, clock=lambda: now[0])
    assert maker.step() is False and "draft" in maker.state
    now[0] = 1000.0
    assert maker.step() is True
    settings(engine="mivnav")
    assert maker.step() is False and maker.state == "not used"


def test_a_licensed_boat_is_not_made_ready_without_the_key(
    client: TestClient, settings, ocharts, isolated_runtime
) -> None:
    settings(safety_depth_m=1.0)
    _build(client)
    KEYRING.reset()
    KEYRING.source = _no_key
    chartcore.mesh_cache_clear()
    maker = _maker(isolated_runtime, ocharts)
    assert maker.step() is False and maker.state == "no map yet"
    assert client.post("/routing/prepare", json={}).json()["ready"] is False
    assert not _ready_files(client)


def test_the_safety_depth_is_what_a_route_needs(client: TestClient, settings) -> None:
    _build(client)
    settings(safety_depth_m=1.3, under_keel_margin_m=0.2)
    assert _plan(client)["need_m"] == 1.3
    assert _plan(client, draft_m=1.6)["need_m"] == 1.6, "never less than the draft"
    settings(safety_depth_m=0.0)
    assert _plan(client)["need_m"] == 0.7


def _with_a_second_way(monkeypatch) -> list:
    """The search also finds a way through a spot north of the start.
    Returns the places it was told to avoid, per search."""
    real, asked = chartcore.mesh_route, []

    def search(*args, avoid, **kw):
        asked.append(list(avoid))
        found = real(*args, avoid=avoid, **kw)
        way = found["ways"][0]
        (lon, lat), *rest = way["waypoints"]
        other = {**way, "waypoints": [(lon, lat), (lon, lat + 0.0005), *rest]}
        return {**found, "ways": [way, other]}

    monkeypatch.setattr(mesh_plan.chartcore, "mesh_route", search)
    return asked


class _RefuseLong(_Check):
    """Refuses every route with more than `legs` legs."""

    def __init__(self, legs: int) -> None:
        super().__init__(bad=0)
        self.legs = legs

    def check(self, waypoints):
        self.bad = 10**6 if len(waypoints) - 1 > self.legs else 0
        return super().check(waypoints)


def test_another_way_that_is_close_comes_along(client: TestClient, monkeypatch) -> None:
    _build(client)
    assert _plan(client)["alternatives"] == []
    asked = _with_a_second_way(monkeypatch)
    plan = _plan(client)
    (other,) = plan["alternatives"]
    legs = len(other["waypoints"]) - 1
    assert legs == len(plan["waypoints"])  # one bend more than the best
    assert len(other["approximate_legs"]) == len(other["check_manually_legs"]) == legs
    assert other["distance_nm"] > plan["distance_nm"]
    assert "shorter" not in other["better"] and "worse" in other
    assert asked == [[]]


def _pieces(client: TestClient) -> list[dict]:
    """A plan asked for in pieces."""
    resp = client.post(
        "/routing/plan",
        json={"from": _NORTH, "to": _BASIN, "draft_m": 0.5},
        headers={"Accept": "text/event-stream"},
    )
    assert resp.status_code == 200, resp.text
    assert resp.headers["content-type"].startswith("text/event-stream")
    assert "content-encoding" not in resp.headers  # or the pieces are held back
    return [json.loads(e.removeprefix("data: ")) for e in resp.text.split("\n\n") if e]


def test_a_plan_can_be_watched(client: TestClient, monkeypatch) -> None:
    _build(client)
    _with_a_second_way(monkeypatch)
    whole = _plan(client)
    pieces = _pieces(client)
    *ways, done = [p.get("ways", p) for p in pieces]
    assert done == {"kind": "done", "plan": whole}
    flags = [[w["checked"] for w in shown] for shown in ways]
    assert flags[:2] == [[False], [False]]  # as it takes shape
    assert flags[-2:] == [[True, False], [True, True]]  # both known, checked in turn
    assert not any(any(f) for f in flags[:-2])
    given = [w["waypoints"] for w in (whole, *whole["alternatives"])]
    assert [w["waypoints"] for w in ways[-1]] == given
    assert [w["waypoints"] for w in ways[-2]] == given


def test_a_refused_way_is_never_shown_as_checked(client: TestClient, monkeypatch) -> None:
    def passed(piece: dict) -> list[bool]:
        return [w["checked"] for w in piece.get("ways", [])]

    _build(client)
    monkeypatch.setattr(mesh_plan.chartcore, "MeshCheck", _Check(bad=1))
    pieces = _pieces(client)
    assert [any(passed(p)) for p in pieces[-2:]] == [True, False]
    assert not any(any(passed(p)) for p in pieces[:-2])
    # None is legal: they are taken back before the other router plans.
    monkeypatch.setattr(mesh_plan.chartcore, "MeshCheck", _Check(bad=10**6))
    pieces = _pieces(client)
    assert not any(any(passed(p)) for p in pieces)
    assert pieces[-2] == {"kind": "ways", "ways": []}
    assert pieces[-1]["plan"]["engine"] == "mivnav"


def test_a_refused_other_way_stays_unchecked(client: TestClient, monkeypatch) -> None:
    _build(client)
    legs = len(_plan(client)["waypoints"]) - 1
    _with_a_second_way(monkeypatch)
    monkeypatch.setattr(mesh_plan.chartcore, "MeshCheck", _RefuseLong(legs))
    *ways, done = _pieces(client)
    assert [w["checked"] for w in ways[-1]["ways"]] == [True, False]
    assert done["plan"]["alternatives"] == []


def test_a_watched_plan_says_when_it_fails(client: TestClient, monkeypatch) -> None:
    def fails(*_a, **_k):
        raise RuntimeError("no")

    monkeypatch.setattr(routes, "_plan", fails)
    assert _pieces(client) == [{"kind": "error", "status": 500, "detail": "planning failed"}]


def test_another_way_the_charts_refuse_is_not_offered(client: TestClient, monkeypatch) -> None:
    _build(client)
    best = _plan(client)
    asked = _with_a_second_way(monkeypatch)
    legs = len(best["waypoints"]) - 1
    monkeypatch.setattr(mesh_plan.chartcore, "MeshCheck", _RefuseLong(legs))
    plan = _plan(client)
    assert plan["engine"] == "mesh" and plan["alternatives"] == []
    assert plan["waypoints"] == best["waypoints"]  # the legal best is kept
    # Searched for a legal one, but not for ever.
    assert 1 < len(asked) <= 1 + mesh_plan.MAX_EXTRA_ATTEMPTS
    assert asked[0] == [] and asked[-1]


# -- building ------------------------------------------------------------------


def test_a_mesh_build_that_does_not_fit_is_refused(
    client: TestClient, isolated_runtime
) -> None:
    runner = isolated_runtime.feature("routing").artifact_build_runner()
    previous = runner.memory
    runner.memory = lambda: MemorySnapshot(1 << 30, 1 << 30, "x.service")
    try:
        resp = client.post("/routing/mivnav/build", json={})
    finally:
        runner.memory = previous
    assert resp.status_code == 409 and "does not fit" in resp.json()["detail"], resp.text


def test_the_mesh_estimate_counts_the_decoded_cells_once() -> None:
    est = artifact_build.MeshEstimate(137 << 20)
    roomy = MemorySnapshot(8 << 30, None, None)
    before = est.plan(roomy, 0)
    after = est.plan(roomy, 0, decoded_resident=True)
    assert before.refusal is None and before.peak_bytes == est.peak_bytes
    assert after.peak_bytes == est.peak_bytes - est.decode_bytes


def test_choosing_the_mesh_router_builds_its_file_soon(
    client: TestClient, ocharts: OchartsService, isolated_runtime, settings
) -> None:
    settings(engine="mivnav", artifact_auto_build=True, artifact_auto_build_idle_min=60)
    _build(client)
    routing: RoutingRuntime = isolated_runtime.feature("routing")
    now = [1000.0]
    auto = AutoBuilder(routing.artifact_build_runner, isolated_runtime.config.get, lambda: now[0])
    auto._halt.set()
    auto.saw_service(ocharts)
    now[0] += 61
    assert auto.tick() == "waiting: routes were asked for recently"
    settings(engine="mesh")
    assert auto.tick() == f"building {_SET_ID}"
    assert _wait(client)["engine"] == "mesh"
    assert auto.tick() == "idle: every installed chart set has a current artifact"


def test_an_outdated_mesh_is_built_again_soon_after_a_start(
    client: TestClient, ocharts: OchartsService, isolated_runtime, settings, monkeypatch
) -> None:
    settings(artifact_auto_build=True, artifact_auto_build_idle_min=60)
    _build(client)
    routing: RoutingRuntime = isolated_runtime.feature("routing")

    def after_a_start() -> str:
        now = [1000.0]
        auto = AutoBuilder(
            routing.artifact_build_runner, isolated_runtime.config.get, lambda: now[0]
        )
        auto._halt.set()
        auto.saw_service(ocharts)
        now[0] += 61
        return auto.tick()

    assert after_a_start() == "waiting: routes were asked for recently"
    real = autobuild.artifact_status
    monkeypatch.setattr(
        autobuild,
        "artifact_status",
        lambda *a, **k: {**real(*a, **k), "usable": False, "kind": "derivation"},
    )
    assert after_a_start() == f"building {_SET_ID}"
    assert _wait(client)["state"] == "done"


def test_an_idle_boat_lets_go_of_the_opened_mesh(client: TestClient, isolated_runtime) -> None:
    _build(client)
    assert _plan(client)["engine"] == "mesh"
    now = [0.0]
    routing: RoutingRuntime = isolated_runtime.feature("routing")
    auto = AutoBuilder(routing.artifact_build_runner, isolated_runtime.config.get, lambda: now[0])
    auto._halt.set()
    now[0] = MESH_CACHE_IDLE_S - 1
    auto.tick()
    now[0] = MESH_CACHE_IDLE_S + 1
    auto.tick()
    assert chartcore.mesh_cache_clear() is False  # nothing left to let go of


# -- live, and why there is no way ---------------------------------------------


def _never(*_a, **_k):
    raise AssertionError("not for a live route")


def test_a_live_route_is_the_best_way_and_nothing_else(client: TestClient, monkeypatch) -> None:
    _build(client)
    full = _plan(client)
    assert full["need_m"] == 0.5 and full["mast_m"] == 0.0 and full["no_way"] is None
    monkeypatch.setattr(routes, "_plan_via_mivnav", _never)
    live = client.post("/routing/plan", json={"from": _NORTH, "to": _BASIN, "live": True}).json()
    assert live["engine"] == "mesh" and live["live_unavailable"] is False
    assert _plan(client, live=True)["waypoints"] == full["waypoints"]
    assert live["alternatives"] == []


def test_a_live_route_says_at_once_that_it_cannot(
    client: TestClient, settings, monkeypatch
) -> None:
    monkeypatch.setattr(routes, "_plan_via_mivnav", _never)

    def straight(plan: dict) -> dict:
        assert plan["approximate_legs"] == [True] and len(plan["waypoints"]) == 2
        return plan

    assert straight(_plan(client, live=True))["live_unavailable"] is True  # no mesh yet
    _build(client)
    off = straight(_plan(client, live=True, to={"lat": 53.9, "lon": 11.9}))
    assert off["live_unavailable"] is True and off["no_way"] is None
    deep = straight(_plan(client, live=True, draft_m=14.0))
    why = deep["no_way"]
    assert deep["live_unavailable"] is False and why["title_kind"] == "end_shallow"
    assert why["need_m"] == 14.0 and why["depth_m"] <= 14.0 and why["at"] is not None
    check = _Check(bad=10**6)
    monkeypatch.setattr(mesh_plan.chartcore, "MeshCheck", check)
    assert straight(_plan(client, live=True))["live_unavailable"] is True
    assert check.calls == mesh_plan.LIVE_ATTEMPTS
    settings(engine="mivnav")
    assert straight(_plan(client, live=True))["live_unavailable"] is True


def test_no_way_names_the_end_on_land(client: TestClient, settings) -> None:
    _build(client)
    settings(artifact_endpoint_grace_radius_m=5.0)
    land = {"lat": 53.9930, "lon": 11.3766}
    for live in (False, True):
        plan = _plan(client, to=land, live=live)
        assert plan["no_way"]["title_kind"] == "land" and plan["no_way"]["at"] == land
        assert plan["no_way"]["depth_m"] is None


def test_the_mast_of_one_request(client: TestClient, monkeypatch) -> None:
    _build(client)
    masts = []
    real = chartcore.mesh_route

    def spy(*args, **kw):
        masts.append(kw["required_air_draft_m"])
        return real(*args, **kw)

    monkeypatch.setattr(mesh_plan.chartcore, "mesh_route", spy)
    assert _plan(client, mast_m=17.5)["mast_m"] == 17.5
    assert _plan(client)["mast_m"] == 0.0
    assert masts == [17.5, 0.0]


def test_a_profile_of_a_route_and_of_a_spot(client: TestClient) -> None:
    def ask(*points) -> dict:
        resp = client.post("/routing/profile", json={"points": list(points), "draft_m": 0.5})
        assert resp.status_code == 200, resp.text
        return resp.json()

    nothing = ask(_NORTH)
    assert nothing["least"] is None and nothing["end_depth_m"] is None and nothing["unknown"]
    _build(client)
    spot = ask(_NORTH)
    assert spot["end_depth_m"] > 0.5 and spot["land"] is False and spot["need_m"] == 0.5
    assert spot["least"] is None and spot["unknown"] is False
    ashore = ask({"lat": 53.9930, "lon": 11.3766})
    assert ashore["land"] is True and ashore["end_depth_m"] is None
    # Shorter than its two harbour approaches: nothing at sea.
    assert ask(*_plan(client)["waypoints"])["least"] is None
    assert client.post("/routing/profile", json={"points": []}).status_code == 422


def _refusing_shallow(monkeypatch, need_m: float) -> None:
    """The charts refuse the last leg into the basin to a boat needing
    ``need_m``, whatever way it takes, and nothing to one needing less."""

    class Check:
        def __init__(self, _cells, *, required_depth_m, **_boat) -> None:
            self.refuses = required_depth_m >= need_m

        def check(self, waypoints):
            n = len(waypoints) - 1
            into = abs(waypoints[-1][0] - _BASIN["lon"]) < 1e-3
            hit = self.refuses and into
            return [False] * (n - 1) + [hit], [False] * n, [False] * n, waypoints[-1:] * hit

    monkeypatch.setattr(mesh_plan.chartcore, "MeshCheck", Check)


def test_a_leg_cut_off_before_what_refuses_it_is_good() -> None:
    """Also when it has to stay, for the straight way past its end is refused."""
    start, bend, end = (11.0, 55.0), (11.0, 55.01), (11.0, 55.02)

    class Asked:
        def check(self, points):
            hit = [q[1] > 55.0195 for q in points[1:]]
            return hit, [False] * len(hit), [False] * len(hit), [end] * any(hit)

    class Afloat:
        def check(self, points):
            return [[False] * (len(points) - 1)] * 3 + [[]]

    def search(a, b, _avoid, _ways, _sketch, _end):
        return {"ways": [{"waypoints": [a, b], "end_snap_m": 0.0, "engine": [False]}]}

    line = mesh_plan._look_at(Asked(), [start, bend, end])
    assert line.failing == 1
    eased = mesh_plan._eased(line, (start, end), (None, None), search, Asked(), Afloat())
    assert not eased.failing and eased.points[-1] == end
    assert eased.manual == [False, False, True]


def test_the_last_way_in_makes_do_with_the_bare_draught(
    client: TestClient, settings, monkeypatch
) -> None:
    _build(client)
    settings(under_keel_margin_m=0.3)
    _refusing_shallow(monkeypatch, 0.8)
    for live in (True, False):
        plan = _plan(client, live=live)
        assert plan["engine"] == "mesh" and plan["no_way"] is None
        assert not any(plan["approximate_legs"])
        manual = plan["check_manually_legs"]
        assert manual[-1] is True and len(manual) == len(plan["waypoints"]) - 1
        back = _plan(client, live=live, **{"from": _BASIN, "to": _NORTH})
        assert back["engine"] == "mesh"
    # Not without a margin to give up.
    settings(under_keel_margin_m=0.0)
    _refusing_shallow(monkeypatch, 0.5)
    assert _plan(client, live=True)["live_unavailable"] is True


def test_a_leg_to_check_says_why(client: TestClient) -> None:
    _build(client)
    said = []
    for draft_m in (0.5, 2.0, 3.0, 4.0, 5.0):
        plan = _plan(client, draft_m=draft_m)
        flagged = plan["check_manually_legs"]
        why = plan["check_reasons"]
        assert {r["leg"] for r in why} <= {i for i, f in enumerate(flagged) if f}
        if plan["engine"] == "mesh":
            assert {r["leg"] for r in why} == {i for i, f in enumerate(flagged) if f}
        said += [(draft_m, r) for r in why if r["what"] == "depth"]
        assert _plan(client, draft_m=draft_m, live=True)["check_reasons"] == []
    assert said
    assert all(r["least_m"] < draft_m for draft_m, r in said)


def test_no_reason_is_no_reason_to_fail(client: TestClient, monkeypatch) -> None:
    def broken(*_args):
        raise ValueError("no")

    _build(client)
    monkeypatch.setattr(routes, "check_reasons", broken)
    for draft_m in (0.5, 4.0):
        assert _plan(client, draft_m=draft_m)["check_reasons"] == []


def test_a_spot_where_the_boat_runs_aground_gets_no_route(client: TestClient, monkeypatch) -> None:
    _build(client)
    monkeypatch.setattr(routes, "_plan_via_mivnav", _never)
    for live in (True, False):
        plan = _plan(client, live=live, draft_m=14.0)
        assert plan["approximate_legs"] == [True] and plan["live_unavailable"] is False
        assert plan["no_way"]["title_kind"] == "end_shallow"
        assert plan["no_way"]["depth_max_m"] <= 14.0


def test_a_far_trip_never_goes_to_the_standard_router(monkeypatch) -> None:
    from types import SimpleNamespace

    from mivnav.features.routing import mesh_plan, routes
    from mivnav.features.routing.geo import Point

    cfg = SimpleNamespace(
        engine="mesh", artifact_catzoc_allowance_mode="off", under_keel_margin_m=1.0
    )
    aarhus, near, far = Point(56.16, 10.22), Point(56.7, 11.5), Point(60.4, 5.3)
    asked = []

    def standard(ocharts, a, b, *rest):
        asked.append(b)
        return routes._straight(a, b, None, "standard", 1.8, cfg)

    def plan(b, refusal):
        def refuse(*a, **k):
            raise refusal

        monkeypatch.setattr(routes, "_plan_via_mesh", refuse)
        return routes._plan(None, aarhus, b, 1.8, cfg, None, routes.Timings(), False)

    monkeypatch.setattr(routes, "_plan_via_mivnav", standard)
    no_way = mesh_plan.NoWayThere("nothing leads there", mesh_plan.NoWay("no_way"))
    for refusal in (no_way, mesh_plan.MeshUnavailable("not built yet")):
        answer = plan(far, refusal)
        assert answer.warnings == [str(refusal)] and answer.live_unavailable is False
        assert not asked
        plan(near, refusal)
        assert asked.pop() == near


def test_the_charts_along_a_route_are_those_any_piece_of_it_is_near() -> None:
    from mivnav.features.routing.hazards import candidates_along

    rng = random.Random(3)
    cells = []
    for i in range(300):
        w, s = rng.uniform(5, 15), rng.uniform(53, 61)
        extent = (w, s, w + rng.uniform(0.01, 0.6), s + rng.uniform(0.01, 0.4))
        cells.append(SimpleNamespace(name=str(i), path=Path(str(i)), scale=1, extent=extent))
    ocharts = SimpleNamespace(sets=lambda: {"s": SimpleNamespace(id="s", cells=cells)})
    for n in (2, 3, 6, 41):
        line = [(rng.uniform(5, 15), rng.uniform(53, 61)) for _ in range(n)]
        got = {c.name for _, c in candidates_along(ocharts, line)}
        touched = set()
        for (x0, y0), (x1, y1) in zip(line, line[1:]):
            for k in range(400):
                x, y = x0 + (x1 - x0) * k / 399, y0 + (y1 - y0) * k / 399
                touched |= {
                    c.name for c in cells
                    if c.extent[0] <= x <= c.extent[2] and c.extent[1] <= y <= c.extent[3]
                }
        assert touched <= got and len(got) < len(cells)
        for c in cells:  # none that is far from all of it
            if c.name in got:
                w, s, e, nn = c.extent
                assert any(
                    w - 1 <= x0 + (x1 - x0) * k / 99 <= e + 1
                    and s - 0.5 <= y0 + (y1 - y0) * k / 99 <= nn + 0.5
                    for (x0, y0), (x1, y1) in zip(line, line[1:])
                    for k in range(100)
                )
    assert candidates_along(ocharts, [(9.0, 55.0)]) == []


def test_the_charts_a_route_was_checked_on_go_with_the_next(client: TestClient, monkeypatch) -> None:
    _build(client)
    made: list[weakref.ref] = []
    init = mesh_plan._RouteChecker.__init__

    def spy(self, *args) -> None:
        init(self, *args)
        made.append(weakref.ref(self))

    monkeypatch.setattr(mesh_plan._RouteChecker, "__init__", spy)
    for _ in range(4):
        _plan(client)
    gc.collect()
    assert len(made) >= 4 and sum(m() is not None for m in made) <= 1


def test_the_open_map_stays_while_a_route_is_on_it(
    client: TestClient, settings, ocharts, isolated_runtime, monkeypatch
) -> None:
    settings(default_draft_m=0.5)
    _build(client)
    maker = _maker(isolated_runtime, ocharts, {"draftM": 0.5, "lat": 53.99, "lng": 11.37})
    _all_ready(maker)
    searcher, closed = mesh_plan._searcher, []

    def during(*args):
        search = searcher(*args)

        def searching(*args, **more):
            closed.append(mesh_plan.let_go(0.05))
            assert chartcore.mesh_has_home()
            return search(*args, **more)

        return searching

    monkeypatch.setattr(mesh_plan, "_searcher", during)
    _plan(client)
    assert closed and not any(closed)
    # Short of memory: closed once the route is done, and routes still work.
    monkeypatch.setattr(
        "mivnav.features.routing.ready.memguard.snapshot", lambda: MemorySnapshot(1 << 20, None)
    )
    maker.step()
    assert not chartcore.mesh_has_home()
    monkeypatch.setattr(mesh_plan, "_searcher", searcher)
    assert _plan(client)["waypoints"]


def _blowing(kn: float, towards: tuple[float, float], start: float):
    """One wind everywhere for two days."""
    import struct

    from mivnav.features.weather.winds import Wind

    n = 2 * 180 * 90
    u, v = (struct.pack("<f", kn * 0.514444 * part) * n for part in towards)
    return Wind(-180.0, -89.0, 2.0, 2.0, 180, 90, (start, start + 172800.0), u, v, f"{kn}{towards}", start)


def test_a_route_by_the_wind(client: TestClient, settings, monkeypatch) -> None:
    from mivnav.features.weather import winds as forecasts

    _build(client)
    plain = _plan(client)
    assert plain["sailing"] is None and plain["no_wind"] is None
    leave = 1_800_000_000.0
    monkeypatch.setattr(forecasts, "winds", lambda _config: [])
    without = _plan(client, depart_s=leave)
    assert without["sailing"] is None and "no wind forecast" in without["no_wind"]
    assert without["waypoints"] == plain["waypoints"]

    monkeypatch.setattr(forecasts, "winds", lambda _config: [_blowing(0.5, (1.0, 0.0), leave - 60)])
    calm = _plan(client, depart_s=leave)
    legs = calm["sailing"]["legs"]
    assert calm["engine"] == "mesh" and len(legs) == len(calm["waypoints"]) - 1
    assert all(leg["engine"] for leg in legs), "no wind to sail in"
    assert sum(leg["seconds"] for leg in legs) == pytest.approx(calm["distance_nm"] / 6 * 3600, rel=0.02)

    late = _plan(client, depart_s=leave + 1e6)
    assert late["sailing"] is None and "does not reach" in late["no_wind"]

    settings(sail_most_wind_kn=20.0)
    for kn, over in (12.0, False), (30.0, True):
        wind = _blowing(kn, (1.0, 0.0), leave - 60)
        monkeypatch.setattr(forecasts, "winds", lambda _config, wind=wind: [wind])
        sailing = _plan(client, depart_s=leave)["sailing"]
        assert sailing["too_windy"] is over, "no way round it, but it is said"
        assert sailing["most_wind_kn"] == pytest.approx(kn, abs=0.2)


def test_the_same_way_when_leaving_later(client: TestClient, monkeypatch) -> None:
    from mivnav.features.weather import winds as forecasts

    _build(client)
    leave = 1_800_000_000.0
    wind = _blowing(12.0, (1.0, 0.0), leave - 60)
    monkeypatch.setattr(forecasts, "winds", lambda _config: [wind])
    sailing = _plan(client, depart_s=leave)["sailing"]
    takes = sum(leg["seconds"] for leg in sailing["legs"])
    course = sailing["course"]

    def ask(**more) -> dict:
        body = {"legs": [{"course": course}], "departs_s": [leave], "careful": True, **more}
        answer = client.post("/routing/leaving", json=body)
        assert answer.status_code == 200, answer.text
        return answer.json()

    [now] = ask()["times"]
    assert now["seconds"] == pytest.approx(takes, rel=0.03)
    assert now["tacks"] == sailing["tacks"] and now["too_windy"] is False
    assert now["most_wind_kn"] == pytest.approx(12.0, abs=0.2)
    times = ask(departs_s=[leave - 1e6, leave + 3600, leave + 1e6], careful=False)["times"]
    assert times[0] is None and times[2] is None, "beyond the forecast"
    assert times[1]["depart_s"] == leave + 3600 and times[1]["seconds"] > 0
    twice = ask(legs=[{"course": course, "stay_s": 600}, {"course": course}])["times"][0]
    assert twice["seconds"] == pytest.approx(2 * now["seconds"] + 600, rel=0.01)

    monkeypatch.setattr(forecasts, "winds", lambda _config: [])
    none = ask()
    assert none["times"] == [None] and "no wind forecast" in none["no_wind"]


def test_the_forecast_to_be_shown(client: TestClient, monkeypatch) -> None:
    import base64
    import struct
    from dataclasses import replace

    from mivnav.features.weather import winds as forecasts

    wind = _blowing(10.0, (1.0, 0.0), 1000.0)
    waves = struct.pack("<f", float("nan")) + struct.pack("<f", 1.26) * (2 * 180 * 90 - 1)
    monkeypatch.setattr(forecasts, "winds", lambda _config: [replace(wind, wave=waves)])
    box = {"west": 9.0, "south": 54.0, "east": 13.0, "north": 58.0}
    grid = client.get("/routing/forecast", params=box).json()["forecast"]
    cells = len(grid["times"]) * grid["ny"] * grid["nx"]
    u = struct.unpack(f"<{cells}h", base64.b64decode(grid["u"]))
    assert set(u) == {51} and grid["gust"] is None and grid["temp"] is None
    assert grid["west"] <= 9.0 and grid["west"] + (grid["nx"] - 1) * grid["dlon"] >= 13.0
    assert grid["south"] <= 54.0 and grid["south"] + (grid["ny"] - 1) * grid["dlat"] >= 58.0
    whole = {"west": -180, "south": -89, "east": 178, "north": 89}
    grid = client.get("/routing/forecast", params=whole).json()["forecast"]
    assert grid["nx"] <= 80 and grid["ny"] <= 80
    first = struct.unpack("<2h", base64.b64decode(grid["wave"])[:4])
    assert first == (-32768, 13), "not known, and in tenths"
    assert client.get("/routing/forecast", params={**box, "east": 8.0}).status_code == 422
    monkeypatch.setattr(forecasts, "winds", lambda _config: [])
    assert "no wind forecast" in client.get("/routing/forecast", params=box).json()["no_wind"]


def test_the_boats_own_polar_is_used(client: TestClient, monkeypatch, settings) -> None:
    from mivnav.features.routing.polar import STANDARD
    from mivnav.features.weather import winds as forecasts

    _build(client)
    leave = 1_800_000_000.0
    wind = _blowing(12.0, (1.0, 0.0), leave - 60)
    monkeypatch.setattr(forecasts, "winds", lambda _config: [wind])

    def under_sail() -> float:
        legs = _plan(client, depart_s=leave)["sailing"]["legs"]
        return sum(leg["seconds"] for leg in legs)

    before = under_sail()
    half = [[v / 2 for v in row] for row in STANDARD.speeds_kn]
    settings(sail_engine_below_kn=0.0, sail_polar=STANDARD.model_dump() | {"speeds_kn": half})
    assert under_sail() > 1.5 * before


def test_waves_gusts_and_currents(client: TestClient, monkeypatch, settings) -> None:
    import struct
    from dataclasses import replace

    from mivnav.features.weather import winds as forecasts

    _build(client)
    leave = 1_800_000_000.0
    calm = _blowing(0.5, (1.0, 0.0), leave - 60)

    def every(value: float) -> bytes:
        return struct.pack("<f", value) * (2 * 180 * 90)

    def plan(wind) -> dict:
        monkeypatch.setattr(forecasts, "winds", lambda _config: [wind])
        return _plan(client, depart_s=leave)["sailing"]

    def takes(sailing: dict) -> float:
        return sum(leg["seconds"] for leg in sailing["legs"])

    before = plan(calm)
    assert before["waves"] is before["currents"] is False and before["most_wave_m"] is None
    rough = replace(calm, key="rough", gust=every(15.0), wave=every(1.5), wave_s=every(4.0), wave_from=every(0.0))
    # From the north, and from the south: one of them is ahead more than the other.
    ways = [plan(rough), plan(replace(rough, key="south", wave_from=every(180.0)))]
    assert max(map(takes, ways)) > 1.01 * takes(before)
    assert all(w["waves"] and w["most_wave_m"] == 1.5 for w in ways)
    assert any(w["rough_s"] > 0 for w in ways)
    assert ways[0]["most_gust_kn"] == pytest.approx(29.2, abs=0.1) and not ways[0]["too_windy"]
    settings(sail_most_gust_kn=25.0, sail_most_wave_m=1.0)
    limited = plan(replace(rough, key="limits"))
    assert limited["too_windy"] and limited["too_high"]

    def runs(east: float, north: float) -> float:
        flow = forecasts.Current(
            -180.0, -89.0, 2.0, 2.0, 180, 90, calm.times, every(east), every(north)
        )
        sailing = plan(replace(calm, key=f"{east} {north}", current=flow))
        assert sailing["currents"] is True
        return takes(sailing)

    times = [runs(*v) for v in ((1.0, 0.0), (-1.0, 0.0), (0.0, 1.0), (0.0, -1.0))]
    assert min(times) < 0.95 * takes(before) and max(times) > 1.05 * takes(before)
