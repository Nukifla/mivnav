# SPDX-License-Identifier: GPL-2.0-only
"""Selecting and decoding live o-charts cells along a route, and thin
wrappers over chartcore's fine search (`chartcore.artifact_route`), the
`.mivnav` engine (`chartcore.mivnav_route`, `chartcore.mivnav_coarse_route`)
and the hazard unions `/verify` checks against.

Untyped on its `ocharts` parameter (`.sets()`, `.load_cell(cs, cell)`,
`.hazard_index(...)`, `.land_hazard_index(...)` are used duck-typed):
`backend/.importlinter` forbids importing `mivnav.features.ocharts` here.
`routes.py` resolves the real `OchartsService` and passes it in.

Everything here degrades rather than fails: a broken cell, a set with no
data for the area, or a chart with no hazards at this depth are ordinary
outcomes, not errors."""

from __future__ import annotations

import base64
import hashlib
import logging
import logging.handlers
import math
import time
from collections import Counter
from dataclasses import dataclass, field
from pathlib import Path

import chartcore
from mivnav.features.routing.artifact_seal import KEYRING
from mivnav.features.routing.geo import Point

from mivnav.config.model import default_log_dir

log = logging.getLogger(__name__)
# INFO with handlers of its own: nothing here configures the root logger, so without
# them these lines would be dropped (`logging.lastResort` is fixed at WARNING). The
# stream shows a request live; the file, `default_log_dir() / "routing.log"`, keeps
# earlier ones.
log.setLevel(logging.INFO)
# Its own handlers below; not also the package one (mivnav.api.app), which
# would print every line twice.
log.propagate = False
if not log.handlers:
    _stream = logging.StreamHandler()
    _stream.setFormatter(logging.Formatter("%(message)s"))
    log.addHandler(_stream)
    try:
        _log_dir = default_log_dir()
        _log_dir.mkdir(parents=True, exist_ok=True)
        _file = logging.handlers.RotatingFileHandler(
            _log_dir / "routing.log", maxBytes=5_000_000, backupCount=3
        )
        _file.setFormatter(logging.Formatter("%(asctime)s %(message)s"))
        log.addHandler(_file)
    except OSError:
        # A log directory problem must not break route planning.
        log.warning("routing: could not open persisted log file, stream-only", exc_info=True)


@dataclass
class Step:
    """One timed step of a `/routing/plan` request — see `Timings`."""

    label: str
    ms: float
    detail: str = ""


class Timings:
    """A live, per-request timing breakdown for `/routing/plan`. Built for every
    request: `record` logs each step as it completes, and `as_wire()` is what a
    request with ``debug`` set also gets back.
    """

    def __init__(self, level: int = logging.INFO) -> None:
        self.steps: list[Step] = []
        self._level = level

    def record(self, label: str, start: float, detail: str = "") -> None:
        ms = (time.monotonic() - start) * 1000
        self.steps.append(Step(label, ms, detail))
        log.log(self._level, "routing: %-28s %6.0fms%s", label, ms, f"  ({detail})" if detail else "")

    def as_wire(self) -> list[dict]:
        return [{"step": s.label, "ms": round(s.ms, 1), "detail": s.detail} for s in self.steps]


def _bbox_around(a: Point, b: Point) -> tuple[float, float, float, float]:
    """(w, s, e, n) degrees a candidate-cell selection needs to cover for `a`→`b`:
    `chartcore.routing_corridor_bbox`, the fine search's own widest corridor.
    """
    return chartcore.routing_corridor_bbox(a.lon, a.lat, b.lon, b.lat)


def _extents_intersect(
    a: tuple[float, float, float, float], b: tuple[float, float, float, float]
) -> bool:
    """Do two (w, s, e, n) degree boxes overlap? A copy of
    `mivnav.features.ocharts.service._intersects`, as features must not import each
    other.
    """
    return not (a[2] < b[0] or b[2] < a[0] or a[3] < b[1] or b[3] < a[1])


def _candidate_cells(ocharts, bbox: tuple[float, float, float, float]) -> list[tuple]:
    """Every `(set, cell)` of every installed o-charts set whose header extent overlaps
    `bbox` — header data only, no decode. One cell too many is safe, one too few is
    not.
    """
    out = []
    for cs in ocharts.sets().values():
        for cell in cs.cells:
            if _extents_intersect(cell.extent, bbox):
                out.append((cs, cell))
    return out


def hazard_indexes_for_bbox(
    ocharts,
    bbox: tuple[float, float, float, float],
    safety_depth_m: float,
    margin_m: float,
    timings: Timings | None = None,
    *,
    air_draft_m: float = 0.0,
) -> list:
    """The `chartcore.HazardIndex` of every candidate cell overlapping `bbox` (`(w,
    s, e, n)` degrees) that has any hazard at
    `safety_depth_m`/`margin_m`/`air_draft_m` (`0.0`: no vertical-clearance
    checking). Both the decoded cells and the unions come from the o-charts
    service's caches.

    Chart authority: candidates are processed finest scale first, and a coarser
    one's hazards are clipped (`HazardIndex.clipped_to_authority`) by the coverage
    of the finer ones, as tile serving does (`chartcore::mvt::select`). Otherwise an
    overview chart's simplified coastline would close a marina entrance that the
    harbour chart shows open. A cell without real coverage rings clips nothing.

    Land floor: a candidate more detailed than `_OVERVIEW_SCALE_MIN` also adds its
    own `ocharts.land_hazard_index` (`LNDARE`/`SLCONS`), never clipped, so that a
    finer chart which overlaps the land without charting it cannot erase the
    coastline.

    `UNSARE` is no hazard in either, see `check_manually_indexes_for_bbox`.
    `timings`, when given, gets one entry for candidate selection and one per cell.
    """
    t0 = time.monotonic()
    candidates = _candidate_cells(ocharts, bbox)
    if timings is not None:
        timings.record("candidate_cells", t0, f"{len(candidates)} cells")

    ranked = sorted(candidates, key=lambda pair: pair[1].scale)

    indexes = []
    finer_coverages: list = []
    for cs, cell in ranked:
        t1 = time.monotonic()
        try:
            idx = ocharts.hazard_index(cs, cell, safety_depth_m, margin_m, air_draft_m)
            if idx is not None and finer_coverages:
                idx = idx.clipped_to_authority(finer_coverages)
        except Exception:
            # A broken cell must not fail a route check.
            log.warning("routing: cell %s unusable for a hazard check", cell.path.name, exc_info=True)
            continue
        if timings is not None:
            timings.record(
                f"hazard_index[{cell.path.name}]",
                t1,
                f"{idx.ring_count} rings" if idx is not None else "no hazard here",
            )
        if idx is not None:
            indexes.append(idx)

        # The land floor (LNDARE/SLCONS), see the docstring. Its own try/except: a
        # broken land-only build must not discard a good `idx` from the same cell.
        if cell.scale < _OVERVIEW_SCALE_MIN:
            try:
                land_idx = ocharts.land_hazard_index(cs, cell, margin_m)
            except Exception:
                log.warning("routing: cell %s unusable for a land-hazard check", cell.path.name, exc_info=True)
                land_idx = None
            if land_idx is not None:
                indexes.append(land_idx)

        if cell.coverage is not None:
            finer_coverages.append(cell.coverage)
    return indexes


def cells_for_line(ocharts, a: Point, b: Point, timings: Timings | None = None) -> list:
    """Every candidate cell along `a`→`b`, decoded (`chartcore.Cell`), for the fine
    search, which re-derives chart truth itself from whole cells.

    Same corridor (`_bbox_around`) and cheap header-only selection
    (`_candidate_cells`) as everything else here, decoded through the
    `ocharts.load_cell` LRU. Chart authority between overlapping cells is
    chartcore's job (`build_query_constraints`), not this function's.

    Sorted finest scale first, then by name — a deterministic order for a
    deterministic search. A cell that will not decode is logged and skipped:
    a broken cell must not fail a whole route.
    """
    t0 = time.monotonic()
    candidates = _candidate_cells(ocharts, _bbox_around(a, b))
    if timings is not None:
        timings.record("artifact_candidate_cells", t0, f"{len(candidates)} cells")
    return _decode_cells(ocharts, candidates, timings)


#: Degrees of latitude a route is cut into, and a cell may lie beside it, to
#: count as charting it (~2 km, ~100 m).
_ALONG_STEP_DEG = 0.02
_ALONG_PAD_DEG = 0.001


def candidates_along(ocharts, waypoints: list[tuple[float, float]]) -> list[tuple]:
    """Every installed `(set, cell)` that charts the water under the route
    `waypoints` (`(lon, lat)`) — unlike `cells_for_line`, not the whole box
    around it. Header data only."""

    def around(boxes):
        return (
            min(b[0] for b in boxes),
            min(b[1] for b in boxes),
            max(b[2] for b in boxes),
            max(b[3] for b in boxes),
        )

    boxes = []
    for (x0, y0), (x1, y1) in zip(waypoints, waypoints[1:]):
        n = max(1, math.ceil(max(abs(x1 - x0) / 2, abs(y1 - y0)) / _ALONG_STEP_DEG))
        for i in range(n):
            xs = sorted(x0 + (x1 - x0) * t / n for t in (i, i + 1))
            ys = sorted(y0 + (y1 - y0) * t / n for t in (i, i + 1))
            boxes.append(
                (
                    xs[0] - 2 * _ALONG_PAD_DEG,
                    ys[0] - _ALONG_PAD_DEG,
                    xs[1] + 2 * _ALONG_PAD_DEG,
                    ys[1] + _ALONG_PAD_DEG,
                )
            )
    if not boxes:
        return []
    # Boxes round ever longer stretches, the whole route last: most charts are near
    # none of it, and testing every box against every chart is slow.
    levels = [boxes]
    while len(levels[-1]) > 1:
        below = levels[-1]
        levels.append([around(below[i : i + 2]) for i in range(0, len(below), 2)])

    def charts(extent) -> bool:
        near = [(len(levels) - 1, 0)]
        while near:
            level, i = near.pop()
            if i < len(levels[level]) and _extents_intersect(extent, levels[level][i]):
                if level == 0:
                    return True
                near += ((level - 1, 2 * i + 1), (level - 1, 2 * i))
        return False

    whole = levels[-1][0]
    return [(cs, c) for cs, c in _candidate_cells(ocharts, whole) if charts(c.extent)]


def _decode_cells(ocharts, candidates: list[tuple], timings: Timings | None, load=None) -> list:
    """`candidates` decoded, finest scale first, a cell that will not decode
    logged and skipped — see `cells_for_line`. `load(set, cell)`: in place of
    `ocharts.load_cell`."""
    load = load or ocharts.load_cell
    names = Counter(cell.path.name for _, cell in candidates)
    cells = []
    seen: set[tuple[str, str]] = set()
    for cs, cell in sorted(candidates, key=lambda pair: (pair[1].scale, pair[1].path.name)):
        # The same cell shipped in two chart sets (a 9 MB overview in both Norwegian
        # sets) is read once: the second copy adds nothing but clipping time. Only a
        # name met twice is worth reading the file for.
        name = cell.path.name
        key = (name, (_file_digest(cell.path) or str(cell.path)) if names[name] > 1 else "")
        if key in seen:
            continue
        seen.add(key)
        t1 = time.monotonic()
        try:
            decoded = load(cs, cell)
        except Exception:
            log.warning("routing: cell %s unusable for an artifact route", cell.path.name, exc_info=True)
            continue
        if timings is not None:
            timings.record(f"load_cell[{cell.path.name}]", t1, f"1:{cell.scale}")
        cells.append(decoded)
    return cells


_DIGESTS: dict[tuple[str, int, int], str] = {}


def _file_digest(path: Path) -> str:
    """sha256 of a cell file, memoised by (path, size, mtime); `""` when
    unreadable (such a cell is never treated as a duplicate)."""
    try:
        st = path.stat()
    except OSError:
        return ""
    key = (str(path), st.st_size, st.st_mtime_ns)
    digest = _DIGESTS.get(key)
    if digest is None:
        try:
            with open(path, "rb") as f:
                digest = hashlib.file_digest(f, "sha256").hexdigest()
        except OSError:
            return ""
        _DIGESTS[key] = digest
    return digest


def candidate_chart_sets_for_line(ocharts, a: Point, b: Point) -> list[tuple[str, int, int]]:
    """`(set_id, sequence, candidate cell count)` for every installed o-charts set
    contributing at least one candidate cell to `a`→`b`, most cells first. The same
    corridor and header-only selection as `cells_for_line`, without decoding.

    A `.mivnav` artifact is built per chart set, so the caller needs to know which
    sets a corridor touches. `sequence` is the store's `cs.sequence`, which the
    artifact's identity records too. Counts candidates, not decoded cells: a set
    with only undecodable cells is still listed.
    """
    bbox = _bbox_around(a, b)
    counts: dict[str, tuple[int, int]] = {}
    for cs, cell in _candidate_cells(ocharts, bbox):
        sequence, n = counts.get(cs.id, (cs.sequence, 0))
        counts[cs.id] = (sequence, n + 1)
    return sorted(
        ((set_id, seq, n) for set_id, (seq, n) in counts.items()),
        key=lambda t: (-t[2], t[0]),
    )


def check_manually_indexes_for_bbox(
    ocharts,
    bbox: tuple[float, float, float, float],
    air_draft_m: float,
    timings: Timings | None = None,
) -> list:
    """The `chartcore.HazardIndex` rings of what this router cannot judge and a
    person should check:

    * `UNSARE` (unsurveyed area, `Cell.unsurveyed_union()`): a soft cost in the
      search (`chartcore::routing::preference::build_low_confidence_survey_union`),
      not a hazard.
    * a `BRIDGE` the boat cannot clear closed but whose `CATBRG` says it can open
      (`Cell.openable_bridge_union(air_draft_m)`): whether it will open is unknown
      here. None when `air_draft_m <= 0.0`.

    A finished route's legs are checked against these (`chartcore.verify_route`) to
    fill `check_manually_legs`; they never alter or refuse a route. No depth or
    margin gate and no chart-authority clipping.
    """
    t0 = time.monotonic()
    candidates = _candidate_cells(ocharts, bbox)
    if timings is not None:
        timings.record("check_manually_candidate_cells", t0, f"{len(candidates)} cells")

    indexes = []
    for cs, cell in candidates:
        t1 = time.monotonic()
        try:
            decoded = ocharts.load_cell(cs, cell)
            unsurveyed = decoded.unsurveyed_union()
            bridge = decoded.openable_bridge_union(air_draft_m)
        except Exception:
            log.warning("routing: cell %s unusable for a check-manually scan", cell.path.name, exc_info=True)
            continue
        if timings is not None:
            timings.record(
                f"check_manually[{cell.path.name}]",
                t1,
                f"unsurveyed {unsurveyed.ring_count if unsurveyed else 0} rings, "
                f"openable bridge {bridge.ring_count if bridge else 0} rings",
            )
        if unsurveyed is not None:
            indexes.append(unsurveyed)
        if bridge is not None:
            indexes.append(bridge)
    return indexes


def point_in_any_hazard(indexes: list, p: Point) -> bool:
    """Is `p` itself unsafe, per any of `indexes`? `/verify` uses it to name
    the waypoint to move rather than only the stretch."""
    return any(idx.contains(p.lon, p.lat) for idx in indexes)


def leg_debug_info(a: Point, b: Point, indexes: list) -> dict:
    """The debug-only geometry for one search: its candidate-cell bbox
    (`_bbox_around`) and every ring in `indexes`, as raw `[lon, lat]` pairs (a
    coastline ring can run to tens of thousands of points).
    """
    w, s, e, n = _bbox_around(a, b)
    rings = [[[lon, lat] for lon, lat in ring] for idx in indexes for ring in idx.rings_lonlat()]
    return {"bbox": [w, s, e, n], "hazard_rings": rings}


def find_artifact_route(
    a: Point,
    b: Point,
    cells: list,
    *,
    required_depth_m: float,
    required_air_draft_m: float = 0.0,
    lateral_margin_m: float = 0.0,
    endpoint_grace_radius_m: float = 150.0,
    catzoc_allowance_mode: str = "full",
    allow_restricted_entry: bool = False,
    tss_avoidance_weight: float = 0.0,
    fairway_preference_weight: float = 0.0,
    cable_avoidance_weight: float = 0.0,
    caution_area_avoidance_weight: float = 0.0,
    low_confidence_survey_avoidance_weight: float = 0.0,
    turn_cost_weight: float = 0.0,
    avoid_depth_below_m: float = 0.0,
    avoid_depth_weight: float = 0.0,
    soft_prefer_depth_below_m: float = 0.0,
    soft_prefer_depth_weight: float = 0.0,
    shallow_avoidance_radius_m: float = 0.0,
    shallow_avoidance_weight: float = 0.0,
    buoyage_avoidance_radius_m: float = 0.0,
    buoyage_avoidance_weight: float = 0.0,
    iala_region: str | None = None,
    timings: Timings | None = None,
) -> "chartcore.ArtifactRoute | None":
    """The draft-aware fine search, `chartcore.artifact_route`, over decoded
    `cells` (`cells_for_line`). Used for every stitched leg and every
    smoothing window; the direct search goes through `find_mivnav_route`.

    `required_depth_m` is `draft + under_keel_margin_m` already combined.
    `lateral_margin_m` is a hard buffer here.

    `None` when no path exists in the corridor, or when an endpoint is
    blocked and nothing navigable lies within `endpoint_grace_radius_m` of
    it.
    """
    t0 = time.monotonic()
    route = chartcore.artifact_route(
        a.lon,
        a.lat,
        b.lon,
        b.lat,
        cells,
        required_depth_m,
        required_air_draft_m=required_air_draft_m,
        lateral_margin_m=lateral_margin_m,
        endpoint_grace_radius_m=endpoint_grace_radius_m,
        catzoc_allowance_mode=catzoc_allowance_mode,
        allow_restricted_entry=allow_restricted_entry,
        tss_avoidance_weight=tss_avoidance_weight,
        fairway_preference_weight=fairway_preference_weight,
        cable_avoidance_weight=cable_avoidance_weight,
        caution_area_avoidance_weight=caution_area_avoidance_weight,
        low_confidence_survey_avoidance_weight=low_confidence_survey_avoidance_weight,
        turn_cost_weight=turn_cost_weight,
        avoid_depth_m=avoid_depth_below_m,
        soft_prefer_depth_m=soft_prefer_depth_below_m,
        avoid_depth_weight=avoid_depth_weight,
        prefer_depth_weight=soft_prefer_depth_weight,
        shallow_avoidance_radius_m=shallow_avoidance_radius_m,
        shallow_avoidance_weight=shallow_avoidance_weight,
        buoyage_avoidance_radius_m=buoyage_avoidance_radius_m,
        buoyage_avoidance_weight=buoyage_avoidance_weight,
        iala_region=iala_region,
    )
    if timings is not None:
        detail = (
            f"{len(route.waypoints)} waypoints, {route.distance_m:.0f}m, "
            f"{route.cell_size_m:.0f}m/cell, {route.nodes_expanded} nodes"
            if route
            else "no path"
        )
        timings.record("artifact_route", t0, f"{len(cells)} cells, {detail}")
    return route


def find_artifact_route_debug(
    a: Point,
    b: Point,
    cells: list,
    *,
    required_depth_m: float,
    required_air_draft_m: float = 0.0,
    lateral_margin_m: float = 0.0,
    endpoint_grace_radius_m: float = 150.0,
    catzoc_allowance_mode: str = "full",
    allow_restricted_entry: bool = False,
    tss_avoidance_weight: float = 0.0,
    fairway_preference_weight: float = 0.0,
    cable_avoidance_weight: float = 0.0,
    caution_area_avoidance_weight: float = 0.0,
    low_confidence_survey_avoidance_weight: float = 0.0,
    turn_cost_weight: float = 0.0,
    avoid_depth_below_m: float = 0.0,
    avoid_depth_weight: float = 0.0,
    soft_prefer_depth_below_m: float = 0.0,
    soft_prefer_depth_weight: float = 0.0,
    shallow_avoidance_radius_m: float = 0.0,
    shallow_avoidance_weight: float = 0.0,
    buoyage_avoidance_radius_m: float = 0.0,
    buoyage_avoidance_weight: float = 0.0,
    iala_region: str | None = None,
    timings: Timings | None = None,
) -> dict:
    """The debug-only bundle for one fine-search leg, from
    `chartcore.artifact_route_debug` with the same parameters as
    `find_artifact_route`, so it profiles the search that leg ran.

    Returns (all `[lon, lat]` pairs):

    * `reason`: `"ok"` / `"no_field"` / `"start_blocked"` / `"goal_blocked"` /
      `"severed"` / `"grid_too_large"`.
    * `start_snap_m`, `goal_snap_m`: how far each endpoint snapped, or `None` when
      it had no walkable cell in range.
    * `constraint_rings`: every constraint class the build produced (`hard`,
      `charted_depth`, `coverage`, `depth_avoid`, `depth_soft`, `unsurveyed`,
      `caution`, `cable`, `tss`, `preferred`, `survey`, `atba`, `check_manually`),
      each a list of rings.
    * `field`: the search grid: `cols`, `rows`, `cell_size_m`, `corners` (NW, NE,
      SE, SW `[lon, lat]`), `start_cell`/`goal_cell` `[col, row]`, and `codes_b64`:
      base64 of one byte per cell, row-major from the NW corner: `0` open · `1` hard
      · `2` unknown-blocked · `3` unknown-graced · `4` soft-penalised. `None` when
      no field was built; `codes_b64` empty on a very large grid.
    """
    t0 = time.monotonic()
    d = chartcore.artifact_route_debug(
        a.lon,
        a.lat,
        b.lon,
        b.lat,
        cells,
        required_depth_m,
        required_air_draft_m=required_air_draft_m,
        lateral_margin_m=lateral_margin_m,
        endpoint_grace_radius_m=endpoint_grace_radius_m,
        catzoc_allowance_mode=catzoc_allowance_mode,
        allow_restricted_entry=allow_restricted_entry,
        tss_avoidance_weight=tss_avoidance_weight,
        fairway_preference_weight=fairway_preference_weight,
        cable_avoidance_weight=cable_avoidance_weight,
        caution_area_avoidance_weight=caution_area_avoidance_weight,
        low_confidence_survey_avoidance_weight=low_confidence_survey_avoidance_weight,
        turn_cost_weight=turn_cost_weight,
        avoid_depth_m=avoid_depth_below_m,
        soft_prefer_depth_m=soft_prefer_depth_below_m,
        avoid_depth_weight=avoid_depth_weight,
        prefer_depth_weight=soft_prefer_depth_weight,
        shallow_avoidance_radius_m=shallow_avoidance_radius_m,
        shallow_avoidance_weight=shallow_avoidance_weight,
        buoyage_avoidance_radius_m=buoyage_avoidance_radius_m,
        buoyage_avoidance_weight=buoyage_avoidance_weight,
        iala_region=iala_region,
    )
    field = d.get("field")
    if field is not None:
        # `bytes` is not JSON — hand the raster over base64. An empty
        # `codes` (grid over the serialisation cap) stays an empty string.
        field = {
            **field,
            "codes_b64": base64.b64encode(field.pop("codes")).decode("ascii"),
        }
    out = {**d, "field": field, "from": [a.lon, a.lat], "to": [b.lon, b.lat]}
    if timings is not None:
        timings.record(
            "artifact_route_debug",
            t0,
            f"{len(cells)} cells, reason={out['reason']}",
        )
    return out


def find_mivnav_route(
    a: Point,
    b: Point,
    cells: list,
    *,
    required_depth_m: float,
    required_air_draft_m: float = 0.0,
    lateral_margin_m: float = 0.0,
    endpoint_grace_radius_m: float = 150.0,
    catzoc_allowance_mode: str = "full",
    allow_restricted_entry: bool = False,
    tss_avoidance_weight: float = 0.0,
    fairway_preference_weight: float = 0.0,
    cable_avoidance_weight: float = 0.0,
    caution_area_avoidance_weight: float = 0.0,
    low_confidence_survey_avoidance_weight: float = 0.0,
    turn_cost_weight: float = 0.0,
    avoid_depth_below_m: float = 0.0,
    avoid_depth_weight: float = 0.0,
    soft_prefer_depth_below_m: float = 0.0,
    soft_prefer_depth_weight: float = 0.0,
    shallow_avoidance_radius_m: float = 0.0,
    shallow_avoidance_weight: float = 0.0,
    buoyage_avoidance_radius_m: float = 0.0,
    buoyage_avoidance_weight: float = 0.0,
    iala_region: str | None = None,
    mivnav_beam_m: float = 0.0,
    mivnav_directional_rules: bool = False,
    artifact_path: Path | None = None,
    chart_set_id: str | None = None,
    chart_set_sequence: int = 0,
    timings: Timings | None = None,
) -> "chartcore.MivnavRoute | None":
    """The direct search: `chartcore.mivnav_route`, which runs the same fine
    search `find_artifact_route` does over `cells`, with the `.mivnav`
    topology alongside it.

    `artifact_path`/`chart_set_id`/`chart_set_sequence` (all three, or none)
    point the topology layer at a persisted `.mivnav` instead of rebuilding
    it from `cells`. A missing, unreadable or stale file falls back to the
    rebuild and names why on `route.topology_fallback_reason`;
    `route.topology_source` says which ran.

    `mivnav_beam_m > 0` re-routes a marginal-width crossing on the topology
    route against the chart geometry, kept only if it re-verifies at the
    draft (`route.mivnav_refined_portals` lists them).
    `mivnav_directional_rules` forbids topology crossings against a charted
    traffic flow and soft-penalises the wrong side of a lateral mark.

    `None` exactly when the fine search finds no path."""
    t0 = time.monotonic()
    route = chartcore.mivnav_route(
        a.lon,
        a.lat,
        b.lon,
        b.lat,
        cells,
        required_depth_m,
        required_air_draft_m=required_air_draft_m,
        lateral_margin_m=lateral_margin_m,
        endpoint_grace_radius_m=endpoint_grace_radius_m,
        catzoc_allowance_mode=catzoc_allowance_mode,
        allow_restricted_entry=allow_restricted_entry,
        tss_avoidance_weight=tss_avoidance_weight,
        fairway_preference_weight=fairway_preference_weight,
        cable_avoidance_weight=cable_avoidance_weight,
        caution_area_avoidance_weight=caution_area_avoidance_weight,
        low_confidence_survey_avoidance_weight=low_confidence_survey_avoidance_weight,
        turn_cost_weight=turn_cost_weight,
        avoid_depth_m=avoid_depth_below_m,
        soft_prefer_depth_m=soft_prefer_depth_below_m,
        avoid_depth_weight=avoid_depth_weight,
        prefer_depth_weight=soft_prefer_depth_weight,
        shallow_avoidance_radius_m=shallow_avoidance_radius_m,
        shallow_avoidance_weight=shallow_avoidance_weight,
        buoyage_avoidance_radius_m=buoyage_avoidance_radius_m,
        buoyage_avoidance_weight=buoyage_avoidance_weight,
        iala_region=iala_region,
        mivnav_beam_m=mivnav_beam_m,
        mivnav_directional_rules=mivnav_directional_rules,
        artifact_path=artifact_path,
        chart_set_id=chart_set_id,
        chart_set_sequence=chart_set_sequence,
        # The machine key a sealed artifact opens with (None: plaintext). The caller
        # already refused an encrypted set's artifact without one (`artifact_seal`).
        artifact_key=KEYRING.cached() if artifact_path is not None else None,
    )
    if timings is not None:
        if route is None:
            detail = "no path"
        else:
            # Always in the log line, so an unused artifact shows without asking for
            # debug.
            why = route.topology_fallback_reason
            # A kept refinement splice moved the route (see
            # `chartcore.MivnavRoute`), so it is logged too.
            refined = route.mivnav_refined_portals
            refined_note = (
                f", refined {len(refined)} demoted crossing(s)" if refined else ""
            )
            # So is a nonzero wrong-side-buoyage count.
            penalised = route.topology_directional_penalized_portals
            directional_note = (
                f", {len(penalised)} buoyage-penalised crossing(s)" if penalised else ""
            )
            # The provable optimality gap of the returned fine route (route_cost vs
            # the straight-line lower bound at this request's multiplier floor).
            gap_note = f", gap {route.optimality_gap:.3f}"
            detail = (
                f"{len(route.waypoints)} waypoints, {route.distance_m:.0f}m, "
                f"topology {'found' if route.topology_route_found else 'not found'} "
                f"({route.topology_components} components, {route.topology_portals} portals, "
                f"from {route.topology_source}{f'; {why}' if why else ''})"
                f"{gap_note}{refined_note}{directional_note}"
            )
        timings.record("mivnav_route", t0, f"{len(cells)} cells, {detail}")
    return route


def find_mivnav_coarse_route(
    a: Point,
    b: Point,
    *,
    artifact_path: Path,
    chart_set_id: str,
    chart_set_sequence: int,
    required_depth_m: float,
    endpoint_grace_radius_m: float = 150.0,
    tss_avoidance_weight: float = 0.0,
    fairway_preference_weight: float = 0.0,
    mivnav_directional_rules: bool = False,
    timings: Timings | None = None,
) -> "chartcore.MivnavCoarseRoute | None":
    """The coarse portal-graph guide for `a`→`b` over a persisted `.mivnav`, for
    `_plan_via_mivnav` to run a leg-by-leg fine search along when the direct one
    found nothing in its ±50 km corridor (a detour round an island or a peninsula).
    A thin wrapper around `chartcore.mivnav_coarse_route`, see
    `chartcore/src/mivnav/coarse.rs`.

    * `ValueError` (propagated): the artifact is missing, unreadable or stale.
    * `None`: the portal graph has no connection at this draft.

    The weight and directional args mean what they do on `find_mivnav_route`: this
    route becomes the corridor of the per-leg searches, so it must weigh ways the
    same.
    """
    t0 = time.monotonic()
    try:
        route = chartcore.mivnav_coarse_route(
            a.lon,
            a.lat,
            b.lon,
            b.lat,
            artifact_path,
            chart_set_id,
            chart_set_sequence,
            required_depth_m,
            endpoint_grace_radius_m=endpoint_grace_radius_m,
            tss_avoidance_weight=tss_avoidance_weight,
            fairway_preference_weight=fairway_preference_weight,
            mivnav_directional_rules=mivnav_directional_rules,
            artifact_key=KEYRING.cached(),
        )
    except ValueError as exc:
        if timings is not None:
            timings.record("mivnav_coarse", t0, f"no usable artifact: {exc}")
        raise
    if timings is not None:
        if route is None:
            timings.record("mivnav_coarse", t0, "no portal path at this draft")
        else:
            timings.record(
                "mivnav_coarse",
                t0,
                f"{route.hops} hops, {len(route.waypoints)} coarse waypoints, "
                f"band {route.band_m:.1f}m, {route.components} components",
            )
    return route


def mivnav_diagnostics(route, artifact_note: str | None = None) -> dict:
    """`chartcore.MivnavRoute`'s diagnostic getters as one plain dict, for
    `PlanResponse.debug_legs`: the fine search's grid/ladder/CATZOC/cost
    figures, plus the topology layer's own read on the same request (band,
    component/portal/shortcut counts, whether it found a path, the corridor
    box), and any beam refinement or directional penalties applied.

    Read `topology_source`/`topology_fallback_reason` first: which of "read
    the persisted `.mivnav`" and "rebuilt from this request's cells" ran,
    and why. `artifact_note` fills the reason in when the backend declined
    to pass an artifact at all (no chart set, or a corridor spanning
    several); it never overwrites chartcore's own."""
    cols, rows = route.grid_dims
    return {
        "grid_cols": cols,
        "grid_rows": rows,
        "cell_size_m": route.cell_size_m,
        "ladder_cell_m": route.ladder_cell_m,
        "finest_allowed_cell_m": route.finest_allowed_cell_m,
        "catzoc_horizontal_m": route.catzoc_horizontal_m,
        "compilation_scale": route.compilation_scale,
        "blocked_cells": route.blocked_cells,
        "unknown_cells": route.unknown_cells,
        "nodes_expanded": route.nodes_expanded,
        "corridor_widen_attempts": route.corridor_widen_attempts,
        "route_cost_mm": route.route_cost_mm,
        "start_snap_m": route.start_snap_m,
        "end_snap_m": route.end_snap_m,
        "topology_band_m": route.topology_band_m,
        "topology_components": route.topology_components,
        "topology_portals": route.topology_portals,
        "topology_shortcuts": route.topology_shortcuts,
        "topology_route_found": route.topology_route_found,
        "topology_hops": route.topology_hops,
        "topology_cost_mm": route.topology_cost_mm,
        # How close to optimal the returned fine route provably is.
        # `best_known_lower_bound_mm` is the straight-line great-circle distance at
        # this request's effective multiplier floor; `optimality_gap` = (route_cost
        # - lb) / lb, an upper bound on the true gap. `topology_lower_bound_mm` is
        # the ALT landmark bound on the topology cost (0 without a built artifact)
        # and is not comparable to `route_cost_mm`.
        "best_known_lower_bound_mm": route.best_known_lower_bound_mm,
        "optimality_gap": route.optimality_gap,
        "topology_lower_bound_mm": route.topology_lower_bound_mm,
        "verification_status": route.verification_status,
        "topology_corridor_bbox": route.topology_corridor_bbox,
        "topology_source": route.topology_source,
        "topology_fallback_reason": route.topology_fallback_reason or artifact_note,
        # Which crossings were width-demoted, and which of those the local
        # refinement re-routed. Both empty unless `mivnav_beam_m > 0`.
        "topology_demoted_portals": route.topology_demoted_portals,
        "mivnav_refined_portals": route.mivnav_refined_portals,
        # Route crossings that paid a wrong-side lateral-mark penalty. Empty unless
        # `mivnav_directional_rules` was set. (Against-flow crossings are forbidden
        # outright.)
        "topology_directional_penalized_portals": (
            route.topology_directional_penalized_portals
        ),
    }


#: Compilation scale from which a chart counts as an overview (1:200,000 or
#: coarser). Its land is not part of `hazard_indexes_for_bbox`'s unclipped land
#: floor: an overview leaves out small water like a marina notch, and it covers
#: everywhere.
_OVERVIEW_SCALE_MIN = 200_000


def flagged_run_index_spans(legs: list[bool]) -> list[tuple[int, int]]:
    """Every contiguous run of `True` in `legs` as `[i, j)` waypoint-index spans
    (`legs[i:j]` are the flagged legs; `waypoints[i]`/`waypoints[j]` the run's two
    endpoints), in order.
    """
    n = len(legs)
    spans: list[tuple[int, int]] = []
    i = 0
    while i < n:
        if not legs[i]:
            i += 1
            continue
        j = i
        while j < n and legs[j]:
            j += 1
        spans.append((i, j))
        i = j
    return spans


@dataclass
class StitchedRoute:
    """A route assembled from several per-leg fine searches along the
    coarse portal-graph corridor (`_stitch_mivnav_coarse_route`,
    routes.py). `waypoints` are `(lon, lat)`; the two flag lists are per
    leg, same shape as a chartcore route's."""

    waypoints: list[tuple[float, float]] = field(default_factory=list)
    distance_m: float = 0.0
    approximate_legs: list[bool] = field(default_factory=list)
    check_manually_legs: list[bool] = field(default_factory=list)
    #: `True` when a stitched leg had to cross a "may be deep enough"
    #: depth area (chartcore `ArtifactRoute.crosses_depth_band`).
    crosses_depth_band: bool = False
    #: Endpoint snap-distance warnings (`_artifact_snap_reason`), when the
    #: first leg's start or the last leg's destination snapped farther
    #: than a grid cell.
    endpoint_warnings: list[str] = field(default_factory=list)


