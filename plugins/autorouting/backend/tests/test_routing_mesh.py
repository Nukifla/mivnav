# SPDX-License-Identifier: GPL-2.0-only
"""The mesh router (`RoutingConfig.engine = "mesh"`): built, sealed, listed
and cleaned up like a `.mivnav`, its routes checked against the current
charts, and everything it cannot answer planned by the standard router with
the reason said — through the real HTTP layer and the real DE6OSTIM cell."""

from __future__ import annotations

import json
import os
import shutil
import time
from pathlib import Path

import chartcore
import pytest
from fastapi.testclient import TestClient
from mivnav_plugin_autorouting import artifact_build, autobuild, mesh_plan, routes
from mivnav_plugin_autorouting.artifact_editions import stale_artifacts
from mivnav_plugin_autorouting.artifact_seal import KEYRING, SEALER
from mivnav_plugin_autorouting.autobuild import MESH_CACHE_IDLE_S, AutoBuilder
from mivnav_plugin_autorouting.config import RoutingConfig
from mivnav_plugin_autorouting.memguard import MemorySnapshot
from mivnav_plugin_autorouting.runtime import RoutingRuntime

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
    """Patch this plugin's settings; put back afterwards."""
    before = isolated_runtime.config.get().plugins.get("autorouting", {})

    def patch(**fields) -> None:
        isolated_runtime.config.patch({"plugins": {"autorouting": fields}})

    yield patch
    patch(**{**RoutingConfig().model_dump(), **before})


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
    # The part at sea is as legal as any.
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
    # The same boat and settings as the plan's own, or it was for nothing.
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


def _ready_files(client: TestClient) -> list[Path]:
    mesh = Path(client.get("/routing/mivnav/build").json()["path"])
    return sorted(mesh.parent.glob("*.ready.mivnav"))


def test_a_prepared_boat_is_kept_sealed_and_read_after_a_restart(
    client: TestClient, settings
) -> None:
    def prepare() -> float:
        chartcore.mesh_cache_clear()  # as a restart, or a quiet spell
        assert client.post("/routing/prepare", json={}).json()["ready"] is True
        (kept,) = _ready_files(client)
        return kept.stat().st_mtime_ns

    _build(client)
    assert not _ready_files(client)
    first = prepare()
    (kept,) = _ready_files(client)
    raw = kept.read_bytes()
    assert raw[:8] == b"MIVNAVS1" and b"MIVNAV01" not in raw and b"LayerParams" not in raw
    way = _plan(client)["waypoints"]
    assert prepare() == first, "read, not worked out and written again"
    assert _plan(client)["waypoints"] == way
    settings(under_keel_margin_m=0.3)
    assert prepare() != first, "another boat"
    # Nothing but routes come and go from here, so no plan may write it.
    second = kept.stat().st_mtime_ns
    _plan(client, draft_m=0.7)
    assert kept.stat().st_mtime_ns == second


def test_an_ordinary_route_is_followed_by_keeping_the_boat(
    client: TestClient, settings, monkeypatch
) -> None:
    """The route editor was open before the server started: no `/prepare`."""
    jobs = []
    monkeypatch.setattr(routes._AFTER_PLANS, "then", jobs.append)
    _build(client)
    chartcore.mesh_cache_clear()
    settings(default_draft_m=0.6)
    _plan(client)  # another draft than the boat's
    assert jobs == []
    settings(default_draft_m=0.5)
    plan = client.post("/routing/plan", json={"from": _NORTH, "to": _BASIN}).json()
    assert not _ready_files(client)
    assert plan["engine"] == "mesh" and len(jobs) == 1
    jobs[0]()
    (kept,) = _ready_files(client)
    assert kept.read_bytes()[:8] == b"MIVNAVS1"


def test_only_the_last_of_many_routes_is_followed_up() -> None:
    lull, ran = routes._Lull(quiet_s=0.1), []
    for i in range(5):
        lull.then(lambda i=i: ran.append(i))
    time.sleep(0.4)
    assert ran == [4]


def test_a_licensed_boat_is_not_kept_or_read_without_the_key(client: TestClient) -> None:
    _build(client)
    KEYRING.reset()
    KEYRING.source = _no_key
    chartcore.mesh_cache_clear()
    assert client.post("/routing/prepare", json={}).json()["ready"] is False
    assert not _ready_files(client)


def test_a_boat_kept_on_another_machine_is_deleted(client: TestClient) -> None:
    _build(client)
    client.post("/routing/prepare", json={})
    (kept,) = _ready_files(client)
    KEYRING.reset()
    KEYRING.source = lambda _o: b"\x01" * 32
    _listing(client)
    SEALER.wait(60)
    assert not kept.exists()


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
    jobs = []
    monkeypatch.setattr(routes._AFTER_PLANS, "then", jobs.append)
    _build(client)
    full = _plan(client)
    assert full["need_m"] == 0.5 and full["mast_m"] == 0.0 and full["no_way"] is None
    monkeypatch.setattr(routes, "_plan_via_mivnav", _never)
    live = client.post("/routing/plan", json={"from": _NORTH, "to": _BASIN, "live": True}).json()
    assert live["engine"] == "mesh" and live["live_unavailable"] is False
    assert _plan(client, live=True)["waypoints"] == full["waypoints"]
    assert live["alternatives"] == [] and jobs == []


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
        return {"ways": [{"waypoints": [a, b], "end_snap_m": 0.0}]}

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

    from mivnav_plugin_autorouting import mesh_plan, routes
    from mivnav_plugin_autorouting.geo import Point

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
