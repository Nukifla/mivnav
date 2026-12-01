# SPDX-License-Identifier: GPL-2.0-only
"""``/routing/plan``'s request contract and ``/routing/verify`` against the
real ``backend/data/fnc/DE6OSTIM.S57`` fixture (a CC0 freenauticalchart.net
cell, renamed ``.senc`` the way ``mivnav.features.ocharts.fnc`` does), plus
the hazard-index caches ``/verify`` builds on and the routing log. The
planner itself is covered in ``test_routing_mivnav.py`` and
``test_routing_artifact.py``.
"""

from __future__ import annotations

import logging.handlers
import shutil
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from mivnav.api.app import app
from mivnav.api.charts import get_ocharts
from mivnav.api.deps import get_signalk
from mivnav.features.ocharts.service import OchartsService
from mivnav.signalk import SignalKService
from tests.conftest import REPO

client = TestClient(app)

_OAKLAND = {"lat": 37.79, "lon": -122.35}
_ALCATRAZ = {"lat": 37.83, "lon": -122.42}

_FNC_FIXTURE = REPO / "backend" / "data" / "fnc" / "DE6OSTIM.S57"


def test_plan_reports_great_circle_distance() -> None:
    resp = client.post("/routing/plan", json={"from": _OAKLAND, "to": _ALCATRAZ})
    body = resp.json()
    # ~4.5 nm between these two points; a loose bound so this isn't pinned
    # to a specific distance implementation's last decimal.
    assert 4.0 < body["distance_nm"] < 5.0


def test_plan_warns_that_no_rules_stage_exists_yet() -> None:
    resp = client.post("/routing/plan", json={"from": _OAKLAND, "to": _ALCATRAZ})
    warnings = resp.json()["warnings"]
    assert any("traffic-lane" in w for w in warnings), warnings


def test_plan_rejects_unknown_fields() -> None:
    resp = client.post(
        "/routing/plan", json={"from": _OAKLAND, "to": _ALCATRAZ, "profile": {}}
    )
    assert resp.status_code == 422


def test_plan_rejects_out_of_range_coordinates() -> None:
    resp = client.post(
        "/routing/plan", json={"from": {"lat": 91, "lon": 0}, "to": _ALCATRAZ}
    )
    assert resp.status_code == 422


# -- real hazard-avoiding routing, against the real DE6OSTIM fixture --------


@pytest.fixture
def ocharts_with_de6ostim(tmp_path: Path) -> OchartsService:
    """A real ``OchartsService`` serving one real, unencrypted cell — same
    shape as ``test_ocharts_s52.py``'s ``service_for``/``make_set``, but
    with the real FNC fixture instead of a synthesized one (see the module
    docstring for why)."""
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
def hazard_client(ocharts_with_de6ostim: OchartsService):
    """``TestClient`` wired to the real fixture set above and a live-but-
    fixless ``SignalKService`` — same override-the-two-dependencies-
    directly shape as ``test_autopilot.py``'s ``engage_client``, for the
    same reason: the behaviour under test lives at exactly this seam, not
    somewhere a full config-derived ``Runtime`` would also exercise."""
    signalk = SignalKService(None)
    app.dependency_overrides[get_ocharts] = lambda: ocharts_with_de6ostim
    app.dependency_overrides[get_signalk] = lambda: signalk
    yield TestClient(app)
    app.dependency_overrides.pop(get_ocharts, None)
    app.dependency_overrides.pop(get_signalk, None)
    signalk.close()


# DE6OSTIM's land polygon (0m safety depth, 0m margin) sits at roughly
# (11.372, 53.989)-(11.377, 53.993) — measured directly against the real
# fixture (`chartcore.Cell.hazard_index(3.0, 0.0).extent()`), not guessed.
# A line straight across it at the vertical midpoint must cross land
# regardless of draft; a point well inside it is unsafe at any plausible
# draft; a line well outside the whole cell's extent must not be affected
# at all.
_LAND_BBOX = (11.3718, 53.9895, 11.3770, 53.9932)  # (w, s, e, n)
_ACROSS_THE_LAND = (
    {"lat": 53.9913, "lon": 11.3712},
    {"lat": 53.9913, "lon": 11.3790},
)
# Same shore, wider either side of `_LAND_BBOX` than `_ACROSS_THE_LAND` —
# for the handful of tests below whose own premise needs BOTH ends to be
# genuinely safe water, not just outside the land polygon itself.
# `_ACROSS_THE_LAND[0]` (11.3712) is, measured directly: it sits inside a
# real charted DEPARE band (drval1=0.0, a drying/shallow strip that hugs
# this coastline well past LNDARE's own edge — `chartcore::routing::
# hazards`' own drval1-based DEPARE fix correctly catches it, this isn't a
# fixture bug). `_ACROSS_THE_LAND` itself is left exactly as-is — most
# tests below only care that the line between its two points crosses real
# land, not that either endpoint is itself safe, and changing a constant
# this widely reused is its own risk independent of this one.
_CLEAR_OF_THE_LAND = (
    {"lat": 53.9913, "lon": 11.3680},
    {"lat": 53.9913, "lon": 11.3810},
)
_INSIDE_THE_LAND = {"lat": 53.9910, "lon": 11.3750}
_FAR_FROM_ANY_CHART = (
    {"lat": 37.79, "lon": -122.35},
    {"lat": 37.83, "lon": -122.42},
)


# -- /routing/verify: exact per-leg check of a caller-supplied route --------
#
# ROUTING_TODO.md's standalone route-safety-check item: unlike `/plan`, this
# endpoint never searches or simplifies anything — it reports back exactly
# the legs it was given, flagged or not.


def test_verify_flags_a_leg_that_crosses_real_land(hazard_client: TestClient) -> None:
    a, b = _ACROSS_THE_LAND
    resp = hazard_client.post("/routing/verify", json={"waypoints": [a, b]})
    assert resp.status_code == 200
    body = resp.json()
    assert body["flagged_legs"] == [True]
    assert body["safe"] is False
    assert len(body["reasons"]) == 1
    assert "charted danger" in body["reasons"][0]


def test_verify_reason_text_does_not_claim_anything_was_routed(hazard_client: TestClient) -> None:
    # The whole point of this endpoint having its own reason text (not
    # `/plan`'s `_unreachable_reason`/`_midroute_reason`): nothing here was
    # ever auto-routed, so neither "routed as close as possible" nor "at
    # this route's grid resolution" may appear.
    a, b = _ACROSS_THE_LAND
    resp = hazard_client.post("/routing/verify", json={"waypoints": [a, b]})
    reason = resp.json()["reasons"][0]
    assert "routed" not in reason
    assert "grid resolution" not in reason


def test_verify_passes_a_clear_line(hazard_client: TestClient) -> None:
    resp = hazard_client.post("/routing/verify", json={"waypoints": list(_FAR_FROM_ANY_CHART)})
    assert resp.status_code == 200
    body = resp.json()
    assert body["flagged_legs"] == [False]
    assert body["safe"] is True
    assert body["reasons"] == []


def test_verify_reports_every_leg_in_the_same_order_as_the_request(hazard_client: TestClient) -> None:
    a, b = _CLEAR_OF_THE_LAND
    clear = _FAR_FROM_ANY_CHART[0]
    # clear -> across-land-leg -> clear: three waypoints the caller chose,
    # in this exact order — the response must not reorder, drop, or add to
    # them (contrast `/plan`, which can legitimately do all three).
    resp = hazard_client.post("/routing/verify", json={"waypoints": [clear, a, b]})
    assert resp.status_code == 200
    body = resp.json()
    assert body["flagged_legs"] == [False, True]
    assert body["safe"] is False


def test_verify_flags_a_waypoint_itself_inside_charted_danger(hazard_client: TestClient) -> None:
    outside = _FAR_FROM_ANY_CHART[0]
    resp = hazard_client.post("/routing/verify", json={"waypoints": [outside, _INSIDE_THE_LAND]})
    assert resp.status_code == 200
    body = resp.json()
    assert body["flagged_legs"] == [True]
    assert "is itself inside charted danger" in body["reasons"][0]


def test_verify_wires_check_manually_legs(hazard_client: TestClient) -> None:
    # DE6OSTIM charts neither UNSARE nor a BRIDGE (measured: `Cell.
    # unsurveyed_union()`/`openable_bridge_union()` are both `None` for
    # this fixture) — a wiring regression guard, not a proof of the
    # underlying detection logic (that's `chartcore::routing::hazards`'
    # own `an_openable_bridge_the_boat_cannot_clear_closed_is_not_a_hard_
    # block`/`unsurveyed_area_is_never_a_hard_block` and friends): the
    # field must still be PRESENT, real-shaped, and all-`False` here,
    # never dropped or mis-lengthed for a chart with nothing to flag.
    a, b = _CLEAR_OF_THE_LAND
    resp = hazard_client.post("/routing/verify", json={"waypoints": [a, b]})
    assert resp.status_code == 200
    body = resp.json()
    assert body["check_manually_legs"] == [False]


def test_verify_rejects_a_single_waypoint(hazard_client: TestClient) -> None:
    resp = hazard_client.post("/routing/verify", json={"waypoints": [_ACROSS_THE_LAND[0]]})
    assert resp.status_code == 422


def test_verify_rejects_unknown_fields(hazard_client: TestClient) -> None:
    resp = hazard_client.post(
        "/routing/verify", json={"waypoints": list(_ACROSS_THE_LAND), "bogus": True}
    )
    assert resp.status_code == 422


# -- the HazardIndex cache (OchartsService.hazard_index) --------------------
#
# ROUTING_TODO.md's "HazardIndex cache" item: before this existed,
# `/routing/plan` rebuilt every candidate cell's unsafe-water union on
# EVERY request, even with the decoded cell itself warm — measured as the
# largest remaining per-request cost (~0.44s/request). These prove the
# cache actually behaves like one: a repeat build for the same key is a hit,
# not a rebuild, and a genuinely different key (depth or margin) gets its
# own entry rather than being conflated with — or evicting — another.


def test_hazard_index_is_cached_across_calls(ocharts_with_de6ostim: OchartsService) -> None:
    cs = ocharts_with_de6ostim.get("oeuSENC-DE6OSTIM")
    assert cs is not None
    cell = cs.cells[0]

    first = ocharts_with_de6ostim.hazard_index(cs, cell, 3.0, 30.0)
    loads_after_first = ocharts_with_de6ostim.hazards.stats()["loads"]
    second = ocharts_with_de6ostim.hazard_index(cs, cell, 3.0, 30.0)
    stats = ocharts_with_de6ostim.hazards.stats()

    assert first is second  # the cached object itself, not an equal rebuild
    assert stats["loads"] == loads_after_first  # no second build happened
    assert stats["hits"] >= 1


def test_land_hazard_index_is_a_real_land_only_union_on_the_real_fixture(
    ocharts_with_de6ostim: OchartsService,
) -> None:
    cs = ocharts_with_de6ostim.get("oeuSENC-DE6OSTIM")
    assert cs is not None
    cell = cs.cells[0]

    land_only = ocharts_with_de6ostim.land_hazard_index(cs, cell, 30.0)
    # depth-gated at an absurdly permissive "even bottomless water counts
    # as safe" depth: if this fixture's LNDARE alone still shows up, the
    # class really is unconditional end to end (chartcore's own unit
    # tests already prove the Rust half; this proves the Python wiring
    # reaches the real fixture the same way).
    full = ocharts_with_de6ostim.hazard_index(cs, cell, -100.0, 30.0)
    assert land_only is not None
    assert full is not None
    assert land_only.ring_count == full.ring_count  # this fixture charts only LNDARE — see the module docstring


def test_land_hazard_index_is_cached_across_calls(ocharts_with_de6ostim: OchartsService) -> None:
    cs = ocharts_with_de6ostim.get("oeuSENC-DE6OSTIM")
    assert cs is not None
    cell = cs.cells[0]

    first = ocharts_with_de6ostim.land_hazard_index(cs, cell, 30.0)
    loads_after_first = ocharts_with_de6ostim.hazards.stats()["loads"]
    second = ocharts_with_de6ostim.land_hazard_index(cs, cell, 30.0)
    stats = ocharts_with_de6ostim.hazards.stats()

    assert first is second  # the cached object itself, not an equal rebuild
    assert stats["loads"] == loads_after_first  # no second build happened
    assert stats["hits"] >= 1


def test_land_hazard_key_never_collides_with_an_ordinary_hazard_key(
    ocharts_with_de6ostim: OchartsService,
) -> None:
    # The "land_hazard" tag vs. cell_key's own "cell" tag — see
    # land_hazard_key's own docstring for why this can never collide, even
    # by coincidence of the trailing float(s).
    cs = ocharts_with_de6ostim.get("oeuSENC-DE6OSTIM")
    assert cs is not None
    cell = cs.cells[0]

    land_key = ocharts_with_de6ostim.land_hazard_key(cs, cell, 30.0)
    hazard_key = ocharts_with_de6ostim.hazard_key(cs, cell, 3.0, 30.0)
    assert land_key != hazard_key
    assert land_key[0] != hazard_key[0]


def test_hazard_index_cache_keyed_on_depth_and_margin(ocharts_with_de6ostim: OchartsService) -> None:
    cs = ocharts_with_de6ostim.get("oeuSENC-DE6OSTIM")
    assert cs is not None
    cell = cs.cells[0]

    ocharts_with_de6ostim.hazard_index(cs, cell, 3.0, 30.0)
    ocharts_with_de6ostim.hazard_index(cs, cell, 5.0, 30.0)  # different safety depth
    ocharts_with_de6ostim.hazard_index(cs, cell, 3.0, 60.0)  # different margin

    # Three genuinely distinct unions built, not two of them silently
    # served from a key collision with the first.
    assert ocharts_with_de6ostim.hazards.stats()["loads"] == 3


def test_hazard_index_cache_keyed_on_air_draft_too(ocharts_with_de6ostim: OchartsService) -> None:
    cs = ocharts_with_de6ostim.get("oeuSENC-DE6OSTIM")
    assert cs is not None
    cell = cs.cells[0]

    ocharts_with_de6ostim.hazard_index(cs, cell, 3.0, 30.0)  # air_draft_m defaults to 0.0
    ocharts_with_de6ostim.hazard_index(cs, cell, 3.0, 30.0, 0.0)  # same key, explicit default
    ocharts_with_de6ostim.hazard_index(cs, cell, 3.0, 30.0, 18.0)  # genuinely different key

    # Two distinct unions built (the explicit 0.0 call is a cache HIT on
    # the first, default-omitted call — same key), not three.
    assert ocharts_with_de6ostim.hazards.stats()["loads"] == 2


# -- the "graph" algorithm (chartcore::routing::raster::graph) — a second,
# structurally different search, over the SAME real chart data ------------


def test_plan_omits_timings_by_default(hazard_client: TestClient) -> None:
    a, b = _ACROSS_THE_LAND
    resp = hazard_client.post("/routing/plan", json={"from": a, "to": b})
    assert resp.json()["timings"] is None


# -- persisted routing log (mivnav_plugin_autorouting.hazards) ---------------
#
# `hazards.py`'s logger is configured once, at MODULE IMPORT time (see its
# own docstring on why: the same "attach a handler directly, since nothing
# in this app calls `logging.basicConfig`" reasoning as the live stream
# handler it shipped with first) — by the time any test function runs,
# that has already happened, using whatever `XDG_CACHE_HOME` was in the
# environment at import time. So these tests don't monkeypatch the env and
# expect a fresh handler to appear; they discover whatever file the
# ALREADY-configured `RotatingFileHandler` is actually pointed at and
# check content lands there — the same thing a real `tail -f` against it
# would see, and correct regardless of what environment ran the import.


def test_routing_log_has_a_persisted_rotating_file_handler() -> None:
    from mivnav_plugin_autorouting import hazards

    file_handlers = [h for h in hazards.log.handlers if isinstance(h, logging.handlers.RotatingFileHandler)]
    assert len(file_handlers) == 1, hazards.log.handlers
    assert Path(file_handlers[0].baseFilename).name == "routing.log"


def test_a_plan_request_appears_in_the_persisted_log(hazard_client: TestClient) -> None:
    from mivnav_plugin_autorouting import hazards

    file_handlers = [h for h in hazards.log.handlers if isinstance(h, logging.handlers.RotatingFileHandler)]
    log_path = Path(file_handlers[0].baseFilename)
    before = log_path.read_text() if log_path.exists() else ""

    a, b = _ACROSS_THE_LAND
    resp = hazard_client.post("/routing/plan", json={"from": a, "to": b})
    assert resp.status_code == 200
    for handler in hazards.log.handlers:
        handler.flush()

    after = log_path.read_text()
    new_lines = after[len(before) :]
    assert "candidate_cells" in new_lines, new_lines
    assert "mivnav_route" in new_lines, new_lines


def test_default_log_dir_honors_xdg_cache_home(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    # `default_log_dir` itself is a pure function, callable directly with
    # no import-order concern — unlike the module-level handler wiring
    # above, this one IS meaningfully testable with a redirected env.
    monkeypatch.setenv("XDG_CACHE_HOME", str(tmp_path))
    from mivnav.config.model import default_log_dir

    assert default_log_dir() == tmp_path / "mivnav" / "logs"


