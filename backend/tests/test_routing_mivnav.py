# SPDX-License-Identifier: GPL-2.0-only
"""``POST /routing/plan`` end to end — the direct fine search with the
``.mivnav`` topology alongside it, the coarse portal-graph fallback and
stitcher, and the ``/routing/mivnav/*`` build and listing endpoints —
against real fixtures (``backend/data/fnc/DE6OSTIM.S57`` for most tests;
``DE6OSBRH.S57``, which charts a real fairway, for the preference-weight
tests) through the real HTTP layer, no chartcore mocking.
"""

from __future__ import annotations

import dataclasses
import os
import shutil
import time
from pathlib import Path

import chartcore
import pytest
from fastapi.testclient import TestClient
from mivnav.features.routing.geo import Point, haversine_m

from mivnav.api.app import app
from mivnav.api.charts import get_ocharts
from mivnav.api.deps import get_signalk
from mivnav.features.ocharts.service import OchartsService
from mivnav.signalk import SignalKService
from tests.conftest import REPO

_FNC_FIXTURE = REPO / "backend" / "data" / "fnc" / "DE6OSTIM.S57"

# The points of `test_routing_fine_search.py`; see there for why each was chosen.
_CHANNEL_NORTH = {"lat": 53.9930, "lon": 11.3711}
_CHANNEL_SOUTH = {"lat": 53.9896, "lon": 11.3711}
_BASIN = {"lat": 53.992133, "lon": 11.37513}

_METRES_PER_NM = 1852.0


def _straight_line_m(a: dict, b: dict) -> float:
    return haversine_m(Point(a["lat"], a["lon"]), Point(b["lat"], b["lon"]))


@pytest.fixture
def ocharts_with_de6ostim(tmp_path: Path) -> OchartsService:
    """Same as in `test_routing_fine_search.py`, duplicated to keep the files
    independent."""
    set_dir = tmp_path / "ocharts" / "oeuSENC-DE6OSTIM"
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
def mivnav_client(ocharts_with_de6ostim: OchartsService, isolated_runtime):
    """Same shape as `test_routing_fine_search.py`'s client. `lateral_margin_m: 0.0` is
    needed: this algorithm treats it as a hard wall, and the 30m default closes this
    400m harbour's basin entrance."""
    signalk = SignalKService(None)
    app.dependency_overrides[get_ocharts] = lambda: ocharts_with_de6ostim
    app.dependency_overrides[get_signalk] = lambda: signalk
    isolated_runtime.config.patch(
        {
            "routing": {
                "artifact_catzoc_allowance_mode": "off",
                "lateral_margin_m": 0.0,
                "default_draft_m": 0.5,
            }
        }
    )
    yield TestClient(app)
    isolated_runtime.config.patch(
        {
            "routing": {
                "artifact_catzoc_allowance_mode": "off",
                "artifact_endpoint_grace_radius_m": 150.0,
                "artifact_allow_restricted_entry": False,
                "lateral_margin_m": 30.0,
                "default_draft_m": 2.0,
                "under_keel_margin_m": 1.0,
                "air_draft_m": 0.0,
            }
        }
    )
    app.dependency_overrides.pop(get_ocharts, None)
    app.dependency_overrides.pop(get_signalk, None)
    signalk.close()


def _plan(client: TestClient, a: dict, b: dict, **body) -> dict:
    resp = client.post("/routing/plan", json={"from": a, "to": b, **body})
    assert resp.status_code == 200, resp.text
    return resp.json()


def test_plan_via_mivnav_bends_around_the_real_moles_into_the_basin(
    mivnav_client: TestClient,
) -> None:
    """`algorithm: "mivnav"` reaches `chartcore.mivnav_route` and comes back with a
    bent, exactly-verified route into DE6OSTIM's harbour basin."""
    body = _plan(mivnav_client, _CHANNEL_NORTH, _BASIN, draft_m=0.5)

    assert len(body["waypoints"]) > 2, body
    direct_m = _straight_line_m(_CHANNEL_NORTH, _BASIN)
    assert body["distance_nm"] * _METRES_PER_NM > direct_m * 1.15, (body, direct_m)
    legs = len(body["waypoints"]) - 1
    assert len(body["approximate_legs"]) == legs
    assert len(body["check_manually_legs"]) == legs
    assert not any(body["approximate_legs"]), body
    assert not any(body["check_manually_legs"]), body
    assert any("computed automatically from the installed charts" in w for w in body["warnings"]), body


def test_plan_via_mivnav_is_deterministic_over_http(mivnav_client: TestClient) -> None:
    first = _plan(mivnav_client, _CHANNEL_NORTH, _BASIN, draft_m=0.5)
    second = _plan(mivnav_client, _CHANNEL_NORTH, _BASIN, draft_m=0.5)
    assert first["waypoints"] == second["waypoints"]
    assert first["distance_nm"] == second["distance_nm"]


def test_no_route_falls_back_to_the_honest_straight_line(mivnav_client: TestClient) -> None:
    """A required depth no water on this fixture satisfies must come back 200 with the
    straight-line fallback and the mivnav-specific warning, never a 500.

    With no `.mivnav` built, the coarse portal-graph fallback
    (`_plan_via_mivnav_coarse`) has nothing to route around the obstruction with, so it
    returns the straight line and says that a long detour needs a built artifact."""
    body = _plan(mivnav_client, _CHANNEL_NORTH, _BASIN, draft_m=50.0)
    assert len(body["waypoints"]) == 2, body
    assert body["approximate_legs"] == [True], body
    assert any("found no path for this request" in w for w in body["warnings"]), body
    assert any("POST /routing/mivnav/build" in w for w in body["warnings"]), body


def test_debug_carries_both_the_artifact_and_topology_diagnostics(
    mivnav_client: TestClient,
) -> None:
    """`debug_legs[...]["mivnav"]` must carry the fine search's diagnostics plus the
    `chartcore::mivnav` topology layer's independent answer to the same request."""
    body = _plan(mivnav_client, _CHANNEL_NORTH, _BASIN, draft_m=0.5, debug=True)

    assert body["timings"], body
    assert any(t["step"] == "mivnav_route" for t in body["timings"]), body["timings"]

    assert body["debug_legs"] and len(body["debug_legs"]) == 1, body
    d = body["debug_legs"][0]["mivnav"]

    # The fine-search half: every field `artifact_diagnostics` reports.
    assert d["grid_cols"] > 0 and d["grid_rows"] > 0
    assert d["cell_size_m"] > 0
    assert d["ladder_cell_m"] > 0
    assert d["finest_allowed_cell_m"] == 2.0  # §4.1: max(2, 4000/2000, 0)
    assert d["catzoc_horizontal_m"] == 0.0  # the fixture sets mode "off"
    assert d["compilation_scale"] == 4000  # the fixture's own 1:4 000
    assert d["nodes_expanded"] > 0
    assert d["route_cost_mm"] > 0

    # The topology half. At 0.5m required depth this fixture is one navigable component
    # with portals into the basin, so the topology layer must find a path too. `hops`
    # may be 0: at its coarse granularity `channel_north` and `basin` can snap to the
    # same tile, which is a valid zero-hop route. Hence `>= 0` below.
    assert d["topology_band_m"] >= 0.5
    assert d["topology_components"] >= 1
    assert d["topology_portals"] > 0
    assert d["topology_route_found"] is True, d
    assert d["topology_hops"] >= 0
    assert d["topology_cost_mm"] >= 0
    assert d["topology_corridor_bbox"] is not None
    west, south, east, north = d["topology_corridor_bbox"]
    assert west <= east
    assert south <= north

    # `best_known_lower_bound_mm` is a straight-line lower bound on the fine route cost,
    # so it never exceeds `route_cost_mm`. `optimality_gap` is an upper bound on the
    # true gap, so it is never negative.
    assert 0 < d["best_known_lower_bound_mm"] <= d["route_cost_mm"]
    assert d["optimality_gap"] >= 0.0
    expected_gap = (d["route_cost_mm"] - d["best_known_lower_bound_mm"]) / d[
        "best_known_lower_bound_mm"
    ]
    assert abs(d["optimality_gap"] - expected_gap) < 1e-9
    # `topology_lower_bound_mm` bounds the topology cost (ALT landmarks off the
    # artifact), a different quantity that is only present when a built artifact was
    # used.
    assert d["topology_lower_bound_mm"] >= 0
    if d["topology_source"] == "artifact" and d["topology_route_found"]:
        assert d["topology_lower_bound_mm"] <= d["topology_cost_mm"]
    assert d["verification_status"] in ("verified", "approximate_legs", "unverified")


def test_no_debug_payload_without_the_debug_flag(mivnav_client: TestClient) -> None:
    body = _plan(mivnav_client, _CHANNEL_NORTH, _BASIN, draft_m=0.5)
    assert body["timings"] is None
    assert body["debug_legs"] is None


# -- mivnav_beam_m: demote-and-refine over real HTTP ------------
#
# The CHANNEL_SOUTH -> BASIN passage crosses one charted portal (id 5 on this fixture)
# with a measured horizontal clearance of ~102 m. CHANNEL_NORTH -> BASIN has no crossing
# to demote: both ends snap to the same topology tile.


def test_beam_knob_off_by_default_keeps_the_route_identical_to_artifact(
    mivnav_client: TestClient,
) -> None:
    """`mivnav_beam_m` defaults to `0`, which disables the demote/refine path."""
    body = _plan(mivnav_client, _CHANNEL_SOUTH, _BASIN, draft_m=0.5, debug=True)
    d = body["debug_legs"][0]["mivnav"]
    assert d["topology_demoted_portals"] == []
    assert d["mivnav_refined_portals"] == []


def test_a_beam_below_the_crossing_width_demotes_nothing(
    mivnav_client: TestClient, isolated_runtime
) -> None:
    """A 50 m beam is well under this crossing's ~102 m, so nothing is demoted and the
    route is untouched."""
    isolated_runtime.config.patch({"routing": {"mivnav_beam_m": 50.0}})
    body = _plan(mivnav_client, _CHANNEL_SOUTH, _BASIN, draft_m=0.5, debug=True)
    d = body["debug_legs"][0]["mivnav"]
    assert d["topology_demoted_portals"] == []
    assert d["mivnav_refined_portals"] == []


def test_a_beam_above_the_crossing_width_demotes_and_locally_refines_the_route(
    mivnav_client: TestClient, isolated_runtime
) -> None:
    """A beam above the crossing's measured width demotes the portal, local vector
    refinement re-routes that stretch against the chart's hazard geometry, the splice is
    verified again against the draft-aware hard constraints, and the refined route is
    returned.

    (A beam over 102 m is not a real hull; this small fixture only charts wide
    crossings, see `RoutingConfig.mivnav_beam_m`.)"""
    off = _plan(mivnav_client, _CHANNEL_SOUTH, _BASIN, draft_m=0.5)

    isolated_runtime.config.patch({"routing": {"mivnav_beam_m": 105.0}})
    on = _plan(mivnav_client, _CHANNEL_SOUTH, _BASIN, draft_m=0.5, debug=True)
    d = on["debug_legs"][0]["mivnav"]

    assert d["topology_demoted_portals"], d
    assert d["mivnav_refined_portals"], d
    # every refined portal was one of the demoted ones
    assert set(d["mivnav_refined_portals"]) <= set(d["topology_demoted_portals"])

    # the route actually moved, and did not get longer
    assert on["waypoints"] != off["waypoints"], (on["waypoints"], off["waypoints"])
    assert on["distance_nm"] <= off["distance_nm"] * 1.02

    # ...and it is still a fully exact, hazard-clear route
    legs = len(on["waypoints"]) - 1
    assert len(on["approximate_legs"]) == legs
    assert len(on["check_manually_legs"]) == legs
    assert not any(on["approximate_legs"]), on
    assert not any(on["check_manually_legs"]), on

    # the standing mivnav caveat is still attached
    assert any("computed automatically from the installed charts" in w for w in on["warnings"]), on


def test_refinement_shows_up_in_the_live_timing_line(
    mivnav_client: TestClient, isolated_runtime
) -> None:
    """The kept splice moved the route, so the per-request INFO line says so."""
    isolated_runtime.config.patch({"routing": {"mivnav_beam_m": 105.0}})
    body = _plan(mivnav_client, _CHANNEL_SOUTH, _BASIN, draft_m=0.5, debug=True)
    line = next(t for t in body["timings"] if t["step"] == "mivnav_route")
    assert "refined" in line["detail"], line


def test_the_optimality_gap_is_in_the_live_timing_line(
    mivnav_client: TestClient,
) -> None:
    """The per-request INFO line carries `gap N.NNN`."""
    body = _plan(mivnav_client, _CHANNEL_SOUTH, _BASIN, draft_m=0.5, debug=True)
    line = next(t for t in body["timings"] if t["step"] == "mivnav_route")
    assert "gap " in line["detail"], line


# -- fairway_preference_weight reaching the topology diagnostics over HTTP -

# A second real fixture, DE6OSBRH.S57, which charts a NAVLNE/RECTRC fairway (see
# `backend/data/fnc/SOURCE.txt`); DE6OSTIM charts no fairway or TSS feature.
# `chartcore/tests/mivnav_fairway_de6osbrh.rs` checks that `fairway_preference_weight`
# discounts `topology_cost_mm`; this checks the same effect through config parsing,
# `_plan_via_mivnav` and the pyo3 boundary.
_FNC_FAIRWAY_FIXTURE = REPO / "backend" / "data" / "fnc" / "DE6OSBRH.S57"

# (lon, lat): the fairway's two charted endpoints, as in `mivnav_fairway_de6osbrh.rs`.
_FAIRWAY_NORTH = {"lat": 54.43632, "lon": 13.03045}
_FAIRWAY_SOUTH = {"lat": 54.43316, "lon": 13.03667}


@pytest.fixture
def ocharts_with_de6osbrh(tmp_path: Path) -> OchartsService:
    """Same shape as `ocharts_with_de6ostim`, a different real cell."""
    set_dir = tmp_path / "ocharts" / "oeuSENC-DE6OSBRH"
    set_dir.mkdir(parents=True)
    shutil.copy(_FNC_FAIRWAY_FIXTURE, set_dir / "DE6OSBRH.senc")
    (set_dir / "keys.xml").write_text(
        "<keyList><Chart><FileName>DE6OSBRH</FileName>"
        "<RInstallKey>fabricated</RInstallKey></Chart>"
        "<ChartInfo>DE6OSBRH Set</ChartInfo><Edition>2026/01-1</Edition></keyList>"
    )
    return OchartsService(
        sets_dir=tmp_path / "ocharts",
        daemon_dir=tmp_path / "daemon",
        work_dir=tmp_path / "work",
        warm_overview=False,
    )


@pytest.fixture
def mivnav_fairway_client(ocharts_with_de6osbrh: OchartsService, isolated_runtime):
    """Same shape as `mivnav_client` above, with two settings this fixture needs.

    `under_keel_margin_m: 0.0`: the chartcore test this mirrors uses `required_depth_m =
    1.0`, so `draft_m=1.0` needs a zero margin on top.

    `artifact_endpoint_grace_radius_m: 500.0`: a `NAVLNE` marks a track line, and its
    endpoints need not lie over charted depths. The fine search finds no navigable water
    near them within the 150m default. The topology layer needs no such grace."""
    signalk = SignalKService(None)
    app.dependency_overrides[get_ocharts] = lambda: ocharts_with_de6osbrh
    app.dependency_overrides[get_signalk] = lambda: signalk
    isolated_runtime.config.patch(
        {
            "routing": {
                "artifact_catzoc_allowance_mode": "off",
                "artifact_endpoint_grace_radius_m": 500.0,
                "lateral_margin_m": 0.0,
                "under_keel_margin_m": 0.0,
                "default_draft_m": 1.0,
            }
        }
    )
    yield TestClient(app)
    isolated_runtime.config.patch(
        {
            "routing": {
                "artifact_catzoc_allowance_mode": "off",
                "artifact_endpoint_grace_radius_m": 150.0,
                "artifact_allow_restricted_entry": False,
                "lateral_margin_m": 30.0,
                "default_draft_m": 2.0,
                "under_keel_margin_m": 1.0,
                "air_draft_m": 0.0,
                "fairway_preference_weight": 0.0,
            }
        }
    )
    app.dependency_overrides.pop(get_ocharts, None)
    app.dependency_overrides.pop(get_signalk, None)
    signalk.close()


def test_fairway_preference_weight_reaches_the_topology_diagnostics_over_http(
    mivnav_fairway_client: TestClient, isolated_runtime
) -> None:
    """Raising `fairway_preference_weight` must lower
    `debug_legs[...]["mivnav"]["topology_cost_mm"]` on a route along a charted fairway,
    by about the ratio (~5x) that `mivnav_fairway_de6osbrh.rs` measures in chartcore."""
    baseline = _plan(
        mivnav_fairway_client, _FAIRWAY_NORTH, _FAIRWAY_SOUTH, draft_m=1.0, debug=True
    )
    assert baseline["debug_legs"], baseline
    baseline_cost = baseline["debug_legs"][0]["mivnav"]["topology_cost_mm"]
    assert baseline_cost > 0

    isolated_runtime.config.patch({"routing": {"fairway_preference_weight": 0.9}})
    preferred = _plan(
        mivnav_fairway_client, _FAIRWAY_NORTH, _FAIRWAY_SOUTH, draft_m=1.0, debug=True
    )
    assert preferred["debug_legs"], preferred
    preferred_cost = preferred["debug_legs"][0]["mivnav"]["topology_cost_mm"]

    assert preferred_cost < baseline_cost, (baseline_cost, preferred_cost)
    # The route itself (the fine search's answer, not steered by this weight) must be
    # unaffected; only the topology cross-check's cost changes.
    assert preferred["waypoints"] == baseline["waypoints"]


# -- tss_avoidance_weight: wiring-only, not a real-TSS-data proof ----------
#
# Checks only that `tss_avoidance_weight` reaches `chartcore.mivnav_route` and the
# topology diagnostics over HTTP, on a fixture without TSS features. The effect on real
# TSS data is covered in `chartcore/tests/mivnav_tss_us5oakee.rs`: that NOAA cell is ISO
# 8211 S-57, which needs the `s57-ingest` feature, and the backend's chartcore wheel is
# built without it.
def test_tss_avoidance_weight_reaches_the_topology_diagnostics_without_erroring(
    mivnav_client: TestClient, isolated_runtime
) -> None:
    baseline = _plan(mivnav_client, _CHANNEL_NORTH, _BASIN, draft_m=0.5, debug=True)
    assert baseline["debug_legs"], baseline
    baseline_cost = baseline["debug_legs"][0]["mivnav"]["topology_cost_mm"]

    isolated_runtime.config.patch({"routing": {"tss_avoidance_weight": 3.0}})
    weighted = _plan(mivnav_client, _CHANNEL_NORTH, _BASIN, draft_m=0.5, debug=True)
    assert weighted["debug_legs"], weighted
    weighted_cost = weighted["debug_legs"][0]["mivnav"]["topology_cost_mm"]

    # This fixture charts no TSS feature, so the weight has nothing to act on and the
    # cost must be unchanged.
    assert weighted_cost == baseline_cost, (baseline_cost, weighted_cost)
    assert weighted["waypoints"] == baseline["waypoints"]


# -- mivnav_directional_rules reaches the topology layer over HTTP ----


def test_directional_rules_off_by_default_keep_the_route_identical_to_artifact(
    mivnav_client: TestClient,
) -> None:
    """`mivnav_directional_rules` defaults to `False`: the directional semantics build
    is skipped and the diagnostics field is an empty list."""
    body = _plan(mivnav_client, _CHANNEL_NORTH, _BASIN, draft_m=0.5, debug=True)
    d = body["debug_legs"][0]["mivnav"]
    assert d["topology_directional_penalized_portals"] == []


def test_directional_rules_reach_the_topology_diagnostics_without_erroring(
    mivnav_client: TestClient, isolated_runtime
) -> None:
    """Wiring only: DE6OSTIM charts no TSSLPT/DWRTPT and its two lateral beacons are not
    near a topology crossing, so the rule has nothing to act on. The request must
    succeed with the flag set, and the fine-search route must be untouched. The effect
    on real data is covered in `chartcore/tests/mivnav_directional_us5oakee.rs`."""
    baseline = _plan(mivnav_client, _CHANNEL_NORTH, _BASIN, draft_m=0.5, debug=True)

    isolated_runtime.config.patch({"routing": {"mivnav_directional_rules": True}})
    on = _plan(mivnav_client, _CHANNEL_NORTH, _BASIN, draft_m=0.5, debug=True)
    d = on["debug_legs"][0]["mivnav"]

    assert d["topology_directional_penalized_portals"] == []
    assert d["topology_cost_mm"] == baseline["debug_legs"][0]["mivnav"]["topology_cost_mm"]
    assert on["waypoints"] == baseline["waypoints"]
    assert on["distance_nm"] == baseline["distance_nm"]


# -- the persisted `.mivnav` artifact: build it, then actually read it -----
#
# `POST /routing/mivnav/build` publishes a `.mivnav` for the DE6OSTIM chart set, and the
# next `/routing/plan` loads it instead of rebuilding the region from the request's
# cells. `chartcore/tests/mivnav_persist_de6ostim.rs` checks that the load equals the
# fresh build; these tests check the path convention, the job runner, the pyo3 seam and
# the chart-set resolution, and that every failure is reported in the response.

_SET_ID = "oeuSENC-DE6OSTIM"


@pytest.fixture
def mivnav_artifact_client(ocharts_with_de6ostim: OchartsService, isolated_runtime, tmp_path):
    """`mivnav_client` plus an isolated `data_root`.

    The artifact's path is derived from `data_root` alone
    (`mivnav.features.routing.mivnav_artifact.artifact_path`), and `isolated_runtime` is
    session-scoped, so without this a build in one test would change what a later test's
    route request reads."""
    signalk = SignalKService(None)
    app.dependency_overrides[get_ocharts] = lambda: ocharts_with_de6ostim
    app.dependency_overrides[get_signalk] = lambda: signalk
    previous_data_root = str(isolated_runtime.config.get().data_root)
    isolated_runtime.config.patch(
        {
            "data_root": str(tmp_path / "artifact-data"),
            "routing": {
                "artifact_catzoc_allowance_mode": "off",
                "lateral_margin_m": 0.0,
                "default_draft_m": 0.5,
            },
        }
    )
    yield TestClient(app)
    isolated_runtime.config.patch(
        {
            "data_root": previous_data_root,
            "routing": {
                "artifact_catzoc_allowance_mode": "off",
                "artifact_endpoint_grace_radius_m": 150.0,
                "artifact_allow_restricted_entry": False,
                "lateral_margin_m": 30.0,
                "default_draft_m": 2.0,
                "under_keel_margin_m": 1.0,
                "air_draft_m": 0.0,
            },
        }
    )
    app.dependency_overrides.pop(get_ocharts, None)
    app.dependency_overrides.pop(get_signalk, None)
    signalk.close()


def _build_artifact(client: TestClient, **body) -> dict:
    """Trigger a build and poll to completion, through the real endpoint pair. The build
    takes ~0.4s on this fixture, so the 60s ceiling only detects a hang."""
    resp = client.post("/routing/mivnav/build", json=body)
    assert resp.status_code == 200, resp.text
    deadline = time.monotonic() + 60.0
    while time.monotonic() < deadline:
        status = client.get("/routing/mivnav/build")
        assert status.status_code == 200, status.text
        body_ = status.json()
        if body_["state"] in ("done", "error"):
            return body_
        time.sleep(0.02)
    raise AssertionError("the mivnav artifact build never finished")


def _mivnav_debug(client: TestClient, **kw) -> dict:
    body = _plan(client, _CHANNEL_NORTH, _BASIN, draft_m=0.5, debug=True, **kw)
    assert body["debug_legs"], body
    return body


def test_build_publishes_a_real_artifact_and_reports_the_whole_run(
    mivnav_artifact_client: TestClient, tmp_path: Path
) -> None:
    """A `.mivnav` appears on disk for the chart set, and the job status reports what
    the build saw.

    The numbers are asserted, not just "state == done": a build that silently saw
    nothing would otherwise look like one that worked. They match
    `chartcore/tests/mivnav_persist_de6ostim.rs` and `cargo run --example mivnav_route`
    for this cell."""
    status = _build_artifact(mivnav_artifact_client)

    assert status["state"] == "done", status
    assert status["error"] == "", status
    assert status["chart_set_id"] == _SET_ID
    assert status["chart_set_sequence"] > 0
    assert status["catzoc_allowance_mode"] == "off"

    published = Path(status["path"])
    assert published.is_file(), status
    assert published.parent == tmp_path / "artifact-data" / "routing" / "mivnav"
    assert published.name == f"{_SET_ID}.catzoc-off.mivnav"
    assert status["bytes"] == published.stat().st_size > 0

    # The measured figures for this cell.
    assert status["cell_count"] == 1
    assert status["tile_count"] == 52
    assert status["total_cells"] == 3_407_872
    assert status["bands"] == 10
    assert status["portals"] > 0
    assert sum(status["tiles_per_rung"]) == status["tile_count"]
    assert len(status["tiles_per_rung"]) == len(status["resolution_ladder_m"])
    assert status["resolution_ladder_m"][0] == 2.0
    assert status["no_coverage_cells"] > 0  # §24: this cell is mostly ground
    assert status["charted_depth_cells"] > 0
    assert status["build_seconds"] > 0.0
    assert status["decode_seconds"] >= 0.0
    assert any("built" in line for line in status["log"]), status["log"]


def test_the_bake_reports_per_phase_progress_not_one_opaque_stage(
    mivnav_artifact_client: TestClient,
) -> None:
    """Building a national chart set takes minutes, so
    ``chartcore.mivnav_build_artifact``'s ``progress`` callback drives
    ``task``/``current``/``total`` and appends a log line per quadtree refine pass, per
    depth band, and around the file write.

    Asserted on the final status, because the fixture build is sub-second and its log is
    well under the 200-line cap."""
    status = _build_artifact(mivnav_artifact_client)
    assert status["state"] == "done", status
    log = status["log"]

    assert any("decoded" in line for line in log), log
    assert any(
        line.startswith("refine pass") or "leaf tiles" in line for line in log
    ), log
    # One line per depth band: "band <m> m: <c> components, <p> portals, ...".
    band_lines = [line for line in log if line.startswith("band ") and " m:" in line]
    assert len(band_lines) == status["bands"] == 10, (band_lines, log)
    assert all("shortcuts" in line for line in band_lines), band_lines
    assert any("writing .mivnav" in line for line in log), log
    # The last phase the build reported is the write.
    assert status["task"] == "writing artifact", status


def test_a_built_artifact_is_actually_read_and_agrees_with_the_rebuild(
    mivnav_artifact_client: TestClient,
) -> None:
    """The topology answer read off the published artifact must be identical to the one
    computed by rebuilding the region from the request's cells. `topology_source`
    changing from `rebuilt` to `artifact` shows that the file is read; the matching
    numbers show that it is read correctly.

    Exact equality only holds because the chart set here is one cell. On a multi-cell
    set the artifact's region is larger than the request's, so its component and portal
    counts legitimately differ."""
    before = _mivnav_debug(mivnav_artifact_client)["debug_legs"][0]["mivnav"]
    assert before["topology_source"] == "rebuilt", before
    assert "no .mivnav has been built" in (before["topology_fallback_reason"] or ""), before

    _build_artifact(mivnav_artifact_client)

    after = _mivnav_debug(mivnav_artifact_client)["debug_legs"][0]["mivnav"]
    assert after["topology_source"] == "artifact", after
    assert after["topology_fallback_reason"] is None, after

    for field in (
        "topology_band_m",
        "topology_components",
        "topology_portals",
        "topology_shortcuts",
        "topology_route_found",
        "topology_hops",
        "topology_cost_mm",
        "topology_corridor_bbox",
    ):
        assert after[field] == before[field], (field, before[field], after[field])


def test_a_second_request_reads_the_artifact_from_cache_not_from_disk(
    mivnav_artifact_client: TestClient,
) -> None:
    """`chartcore.mivnav_route` opens the `.mivnav` through a process-global cache keyed
    on `(path, sequence)` (`chartcore::mivnav::artifact_cache`), because loading a
    national artifact takes seconds and gigabytes.

    Two requests against the same artifact must give the same topology, and the second
    must add a cache hit and no miss."""
    _build_artifact(mivnav_artifact_client)

    hits0, misses0 = chartcore.mivnav_artifact_cache_stats()
    first = _mivnav_debug(mivnav_artifact_client)["debug_legs"][0]["mivnav"]
    hits1, misses1 = chartcore.mivnav_artifact_cache_stats()
    second = _mivnav_debug(mivnav_artifact_client)["debug_legs"][0]["mivnav"]
    hits2, misses2 = chartcore.mivnav_artifact_cache_stats()

    assert first["topology_source"] == second["topology_source"] == "artifact"
    for field in (
        "topology_components",
        "topology_portals",
        "topology_shortcuts",
        "topology_route_found",
        "topology_hops",
        "topology_cost_mm",
        "topology_corridor_bbox",
    ):
        assert first[field] == second[field], (field, first[field], second[field])

    # The second request against an unchanged artifact is served from the cache.
    assert misses2 == misses1, ("second request re-read the file", misses1, misses2)
    assert hits2 > hits1, ("second request was not a cache hit", hits1, hits2)
    # The first request after a build reads the new file at most once.
    assert misses1 - misses0 <= 1, ("first request read more than once", misses0, misses1)


def test_reading_the_artifact_does_not_change_the_route_itself(
    mivnav_artifact_client: TestClient,
) -> None:
    """The topology layer only cross-checks the route, so whether its numbers come from
    the artifact or a rebuild must not move the waypoints."""
    before = _plan(mivnav_artifact_client, _CHANNEL_NORTH, _BASIN, draft_m=0.5)
    _build_artifact(mivnav_artifact_client)
    after = _plan(mivnav_artifact_client, _CHANNEL_NORTH, _BASIN, draft_m=0.5)

    assert after["waypoints"] == before["waypoints"]
    assert after["distance_nm"] == before["distance_nm"]
    assert after["approximate_legs"] == before["approximate_legs"]
    assert after["check_manually_legs"] == before["check_manually_legs"]


def test_a_stale_artifact_is_refused_by_name_and_warned_about(
    mivnav_artifact_client: TestClient, ocharts_with_de6ostim: OchartsService, tmp_path: Path
) -> None:
    """An artifact that is on disk but out of date must not be used.

    Moving the chart set's `sequence` (the max mtime over its directory) is what a chart
    update does. The request must then not use the file, name which component is stale,
    and say so in a user-facing warning."""
    _build_artifact(mivnav_artifact_client)
    fresh = _mivnav_debug(mivnav_artifact_client)["debug_legs"][0]["mivnav"]
    assert fresh["topology_source"] == "artifact", fresh

    # A chart update: bump the set directory's max mtime, then force a rescan (its rate
    # limit would keep serving the cached sequence).
    set_dir = tmp_path / "ocharts" / _SET_ID
    bumped = max(p.stat().st_mtime_ns for p in [set_dir, *set_dir.iterdir()]) + 5_000_000_000
    os.utime(set_dir / "keys.xml", ns=(bumped, bumped))
    ocharts_with_de6ostim.invalidate()

    body = _mivnav_debug(mivnav_artifact_client)
    stale = body["debug_legs"][0]["mivnav"]
    assert stale["topology_source"] == "rebuilt", stale
    reason = stale["topology_fallback_reason"] or ""
    assert "sequence" in reason, reason
    assert any("was not used" in w for w in body["warnings"]), body["warnings"]
    assert any(reason in w for w in body["warnings"]), body["warnings"]

    # The rebuild still answers: a stale artifact costs the precomputation, never the
    # route.
    assert stale["topology_route_found"] is True, stale
    assert body["waypoints"] == _plan(
        mivnav_artifact_client, _CHANNEL_NORTH, _BASIN, draft_m=0.5
    )["waypoints"]


def test_no_artifact_falls_back_quietly_but_says_so_in_the_diagnostics(
    mivnav_artifact_client: TestClient,
) -> None:
    """With no artifact ever built: rebuild, name the reason in the diagnostics, and add
    no user-facing warning. Unlike a stale artifact this is not a safety signal, and
    warning on every route would teach users to ignore warnings."""
    body = _mivnav_debug(mivnav_artifact_client)
    d = body["debug_legs"][0]["mivnav"]
    assert d["topology_source"] == "rebuilt"
    assert "no .mivnav has been built" in (d["topology_fallback_reason"] or "")
    assert not any("was not used" in w for w in body["warnings"]), body["warnings"]


def test_artifacts_listing_reports_missing_then_usable(
    mivnav_artifact_client: TestClient,
) -> None:
    """`GET /routing/mivnav/artifacts` tells whether there is a usable artifact without
    planning a route."""
    before = mivnav_artifact_client.get("/routing/mivnav/artifacts")
    assert before.status_code == 200, before.text
    listing = before.json()
    assert listing["catzoc_allowance_mode"] == "off"
    assert len(listing["artifacts"]) == 1
    entry = listing["artifacts"][0]
    assert entry["chart_set_id"] == _SET_ID
    assert entry["cells"] == 1
    assert entry["present"] is False
    assert entry["usable"] is False
    assert entry["kind"] == "missing"

    _build_artifact(mivnav_artifact_client)

    entry = mivnav_artifact_client.get("/routing/mivnav/artifacts").json()["artifacts"][0]
    assert entry["present"] is True
    assert entry["usable"] is True
    assert entry["kind"] is None
    assert entry["reason"] is None
    assert entry["built_sequence"] == entry["current_sequence"]


def test_an_artifact_built_under_another_catzoc_mode_is_not_used(
    mivnav_artifact_client: TestClient, isolated_runtime
) -> None:
    """`catzoc_allowance_mode` is baked into every cell of the artifact, but the
    `.mivnav` header does not record it and `staleness()` cannot see it. So the mode is
    part of the file name, and switching modes must read as "no artifact for this mode":
    an artifact built under `off` would answer a `full` request with a laxer hazard
    policy."""
    _build_artifact(mivnav_artifact_client)
    assert (
        _mivnav_debug(mivnav_artifact_client)["debug_legs"][0]["mivnav"]["topology_source"]
        == "artifact"
    )

    isolated_runtime.config.patch({"routing": {"artifact_catzoc_allowance_mode": "half"}})
    listing = mivnav_artifact_client.get("/routing/mivnav/artifacts").json()
    assert listing["catzoc_allowance_mode"] == "half"
    assert listing["artifacts"][0]["kind"] == "missing", listing


def test_build_refuses_an_unknown_chart_set(mivnav_artifact_client: TestClient) -> None:
    resp = mivnav_artifact_client.post(
        "/routing/mivnav/build", json={"chart_set_id": "not-installed"}
    )
    assert resp.status_code == 409, resp.text
    assert "not-installed" in resp.json()["detail"]


def test_build_refuses_a_chart_set_id_that_is_not_a_path_token(
    mivnav_artifact_client: TestClient,
) -> None:
    """A traversal guard: the id reaches `artifact_path` straight from the request body.
    Refused before the job starts, so the caller gets a 4xx rather than a background
    failure."""
    resp = mivnav_artifact_client.post(
        "/routing/mivnav/build", json={"chart_set_id": "../../etc/passwd"}
    )
    # 409 (no such installed set) is reached first: only an installed set can be built,
    # and the store's id rule excludes anything that is not a plain token.
    assert resp.status_code in (409, 422), resp.text


def test_cancelling_when_nothing_runs_is_a_409(mivnav_artifact_client: TestClient) -> None:
    resp = mivnav_artifact_client.post("/routing/mivnav/build/cancel")
    assert resp.status_code == 409, resp.text


def test_build_status_is_always_pollable_and_well_formed(
    mivnav_artifact_client: TestClient,
) -> None:
    """The status endpoint must always answer with the full typed blob, never a 404,
    because a UI polls it before triggering anything.

    `state == "idle"` is not asserted: the build runner is a per-process singleton (see
    `mivnav.features.routing.runtime`), so it may report an earlier test's finished
    build."""
    body = mivnav_artifact_client.get("/routing/mivnav/build").json()
    assert body["state"] in ("idle", "fetch", "bake", "done", "error")
    for key in ("chart_set_id", "catzoc_allowance_mode", "path", "error", "detail"):
        assert isinstance(body[key], str), (key, body)
    for key in ("tile_count", "total_cells", "bands", "portals", "bytes", "cell_count"):
        assert isinstance(body[key], int), (key, body)
    assert isinstance(body["tiles_per_rung"], list)
    assert isinstance(body["log"], list)


@pytest.fixture
def ocharts_with_two_overlapping_sets(tmp_path: Path) -> OchartsService:
    """The same real cell installed as two chart sets, so one corridor has two sets
    covering it (no two of the committed fixtures overlap). The selection rule is under
    test, not the geometry.

    It has its own sets directory (`two-sets/`): both fixtures share one `tmp_path`, and
    scanning `ocharts/` would also pick up `ocharts_with_de6ostim`'s set."""
    for set_id in ("oeuSENC-DE6OSTIM-a", "oeuSENC-DE6OSTIM-b"):
        set_dir = tmp_path / "two-sets" / set_id
        set_dir.mkdir(parents=True)
        shutil.copy(_FNC_FIXTURE, set_dir / "DE6OSTIM.senc")
        (set_dir / "keys.xml").write_text(
            "<keyList><Chart><FileName>DE6OSTIM</FileName>"
            "<RInstallKey>fabricated</RInstallKey></Chart>"
            f"<ChartInfo>{set_id}</ChartInfo><Edition>2026/01-1</Edition></keyList>"
        )
    return OchartsService(
        sets_dir=tmp_path / "two-sets",
        daemon_dir=tmp_path / "two-sets-daemon",
        work_dir=tmp_path / "two-sets-work",
        warm_overview=False,
    )


def test_a_corridor_spanning_two_chart_sets_reads_the_dominant_sets_artifact(
    ocharts_with_two_overlapping_sets: OchartsService,
    mivnav_artifact_client: TestClient,
    isolated_runtime,
) -> None:
    """A `.mivnav` covers one chart set. When two sets chart a corridor, the request
    reads the dominant one's (most fine cells, then finest scale, then id) and names the
    set it lacks in the timings. That is safe because the fine search over every set's
    cells decides the route.

    With two sets installed, a build without `chart_set_id` is a 409: building the wrong
    one would cost minutes of CPU."""
    app.dependency_overrides[get_ocharts] = lambda: ocharts_with_two_overlapping_sets

    assert mivnav_artifact_client.post("/routing/mivnav/build", json={}).status_code == 409

    # Neither built: rebuilt, and the reason names both sets.
    d = _mivnav_debug(mivnav_artifact_client)["debug_legs"][0]["mivnav"]
    assert d["topology_source"] == "rebuilt", d
    assert "spans 2 chart sets" in (d["topology_fallback_reason"] or ""), d
    assert "none with a .mivnav" in (d["topology_fallback_reason"] or ""), d

    # Only the second (the tie-break loser) built: its artifact is read.
    status = _build_artifact(mivnav_artifact_client, chart_set_id="oeuSENC-DE6OSTIM-b")
    assert status["state"] == "done", status
    body = _mivnav_debug(mivnav_artifact_client)
    d = body["debug_legs"][0]["mivnav"]
    assert d["topology_source"] == "artifact", d
    assert d["topology_route_found"] is True, d

    status = _build_artifact(mivnav_artifact_client, chart_set_id="oeuSENC-DE6OSTIM-a")
    assert status["state"] == "done", status
    body = _mivnav_debug(mivnav_artifact_client)
    d = body["debug_legs"][0]["mivnav"]
    assert d["topology_source"] == "artifact", d
    assert d["topology_route_found"] is True, d
    step = next(t for t in body["timings"] if t["step"] == "mivnav_artifact_dominant")
    assert "topology from oeuSENC-DE6OSTIM-a's" in step["detail"], step
    assert "lacks oeuSENC-DE6OSTIM-b" in step["detail"], step


class _OchartsWithOverviewSet:
    """The real service, with every cell of one set labelled as a 1:1,500,000 overview
    cell in its header data only. The fine search still reads the real decoded cells of
    both sets."""

    def __init__(self, inner: OchartsService, overview_set: str) -> None:
        self._inner = inner
        self._overview_set = overview_set

    def sets(self):
        out = {}
        for set_id, cs in self._inner.sets().items():
            if set_id == self._overview_set:
                cs = dataclasses.replace(
                    cs, cells=[dataclasses.replace(c, scale=1_500_000) for c in cs.cells]
                )
            out[set_id] = cs
        return out

    def __getattr__(self, name):
        return getattr(self._inner, name)


def test_an_overview_only_second_set_does_not_disqualify_the_artifact(
    ocharts_with_two_overlapping_sets: OchartsService,
    mivnav_artifact_client: TestClient,
    isolated_runtime,
) -> None:
    """One overview cell from another set in the corridor must not make the route skip
    the built artifact and rebuild the topology. The set that charts the corridor at a
    finer scale is the one the request is about."""
    wrapped = _OchartsWithOverviewSet(ocharts_with_two_overlapping_sets, "oeuSENC-DE6OSTIM-b")
    app.dependency_overrides[get_ocharts] = lambda: wrapped
    status = _build_artifact(mivnav_artifact_client, chart_set_id="oeuSENC-DE6OSTIM-a")
    assert status["state"] == "done", status

    d = _mivnav_debug(mivnav_artifact_client)["debug_legs"][0]["mivnav"]
    assert d["topology_source"] == "artifact", d
    assert d["topology_fallback_reason"] is None, d
    assert d["topology_route_found"] is True, d


def test_coarse_fallback_reports_a_disconnected_portal_graph_at_this_draft(
    mivnav_artifact_client: TestClient,
) -> None:
    """The fine search finds no path and the built `.mivnav`'s portal graph has no
    connection at the requested draft (this harbour's portals cap at ~2 m). The coarse
    fallback must say exactly that, with a straight line, and the `mivnav_coarse` timing
    line records it too."""
    _build_artifact(mivnav_artifact_client)
    body = _plan(
        mivnav_artifact_client, _CHANNEL_SOUTH, _BASIN, draft_m=8.0, debug=True
    )
    assert len(body["waypoints"]) == 2, body
    assert body["approximate_legs"] == [True], body
    assert any(
        "portal graph has no connection" in w and "at this draft" in w
        for w in body["warnings"]
    ), body["warnings"]
    assert any(
        t["step"] == "mivnav_coarse" and "no portal path" in t["detail"]
        for t in body["timings"]
    ), body["timings"]


def test_stitch_mivnav_coarse_route_concatenates_real_per_leg_fine_searches(
    ocharts_with_de6ostim: OchartsService,
) -> None:
    """Given a coarse `(lon, lat)` guide whose consecutive pairs are all routable by the
    fine search, `_stitch_mivnav_coarse_route` returns one `StitchedRoute` with the
    per-leg searches concatenated (no duplicated shared point) and a summed distance.
    Called directly, because DE6OSTIM is too small to trigger the multi-leg path over
    HTTP."""
    from mivnav.features.routing.config import RoutingConfig
    from mivnav.features.routing.hazards import Timings
    from mivnav.features.routing.routes import _stitch_mivnav_coarse_route

    cfg = RoutingConfig(artifact_catzoc_allowance_mode="off", lateral_margin_m=0.0)
    guide = [
        (_CHANNEL_SOUTH["lon"], _CHANNEL_SOUTH["lat"]),
        (_CHANNEL_NORTH["lon"], _CHANNEL_NORTH["lat"]),
        (_BASIN["lon"], _BASIN["lat"]),
    ]
    stitched, debug_legs = _stitch_mivnav_coarse_route(
        ocharts_with_de6ostim,
        guide,
        required_depth_m=0.5,
        cfg=cfg,
        timings=Timings(),
    )
    assert stitched is not None
    assert debug_legs == [], "no leg failed, so no debug payload"
    assert len(stitched.waypoints) >= 3, stitched.waypoints
    assert stitched.distance_m > 0
    # One flag per leg, both arrays, matching the concatenated leg count.
    assert len(stitched.approximate_legs) == len(stitched.waypoints) - 1
    assert len(stitched.check_manually_legs) == len(stitched.waypoints) - 1
    # Endpoints are the snapped start/destination, which land within a cell or so of
    # what was asked for.
    first_lon, first_lat = stitched.waypoints[0]
    last_lon, last_lat = stitched.waypoints[-1]
    assert haversine_m(Point(first_lat, first_lon), Point(*reversed(guide[0]))) < 500
    assert haversine_m(Point(last_lat, last_lon), Point(*reversed(guide[-1]))) < 500
    # The shared coarse point (CHANNEL_NORTH) is not duplicated at the leg seam.
    assert all(
        stitched.waypoints[k] != stitched.waypoints[k + 1]
        for k in range(len(stitched.waypoints) - 1)
    ), stitched.waypoints


def test_stitch_collects_a_debug_bundle_for_a_leg_the_fine_search_rejects(
    ocharts_with_de6ostim: OchartsService,
) -> None:
    """With `collect_debug`, a leg the fine search cannot follow contributes one
    `find_artifact_route_debug` payload: which failure point fired, the constraint rings
    and the search grid. Forced here with a 50 m `required_depth_m`, which no water in
    this 4 m harbour clears, so the single leg fails and the stitch returns `None`."""
    from mivnav.features.routing.config import RoutingConfig
    from mivnav.features.routing.hazards import Timings
    from mivnav.features.routing.routes import _stitch_mivnav_coarse_route

    cfg = RoutingConfig(artifact_catzoc_allowance_mode="off", lateral_margin_m=0.0)
    guide = [
        (_CHANNEL_SOUTH["lon"], _CHANNEL_SOUTH["lat"]),
        (_BASIN["lon"], _BASIN["lat"]),
    ]
    stitched, debug_legs = _stitch_mivnav_coarse_route(
        ocharts_with_de6ostim,
        guide,
        required_depth_m=50.0,
        cfg=cfg,
        timings=Timings(),
        collect_debug=True,
    )
    assert stitched is None
    assert len(debug_legs) == 1
    leg = debug_legs[0]
    assert leg["reason"] in {"start_blocked", "goal_blocked", "severed", "no_field"}
    assert leg["from"] == [_CHANNEL_SOUTH["lon"], _CHANNEL_SOUTH["lat"]]
    assert "hard" in leg["constraint_rings"]
    assert "charted_depth" in leg["constraint_rings"]
    if leg["field"] is not None:
        assert isinstance(leg["field"]["codes_b64"], str)
        assert leg["field"]["cols"] > 0 and leg["field"]["rows"] > 0
        assert len(leg["field"]["corners"]) == 4

    # With debug off the failure path collects nothing.
    _, no_debug = _stitch_mivnav_coarse_route(
        ocharts_with_de6ostim, guide, required_depth_m=50.0, cfg=cfg, timings=Timings()
    )
    assert no_debug == []


def test_coarse_fallback_without_a_single_set_artifact_names_the_build_endpoint(
    ocharts_with_two_overlapping_sets: OchartsService,
    mivnav_artifact_client: TestClient,
    isolated_runtime,
) -> None:
    """The fine search finds no path, the corridor spans two chart sets, and neither has
    a `.mivnav` built. The response is a straight line that points at the build
    endpoint, never a 500."""
    app.dependency_overrides[get_ocharts] = lambda: ocharts_with_two_overlapping_sets
    body = _plan(
        mivnav_artifact_client, _CHANNEL_SOUTH, _BASIN, draft_m=8.0
    )
    assert len(body["waypoints"]) == 2, body
    assert any(
        "no chart set with a built .mivnav covers this route" in w
        and "POST /routing/mivnav/build" in w
        for w in body["warnings"]
    ), body["warnings"]


def test_coarse_fallback_uses_the_dominant_built_set_when_the_bbox_clips_another(
    ocharts_with_two_overlapping_sets: OchartsService,
    mivnav_artifact_client: TestClient,
    isolated_runtime,
) -> None:
    """A corridor bbox that clips a second installed set's border cells must not
    disqualify the coarse fallback: it uses the built set that
    `_mivnav_artifact_for_request` picked. The draft here leaves this harbour's portal
    graph disconnected, so the result is still a straight line, but the timings show
    that the built set was queried."""
    app.dependency_overrides[get_ocharts] = lambda: ocharts_with_two_overlapping_sets
    status = _build_artifact(mivnav_artifact_client, chart_set_id="oeuSENC-DE6OSTIM-a")
    assert status["state"] == "done", status

    body = _plan(
        mivnav_artifact_client, _CHANNEL_SOUTH, _BASIN, draft_m=8.0, debug=True
    )
    assert any(
        t["step"] in ("mivnav_coarse_artifact", "mivnav_artifact_dominant")
        and "oeuSENC-DE6OSTIM-a" in t["detail"]
        for t in body["timings"]
    ), body["timings"]
    assert any(t["step"] == "mivnav_coarse" for t in body["timings"]), body["timings"]


class _OchartsWithOneUndecodableCell:
    """The real service, with one named cell's file gone after the header scan.

    A file that will not read is dropped at the header scan, so the case "header fine,
    full decode fails" is injected by pointing the scanned cell at a missing file. The
    build decodes in a child process, so the failure has to be in the file it opens."""

    def __init__(self, inner: OchartsService, fail_cell: str, broken_dir: Path) -> None:
        self._inner = inner
        self._fail_cell = fail_cell
        self._broken_dir = broken_dir

    @property
    def s52_source(self):
        return self._inner.s52_source

    def sets(self):
        out = {}
        for set_id, cs in self._inner.sets().items():
            cells = []
            for cell in cs.cells:
                if cell.path.name == self._fail_cell:
                    # Gone since the scan (chartcore's reader takes even a
                    # truncated or junk file as a cell with no features).
                    cell = dataclasses.replace(cell, path=self._broken_dir / cell.path.name)
                cells.append(cell)
            out[set_id] = dataclasses.replace(cs, cells=cells)
        return out


def test_a_cell_that_will_not_decode_fails_the_build_instead_of_publishing_half(
    ocharts_with_de6ostim: OchartsService, mivnav_artifact_client: TestClient, tmp_path: Path
) -> None:
    """A route request drops an undecodable cell and carries on. A build must not: the
    artifact records only `(chart_set_id, sequence)`, so `staleness()` could never
    notice that it covers fewer cells than the set, and every route would trust it. The
    build must fail, name the cells, and leave nothing behind."""
    broken = _OchartsWithOneUndecodableCell(
        ocharts_with_de6ostim, "DE6OSTIM.senc", tmp_path / "broken"
    )
    app.dependency_overrides[get_ocharts] = lambda: broken

    status = _build_artifact(mivnav_artifact_client)

    assert status["state"] == "error", status
    assert "would not decode" in status["error"], status
    assert "DE6OSTIM.senc" in status["error"], status
    assert status["skipped_cells"] == 1, status
    assert status["cell_count"] == 0, status
    # Nothing published, and the status endpoint still says so.
    assert not (tmp_path / "artifact-data" / "routing" / "mivnav").exists()
    entry = mivnav_artifact_client.get("/routing/mivnav/artifacts").json()["artifacts"][0]
    assert entry["usable"] is False and entry["kind"] == "missing", entry


def test_the_config_guard_refuses_a_chart_config_patch_while_a_build_runs() -> None:
    """A build decodes through the `OchartsService` it was handed; a `PATCH /config`
    touching the ocharts slice or `data_root` would rebuild that service, close the one
    in use and move the output. The same hook as
    `mivnav.features.ocharts.runtime.ocharts_guard`.

    Tests the predicate, because a race against a real 0.4s build would be flaky."""
    from mivnav.features.routing.runtime import routing_guard

    from mivnav.config.model import Config

    class _Runtime:
        def __init__(self, busy: bool) -> None:
            self._busy = busy

        def build_decoding(self) -> bool:
            return self._busy

    current = Config()
    same = Config()
    moved_root = current.model_copy(update={"data_root": current.data_root / "elsewhere"})
    other_ocharts = current.model_copy(
        update={
            "ocharts": current.ocharts.model_copy(
                update={"rescan_interval_s": current.ocharts.rescan_interval_s + 1}
            )
        }
    )

    # Idle: nothing is ever vetoed.
    assert routing_guard(_Runtime(False), current, moved_root) is None
    assert routing_guard(_Runtime(False), current, other_ocharts) is None

    # Busy: only patches that would rebuild the service/move the output.
    assert routing_guard(_Runtime(True), current, same) is None
    for candidate in (moved_root, other_ocharts):
        reason = routing_guard(_Runtime(True), current, candidate)
        assert reason is not None and "build is decoding" in reason, reason
