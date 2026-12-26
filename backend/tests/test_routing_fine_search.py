# SPDX-License-Identifier: GPL-2.0-only
"""``POST /routing/plan``'s fine-search settings (the ``artifact_*`` fields, the depth
tiers and the vessel fields) reaching ``chartcore`` and changing the route, against the
real ``backend/data/fnc/DE6OSTIM.S57`` fixture through the HTTP layer. The search itself
is covered by chartcore's own tests.

Two facts about this fixture shape most tests below:

- it charts no ``M_QUAL``, so the ``"full"`` CATZOC mode buffers every hazard by a
  kilometre, which closes a 400m harbour.
- it charts no ``RESARE``/``MIPARE``/``MARCUL``/``FSHFAC`` (and no
  ``UNSARE``/``M_COVR``/``BRIDGE``), so the restricted-entry test can only check the
  wiring.
"""

from __future__ import annotations

import shutil
from pathlib import Path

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

# The points `chartcore/tests/routing_artifact_de6ostim.rs` uses, as `{"lat": ...,
# "lon": ...}`. The west-side channel is the only substantial stretch this cell leaves
# navigable at a small required depth; the basin is reachable only around the charted
# moles. `test_routing.py`'s `_CLEAR_OF_THE_LAND` does not work here: its west point is
# outside the charted coverage, which this algorithm blocks beyond the grace radius.
_CHANNEL_NORTH = {"lat": 53.9930, "lon": 11.3711}
_CHANNEL_SOUTH = {"lat": 53.9896, "lon": 11.3711}
_BASIN = {"lat": 53.992133, "lon": 11.37513}
# Inside the charted land, ~90m from navigable water: within the default 150m grace
# radius, so it is snapped to the nearest navigable point.
_INSIDE_THE_LAND = {"lat": 53.9910, "lon": 11.3750}
# ~93m north of the cell's charted coverage (extent north edge 53.993167): uncharted, so
# grace-eligible on the first leg only.
_JUST_OUTSIDE_COVERAGE = {"lat": 53.9940, "lon": 11.3711}
# ~370m north of it: beyond the grace radius.
_WELL_OUTSIDE_COVERAGE = {"lat": 53.9965, "lon": 11.3711}

_METRES_PER_NM = 1852.0


def _straight_line_m(a: dict, b: dict) -> float:
    return haversine_m(Point(a["lat"], a["lon"]), Point(b["lat"], b["lon"]))


# `test_routing.py`'s check that no waypoint is inside `_LAND_BBOX` does not fit here:
# the basin lies inside the land's bounding box. Instead the route must be materially
# longer than the direct line, and every leg must pass the exact verifier
# (`approximate_legs` all `False`).


@pytest.fixture
def ocharts_with_de6ostim(tmp_path: Path) -> OchartsService:
    """A real ``OchartsService`` serving one real, unencrypted cell. Duplicated from
    ``test_routing.py`` so an edit there cannot break these tests."""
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
def fine_client(ocharts_with_de6ostim: OchartsService, isolated_runtime):
    """``TestClient`` on the real fixture set, with the session runtime's config
    restored afterwards.

    ``lateral_margin_m: 0.0`` is needed: the fine search treats it as a hard buffer, and
    the 30m default closes this 400m harbour's basin entrance (unreachable at 10m and
    above). Tests that care about the margin set it themselves. """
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
                # Restored too, not just the fields this fixture set: the
                # `isolated_runtime` config is session-scoped, so anything a test
                # patches would leak into later tests.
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


# -- a real route on real chart data ---------------------------------------


# -- artifact_catzoc_allowance_mode: a real behaviour change ----------------


def test_catzoc_mode_changes_whether_this_harbour_is_navigable_at_all(
    fine_client: TestClient, isolated_runtime
) -> None:
    """The identical request routes at `"off"` and is refused at `"full"`, on the same
    chart.

    The cell charts no `M_QUAL`, so the D/U fallback gives every hazard a 1000m
    horizontal buffer, which closes a 400m harbour (as in chartcore's
    `catzoc_full_really_closes_water_this_cell_leaves_open`). The response is a
    straight-line fallback, not a 500."""
    open_water = _plan(fine_client, _CHANNEL_NORTH, _CHANNEL_SOUTH, draft_m=0.5)
    assert not any(open_water["approximate_legs"]), open_water

    isolated_runtime.config.patch({"routing": {"artifact_catzoc_allowance_mode": "full"}})
    closed = _plan(fine_client, _CHANNEL_NORTH, _CHANNEL_SOUTH, draft_m=0.5)

    # The straight-line fallback: never an error, never a silent gap.
    assert len(closed["waypoints"]) == 2, closed
    assert closed["approximate_legs"] == [True], closed
    assert any("found no path" in w for w in closed["warnings"]), closed
    # The reason names the setting responsible.
    assert any("CATZOC allowance 'full'" in w for w in closed["warnings"]), closed


def test_catzoc_mode_depth_only_still_applies_the_depth_allowance(
    fine_client: TestClient, isolated_runtime
) -> None:
    """`"depth_only"` skips the horizontal buffer but keeps the depth allowance. The D/U
    allowance (2.00m + 5%) alone puts this harbour's shallow edge below a boat needing
    1.5m. Its deep edge still clears, so the channel opens only as the last-resort "may
    be deep enough" crossing: routed, warned, and those legs flagged."""
    isolated_runtime.config.patch({"routing": {"artifact_catzoc_allowance_mode": "depth_only"}})
    body = _plan(fine_client, _CHANNEL_NORTH, _CHANNEL_SOUTH, draft_m=0.5)
    assert not any(body["approximate_legs"]), body
    assert any("shallowest depth is less than this boat needs" in w for w in body["warnings"]), body
    assert any(body["check_manually_legs"]), body


# -- artifact_endpoint_grace_radius_m ---------------------------------------


def test_grace_lets_a_route_start_in_uncharted_water_and_flags_that_leg(
    fine_client: TestClient,
) -> None:
    """A start ~93m outside the charted coverage is unknown water, which this algorithm
    blocks. The first leg alone may cross it within the grace radius
    (`RoutingConfig.artifact_endpoint_grace_radius_m`), so the request gets a real route
    with only that leg flagged. Without it a marina at the edge of a cell's coverage
    would be unreachable."""
    body = _plan(fine_client, _JUST_OUTSIDE_COVERAGE, _CHANNEL_SOUTH, draft_m=0.5)

    assert len(body["waypoints"]) >= 2, body
    assert body["check_manually_legs"][0] is True, body
    # The flag is in check_manually_legs, not approximate_legs: the leg's geometry is
    # verified, its chart data is missing.
    assert not any(body["approximate_legs"]), body


def test_grace_radius_zero_refuses_that_same_request(
    fine_client: TestClient, isolated_runtime
) -> None:
    """`0` disables grace, and the request that succeeded above has no route."""
    with_grace = _plan(fine_client, _JUST_OUTSIDE_COVERAGE, _CHANNEL_SOUTH, draft_m=0.5)
    assert with_grace["check_manually_legs"][0] is True, with_grace

    isolated_runtime.config.patch({"routing": {"artifact_endpoint_grace_radius_m": 0.0}})
    without = _plan(fine_client, _JUST_OUTSIDE_COVERAGE, _CHANNEL_SOUTH, draft_m=0.5)
    assert without["waypoints"] and len(without["waypoints"]) == 2, without
    assert without["approximate_legs"] == [True], without
    assert any("found no path" in w for w in without["warnings"]), without


def test_a_start_well_beyond_the_grace_radius_falls_back_to_a_straight_line(
    fine_client: TestClient,
) -> None:
    """~370m outside the charted coverage is uncharted water beyond the default 150m
    grace. The response is still a drawable line with a reason, never an error."""
    body = _plan(fine_client, _WELL_OUTSIDE_COVERAGE, _CHANNEL_SOUTH, draft_m=0.5)
    assert len(body["waypoints"]) == 2, body
    assert body["approximate_legs"] == [True], body
    assert any("found no path" in w for w in body["warnings"]), body


def test_an_endpoint_inside_charted_land_is_snapped_and_the_move_is_reported(
    fine_client: TestClient,
) -> None:
    """A destination inside a hard-blocking feature is moved to the nearest navigable
    point within the grace radius, and the distance is reported.

    The warning threshold is the grid's cell size (see `_plan_via_mivnav`): snapping to
    cell centres moves every endpoint by up to half a grid diagonal, so the navigable
    start of this same request must not produce a warning."""
    body = _plan(fine_client, _CHANNEL_NORTH, _INSIDE_THE_LAND, draft_m=0.5)

    moved = [w for w in body["warnings"] if "was moved" in w]
    assert len(moved) == 1, body["warnings"]
    assert "destination" in moved[0], moved
    # The route ends about as far from the requested point as the warning says, and
    # every leg still verifies exactly.
    end = body["waypoints"][-1]
    assert _straight_line_m(end, _INSIDE_THE_LAND) > 50.0, body
    assert not any(body["approximate_legs"]), body


# -- artifact_allow_restricted_entry ---------------------------------------


def test_allow_restricted_entry_reaches_chartcore_with_the_configured_value(
    fine_client: TestClient, isolated_runtime, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Checks the wiring only: config field → `_plan_via_mivnav` → `find_artifact_route`
    → the pyo3 keyword. The fixture charts no `RESARE`, `MIPARE`, `MARCUL` or `FSHFAC`,
    so the flag cannot change a route here; its effect is covered by the
    `restrn_8_blocks_by_default_and_the_override_releases_it` tests in
    `chartcore::routing::artifact::constraints`."""
    import mivnav.features.routing.hazards as hazards_module

    seen: list[bool] = []
    real = hazards_module.chartcore.mivnav_route

    def recording_artifact_route(*args, **kwargs):
        seen.append(kwargs["allow_restricted_entry"])
        return real(*args, **kwargs)

    monkeypatch.setattr(hazards_module.chartcore, "mivnav_route", recording_artifact_route)

    _plan(fine_client, _CHANNEL_NORTH, _CHANNEL_SOUTH, draft_m=0.5)
    assert seen == [False], seen

    isolated_runtime.config.patch({"routing": {"artifact_allow_restricted_entry": True}})
    _plan(fine_client, _CHANNEL_NORTH, _CHANNEL_SOUTH, draft_m=0.5)
    assert seen == [False, True], seen


def test_depth_tier_config_reaches_chartcore_with_the_name_mapping(
    fine_client: TestClient, isolated_runtime, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The charted-depth tiers: `RoutingConfig.avoid_depth_below_m` /
    `soft_prefer_depth_below_m` become the pyo3 `avoid_depth_m` / `soft_prefer_depth_m`,
    and `avoid_depth_weight` / `soft_prefer_depth_weight` become `avoid_depth_weight` /
    `prefer_depth_weight`. Wiring only; the behaviour is covered in chartcore."""
    import mivnav.features.routing.hazards as hazards_module

    seen: list[dict] = []
    real = hazards_module.chartcore.mivnav_route

    def recording(*args, **kwargs):
        seen.append({k: kwargs[k] for k in ("avoid_depth_m", "soft_prefer_depth_m", "avoid_depth_weight", "prefer_depth_weight")})
        return real(*args, **kwargs)

    monkeypatch.setattr(hazards_module.chartcore, "mivnav_route", recording)

    # Default: tiers on at the config defaults (4 m / 6 m).
    _plan(fine_client, _CHANNEL_NORTH, _CHANNEL_SOUTH, draft_m=0.5)
    assert seen[-1] == {
        "avoid_depth_m": 4.0,
        "soft_prefer_depth_m": 6.0,
        "avoid_depth_weight": 3.0,
        "prefer_depth_weight": 0.8,
    }, seen[-1]

    isolated_runtime.config.patch(
        {
            "routing": {
                "avoid_depth_below_m": 5.5,
                "avoid_depth_weight": 2.0,
                "soft_prefer_depth_below_m": 9.0,
                "soft_prefer_depth_weight": 0.4,
            }
        }
    )
    _plan(fine_client, _CHANNEL_NORTH, _CHANNEL_SOUTH, draft_m=0.5)
    assert seen[-1] == {
        "avoid_depth_m": 5.5,
        "soft_prefer_depth_m": 9.0,
        "avoid_depth_weight": 2.0,
        "prefer_depth_weight": 0.4,
    }, seen[-1]


def test_the_shared_vessel_fields_reach_chartcore_combined_the_documented_way(
    fine_client: TestClient, isolated_runtime, monkeypatch: pytest.MonkeyPatch
) -> None:
    """`required_depth_m` is `draft + under_keel_margin_m`, combined on this side
    (chartcore takes one number), and `lateral_margin_m` is passed as this algorithm's
    hard buffer. Mistakes in either are invisible in a route's shape, so they are
    asserted by value."""
    import mivnav.features.routing.hazards as hazards_module

    seen: list[tuple] = []
    real = hazards_module.chartcore.mivnav_route

    def recording_artifact_route(*args, **kwargs):
        # positional: from_lon, from_lat, to_lon, to_lat, cells, required_depth_m
        seen.append((args[5], kwargs["lateral_margin_m"], kwargs["required_air_draft_m"]))
        return real(*args, **kwargs)

    monkeypatch.setattr(hazards_module.chartcore, "mivnav_route", recording_artifact_route)

    isolated_runtime.config.patch(
        {"routing": {"under_keel_margin_m": 0.75, "lateral_margin_m": 2.0, "air_draft_m": 18.0}}
    )
    _plan(fine_client, _CHANNEL_NORTH, _CHANNEL_SOUTH, draft_m=1.25)
    assert seen == [(2.0, 2.0, 18.0)], seen


def test_the_draft_falls_back_to_config_when_the_request_omits_it(
    fine_client: TestClient,
) -> None:
    """The fallback chain is request → SignalK → `RoutingConfig.default_draft_m`. The
    fixture's SignalK service has no data, so this uses the config value (0.5m, set by
    the fixture)."""
    body = _plan(fine_client, _CHANNEL_NORTH, _CHANNEL_SOUTH)
    assert not any(body["approximate_legs"]), body


# -- the debug channel -----------------------------------------------------


def test_debug_carries_the_resolution_ladder_and_catzoc_diagnostics(
    fine_client: TestClient,
) -> None:
    """`PlanRequest.debug` carries, in `timings`/`debug_legs`, the numbers that explain
    a surprising route: the resolution the corridor was searched at, the ladder figures
    behind it, and how far CATZOC grew the hazards."""
    body = _plan(fine_client, _CHANNEL_NORTH, _BASIN, draft_m=0.5, debug=True)

    assert body["timings"], body
    assert any(t["step"] == "mivnav_route" for t in body["timings"]), body["timings"]

    assert body["debug_legs"] and len(body["debug_legs"]) == 1, body
    leg = body["debug_legs"][0]
    assert len(leg["bbox"]) == 4
    # Never populated for this algorithm: its constraint geometry stays inside
    # chartcore.
    assert leg["hazard_rings"] == []
    d = leg["mivnav"]
    assert d["compilation_scale"] == 4000  # the fixture's own 1:4 000
    assert d["finest_allowed_cell_m"] == 2.0  # §4.1: max(2, 4000/2000, 0)
    assert d["cell_size_m"] >= d["finest_allowed_cell_m"]
    assert d["catzoc_horizontal_m"] == 0.0  # the fixture sets mode "off"
    assert d["nodes_expanded"] > 0
    assert d["route_cost_mm"] > 0


def test_no_debug_payload_without_the_debug_flag(fine_client: TestClient) -> None:
    body = _plan(fine_client, _CHANNEL_NORTH, _BASIN, draft_m=0.5)
    assert body["timings"] is None
    assert body["debug_legs"] is None


# -- the config surface itself ---------------------------------------------


def test_the_three_artifact_fields_round_trip_through_the_config_api(
    isolated_runtime,
) -> None:
    """`GET`/`PATCH /config` carry the fields, with the defaults (150m, `"off"`,
    `False`) and a persisted change."""
    from mivnav.api.deps import get_runtime

    saved = dict(app.dependency_overrides)
    app.dependency_overrides[get_runtime] = lambda: isolated_runtime
    try:
        with TestClient(app) as client:
            defaults = client.get("/config").json()["config"]["routing"]
            assert defaults["artifact_endpoint_grace_radius_m"] == 150.0
            assert defaults["artifact_catzoc_allowance_mode"] == "off"
            assert defaults["artifact_allow_restricted_entry"] is False

            patched = client.patch(
                "/config",
                json={
                    "routing": {
                        "artifact_endpoint_grace_radius_m": 400.0,
                        "artifact_catzoc_allowance_mode": "half",
                        "artifact_allow_restricted_entry": True,
                    }
                },
            )
            assert patched.status_code == 200, patched.text
            block = patched.json()["config"]["routing"]
            routing = isolated_runtime.config.get().routing
            assert routing.artifact_endpoint_grace_radius_m == 400.0
            assert routing.artifact_catzoc_allowance_mode == "half"
            assert routing.artifact_allow_restricted_entry is True
            # A sibling field must be untouched by the merge.
            assert routing.under_keel_margin_m == 1.0

            assert client.get("/config").json()["config"]["routing"] == block
    finally:
        isolated_runtime.config.patch(
            {
                "routing": {
                    "artifact_endpoint_grace_radius_m": 150.0,
                    "artifact_catzoc_allowance_mode": "off",
                    "artifact_allow_restricted_entry": False,
                }
            }
        )
        app.dependency_overrides.clear()
        app.dependency_overrides.update(saved)


def test_the_config_api_rejects_a_bad_artifact_value(isolated_runtime) -> None:
    """A typo in the CATZOC mode must be a 422: chartcore's parser falls back to the
    strictest mode for an unknown string, but the config layer should not let one
    through. The same goes for a grace radius out of range and an unknown IALA
    region."""
    from mivnav.api.deps import get_runtime

    saved = dict(app.dependency_overrides)
    app.dependency_overrides[get_runtime] = lambda: isolated_runtime
    try:
        with TestClient(app) as client:
            for patch in (
                {"routing": {"artifact_catzoc_allowance_mode": "flul"}},
                {"routing": {"artifact_endpoint_grace_radius_m": -1}},
                {"routing": {"artifact_endpoint_grace_radius_m": 5000}},
                {"routing": {"iala_region": "C"}},
            ):
                assert client.patch("/config", json=patch).status_code == 422, patch
    finally:
        app.dependency_overrides.clear()
        app.dependency_overrides.update(saved)
