# SPDX-License-Identifier: GPL-2.0-only
"""``/routing/plan``'s request contract and ``/routing/verify`` against the real
``backend/data/fnc/DE6OSTIM.S57`` fixture (a CC0 freenauticalchart.net cell, renamed
``.senc`` the way ``mivnav.features.ocharts.fnc`` does), plus the hazard-index caches
``/verify`` builds on and the routing log. The planner itself is covered in
``test_routing_mivnav.py`` and ``test_routing_fine_search.py``. """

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
    """A real ``OchartsService`` serving one real, unencrypted cell."""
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
    """``TestClient`` wired to the real fixture set above and a ``SignalKService``
    without a fix, by overriding the two dependencies directly (as in
    ``test_autopilot.py``'s ``engage_client``)."""
    signalk = SignalKService(None)
    app.dependency_overrides[get_ocharts] = lambda: ocharts_with_de6ostim
    app.dependency_overrides[get_signalk] = lambda: signalk
    yield TestClient(app)
    app.dependency_overrides.pop(get_ocharts, None)
    app.dependency_overrides.pop(get_signalk, None)
    signalk.close()


# DE6OSTIM's land polygon (0m safety depth, 0m margin), measured with
# `chartcore.Cell.hazard_index(3.0, 0.0).extent()`. A line across it at the vertical
# midpoint must cross land at any draft.
_LAND_BBOX = (11.3718, 53.9895, 11.3770, 53.9932)  # (w, s, e, n)
_ACROSS_THE_LAND = (
    {"lat": 53.9913, "lon": 11.3712},
    {"lat": 53.9913, "lon": 11.3790},
)
# The same shore, wider either side than `_ACROSS_THE_LAND`, for tests that need both
# ends in safe water. `_ACROSS_THE_LAND[0]` is not: it lies in a charted DEPARE band
# (drval1=0.0, a drying strip along this coast).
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
# Unlike `/plan`, this endpoint never searches or simplifies: it reports back exactly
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
    # Nothing here was auto-routed, so neither of `/plan`'s reasons ("routed as close as
    # possible", "at this route's grid resolution") may appear.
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
    # clear -> across-land-leg -> clear: three waypoints the caller chose; the response
    # must not reorder, drop, or add to them.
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
    # DE6OSTIM charts neither UNSARE nor a BRIDGE, so this checks only the wiring: the
    # field must be present, of the right length and all-`False`. The detection itself
    # is tested in `chartcore::routing::hazards`.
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
# Building a cell's unsafe-water union is expensive, so it is cached: a repeat build for
# the same key is a hit, and a different key (depth or margin) gets its own entry.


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
    # At a safety depth where even bottomless water counts as safe, this fixture's
    # LNDARE must still show up: the class is unconditional.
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
    # The "land_hazard" tag vs. cell_key's "cell" tag: see land_hazard_key for why the
    # two can never collide.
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

    # Three distinct unions built, none served from a key collision.
    assert ocharts_with_de6ostim.hazards.stats()["loads"] == 3


def test_hazard_index_cache_keyed_on_air_draft_too(ocharts_with_de6ostim: OchartsService) -> None:
    cs = ocharts_with_de6ostim.get("oeuSENC-DE6OSTIM")
    assert cs is not None
    cell = cs.cells[0]

    ocharts_with_de6ostim.hazard_index(cs, cell, 3.0, 30.0)  # air_draft_m defaults to 0.0
    ocharts_with_de6ostim.hazard_index(cs, cell, 3.0, 30.0, 0.0)  # same key, explicit default
    ocharts_with_de6ostim.hazard_index(cs, cell, 3.0, 30.0, 18.0)  # different key

    # Two distinct unions built, not three: the explicit 0.0 call hits the first entry.
    assert ocharts_with_de6ostim.hazards.stats()["loads"] == 2


# -- the "graph" algorithm (chartcore::routing::raster::graph), over the same chart data
# --


def test_plan_omits_timings_by_default(hazard_client: TestClient) -> None:
    a, b = _ACROSS_THE_LAND
    resp = hazard_client.post("/routing/plan", json={"from": a, "to": b})
    assert resp.json()["timings"] is None


# -- persisted routing log (mivnav.features.routing.hazards) ---------------
#
# `hazards.py`'s logger is configured once, at import time, with the `XDG_CACHE_HOME` of
# that moment. So these tests find the file the existing `RotatingFileHandler` writes to
# and check that content lands there.


def test_routing_log_has_a_persisted_rotating_file_handler() -> None:
    from mivnav.features.routing import hazards

    file_handlers = [h for h in hazards.log.handlers if isinstance(h, logging.handlers.RotatingFileHandler)]
    assert len(file_handlers) == 1, hazards.log.handlers
    assert Path(file_handlers[0].baseFilename).name == "routing.log"


def test_a_plan_request_appears_in_the_persisted_log(hazard_client: TestClient) -> None:
    from mivnav.features.routing import hazards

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
    # `default_log_dir` is a pure function, so it can be tested with a redirected env.
    monkeypatch.setenv("XDG_CACHE_HOME", str(tmp_path))
    from mivnav.config.model import default_log_dir

    assert default_log_dir() == tmp_path / "mivnav" / "logs"


