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
from mivnav_plugin_autorouting.artifact_seal import KEYRING
from mivnav_plugin_autorouting.geo import Point

from mivnav.config.model import default_log_dir

log = logging.getLogger(__name__)
# INFO, WITH OUR OWN HANDLERS — not the app's usual default. Two separate
# gaps, both confirmed directly (not assumed), either one alone would have
# silently swallowed every line `Timings.record` below emits:
#   1. This process's root logger stays at WARNING (nothing anywhere in
#      this codebase calls `logging.basicConfig`, and uvicorn's own
#      `configure_logging()` deliberately leaves the root logger alone —
#      its config only names `uvicorn`/`uvicorn.access`/`uvicorn.error`).
#   2. Even after raising THIS logger's own level to INFO, Python's
#      logging still drops every record: a logger with no handler
#      anywhere in its propagation chain falls back to
#      `logging.lastResort`, which is HARDCODED to WARNING regardless of
#      the logger's own level — so the level bump alone still produced
#      total silence.
# A handler on this logger directly is what actually fixes it — scoped to
# this one logger, not a global change. See `Timings` below for what it's
# for: watching a real `/routing/plan` request step by step was how the
# 97-second regression (`ROUTING_TODO.md`) got found and fixed at all, and
# it stays worth watching live, not just after the fact with a profiler.
#
# TWO handlers, not one: the `StreamHandler` is what `just dev`'s own
# console shows live; it alone was what this module shipped with first,
# and it turned out not to be enough — diagnosing the corridor-scaling
# regression needed
# reproducing the slow request live against a running server, because
# nothing kept a history of what an EARLIER request had done. The
# `RotatingFileHandler` on `default_log_dir() / "routing.log"` is that
# history: `tail -f` it while creating a route in the app, no live
# `just dev` session required. Timestamped (the stream one stays terse for
# live reading, since its own terminal already carries a timestamp
# implicitly via when it printed).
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
        # Everything in this module degrades rather than fails (see the
        # module docstring) — a log directory permission problem must
        # never be what breaks route planning.
        log.warning("routing: could not open persisted log file, stream-only", exc_info=True)


@dataclass
class Step:
    """One timed step of a `/routing/plan` request — see `Timings`."""

    label: str
    ms: float
    detail: str = ""


class Timings:
    """A live, per-request timing breakdown for `/routing/plan` — built
    because a real request against real data once took 97 seconds and the
    only way anyone could see WHERE the time went was to profile it by
    hand, offline, after the fact (`ROUTING_TODO.md`). One of these is
    built for EVERY request, not just a debug-flagged one: `record` always
    logs immediately (at INFO — see this module's own logger setup) so
    `just dev`'s console shows each step as it completes while a request
    is in flight, which is the actual "watch it work" ask this exists
    for. `as_wire()` — the same steps, structured — is what a
    debug-flagged request additionally returns on the wire, for a `curl`
    or the routeTest pill to read without needing the server's own
    console open.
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
    """(w, s, e, n) degrees a candidate-cell selection needs to cover for
    `a`→`b` — `chartcore.routing_corridor_bbox`, the fine search's own
    widest corridor, so the cells selected here are exactly the ones it can
    reach."""
    return chartcore.routing_corridor_bbox(a.lon, a.lat, b.lon, b.lat)


def _extents_intersect(
    a: tuple[float, float, float, float], b: tuple[float, float, float, float]
) -> bool:
    """Do two (w, s, e, n) degree boxes overlap? Mirrors
    `mivnav.features.ocharts.service._intersects` exactly — duplicated,
    not imported, for the same reason as the module docstring."""
    return not (a[2] < b[0] or b[2] < a[0] or a[3] < b[1] or b[3] < a[1])


def _candidate_cells(ocharts, bbox: tuple[float, float, float, float]) -> list[tuple]:
    """Every `(set, cell)` of every installed o-charts set whose header
    extent overlaps `bbox` — cheap (header data only, no decode). A
    superset is the safe direction: one extra cell is one extra hazard
    check, never a missed hazard, so this errs toward including."""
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
    """The `chartcore.HazardIndex` of every candidate cell overlapping
    `bbox` (`(w, s, e, n)` degrees) that has any hazard at
    `safety_depth_m`/`margin_m`/`air_draft_m` (`0.0`, the default, means no
    `BRIDGE`/`CBLOHD` vertical-clearance checking at all — see
    `chartcore::routing::hazards::build_hazard_index`'s own "Air draft"
    docs) — decoding (and thereby caching, via
    `ocharts.load_cell`'s own LRU) only cells whose header extent could
    plausibly matter, and reusing the union itself (`ocharts.hazard_
    index`'s own LRU, keyed on cell + depth + margin) when an earlier
    request already built it — see that method's docstring for why this
    stopped being the largest per-request cost it used to be.

    **The land floor**: every SUFFICIENTLY DETAILED candidate (scale below
    `_OVERVIEW_SCALE_MIN` — see that constant's own docs for why the
    line sits there, and the real regression at a genuine overview scale
    that put it there) ALSO contributes its own `ocharts.land_hazard_index`
    (`LNDARE`/`SLCONS` alone — `UNSARE` is no longer unconditional at all,
    see `chartcore::routing::hazards`' own module-doc note) — unioned in
    unconditionally, never authority-clipped, regardless of what the
    clipped `hazard_index` half below does. See that module's own
    "Authority-clipping exemption for land" docs for why: land found by a chart detailed
    enough to trust on its own must never be silently erased just because
    a finer chart's coverage happens to overlap ground that finer chart
    never itself re-digitized as land — found live, a real thin strip of
    coastline vanishing exactly along a chart-authority seam before this
    floor existed. A genuine OVERVIEW chart's own land does NOT get this
    treatment — it still goes through ordinary authority clipping only,
    same as before this floor existed at all, because an overview chart's
    own simplified coastline is not a claim worth trusting unconditionally
    (that scale gate's own docs have the second real regression this
    closes).

    **Chart authority** (the OTHER half — `hazard_index`, depth/wreck/
    entry-restricted/air-draft hazards): candidates are processed FINEST
    (smallest compilation scale, most detail) first, and a coarser
    candidate's own hazard is CLIPPED (`HazardIndex.clipped_to_authority`)
    against every already-processed — therefore at-least-as-fine —
    candidate's own charted coverage before it joins the returned list.
    Asked for directly, from a real reported case, not a hypothetical: a
    bbox-only candidate selection unions every chart overlapping the
    corridor regardless of scale, so a very-coarse OVERVIEW cell's
    simplified coastline could (and, on a real installed set, did)
    silently override
    an accurate harbour-scale chart's "this is open water" for the exact
    same ground — the router would refuse a real, charted marina entrance
    because a 1:1,500,000 overview chart's crude land shape swallowed it,
    with no way to tell from the outside that a MORE detailed chart
    disagreed. This is the same "a finer chart is authoritative over the
    ground it actually covers" rule tile SERVING already applies
    (`chartcore::mvt::select`) — the hazard union never had an equivalent
    until now. `cell.coverage` is already `None` for a cell that declares
    no real coverage rings at all (a bare extent-box claim is not
    evidence of authority — same instinct `mvt::select`'s own
    `is_extent_box` guard applies), so such a cell never contributes to
    the "finer" set, erring toward keeping a hazard rather than
    (possibly wrongly) clipping one away.

    `timings`, when given, gets one entry for candidate selection and one
    PER CELL — deliberately per-cell, not one lump sum: the 97-second
    regression this exists to make visible again was exactly "most cells
    are fast, one or two are not", a fact a single total would have hidden
    just as effectively as having no timing at all. See `Timings`."""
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
            # A broken/corrupt cell must not fail a route check — same
            # instinct as mivnav.features.ocharts.service's own
            # `_drop_broken_cells`, applied here instead of to tile serving.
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

        # The unconditional land floor (LNDARE/UNSARE/SLCONS) — unioned in
        # for every SUFFICIENTLY DETAILED candidate, deliberately NEVER
        # clipped by `finer_coverages` (see `chartcore::routing::hazards`'
        # own "Authority-clipping exemption for land" docs): real land
        # found by such a chart must never be silently erased just because
        # a different, finer-scale chart's coverage overlaps ground that
        # finer chart itself never re-digitized as land. Found live
        # against a real commercial chart set — a thin strip of real
        # coastline vanished from the union exactly along the seam where
        # one chart's coverage authority met another's, with nothing
        # underneath to catch it; this is that floor.
        #
        # `cell.scale >= _OVERVIEW_SCALE_MIN` is EXCLUDED from this
        # floor — a genuine OVERVIEW chart (that constant's own docs have
        # the full reasoning). The first version of this floor had no such
        # gate and regressed the ORIGINAL clip_to_authority bug it was
        # meant to fix, just for land specifically: found live at a real
        # marina — a 1:1,500,000 Denmark-wide overview chart generalizes
        # away a harbour's own small notch of water by design (that is
        # what an overview chart is FOR), so its own simplified coastline
        # shows solid land there. Unconditionally trusting that land made
        # the notch permanently unreachable, since an overview chart
        # covering "everywhere" is always a candidate. Ordinary
        # `clip_to_authority` (the block above) is exactly right for a
        # chart this coarse — let a genuinely finer, locally-accurate
        # chart's coverage override it, same as before this floor existed
        # at all. The floor is for a chart detailed enough that ITS OWN
        # land claim should already be trustworthy on its own — an
        # overview chart's was never that; only a coastal/approach/
        # harbour-scale chart's is.
        #
        # A separate try/except from the block above: a broken land-only
        # build must not also discard an otherwise-good `idx` from the
        # SAME cell.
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
    """Every candidate cell along `a`→`b`, DECODED (`chartcore.Cell`), for the
    fine search, which re-derives chart truth itself from whole cells.

    Same corridor (`_bbox_around`) and cheap header-only selection
    (`_candidate_cells`) as everything else here, decoded through the
    `ocharts.load_cell` LRU. Chart authority between overlapping cells is
    chartcore's job (`build_query_constraints`), not this function's.

    Sorted finest scale first, then by name — a deterministic order for a
    deterministic search. A cell that will not decode is logged and skipped:
    a broken cell must not fail a whole route."""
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
    # Boxes round ever longer stretches, the whole route last: most charts are
    # near none of it, and every box against every chart took 50 ms on the Pi.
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
        # The same cell shipped in two chart sets (OC-47-0003A1, a 9 MB
        # overview in both Norwegian sets) is read once: the second copy
        # adds nothing but costs ~0.6 s of clipping on the Pi, every call.
        # Only a name met twice is worth reading the file for.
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
    """`(set_id, sequence, candidate cell count)` for every installed
    o-charts set contributing at least one candidate cell to `a`→`b`,
    most cells first — the SAME corridor and the SAME cheap header-only
    selection `cells_for_line` itself uses (`_bbox_around` +
    `_candidate_cells`), so this answers "which chart sets does this
    request actually read" without decoding anything.

    Exists for one caller, `_plan_via_mivnav`: a `.mivnav` artifact is
    built PER CHART SET (`chartcore::mivnav::ChartSetIdentity`), so a
    request whose corridor spans two installed sets has no single
    artifact that covers it — the topology layer would be answering over
    a region missing half the charts the fine search can see. That case
    falls back to a per-request rebuild WITH the reason named, rather
    than quietly using a partial artifact; see `_plan_via_mivnav`.

    `sequence` is the store's own `cs.sequence` (max mtime over the set's
    files) — deliberately the same number that already invalidates the
    tile cache, which is exactly what `ChartSetIdentity` reuses so the
    two caches can never disagree about what "current" means.

    **Counts CANDIDATES, not decoded cells** — a deliberate, one-sided
    approximation, flagged by code review rather than silently kept:
    `cells_for_line` additionally drops a cell that will not decode, so a
    set contributing only undecodable cells still shows up here. The
    error therefore only ever goes toward reporting MORE sets than the
    fine search really read, which disables the artifact for a request
    that could have used one — a lost optimisation, never a topology
    layer answering over the wrong region. Making it exact would mean
    decoding here (the expensive thing this cheap header-only pass exists
    to avoid) or threading set ids back out of `cells_for_line`, which
    the stitcher shares and does not want."""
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
    """The `chartcore.HazardIndex` rings for TWO unrelated "this router
    can't fully resolve it, ask a human" cases, combined into one list —
    NOT `.hazard_index(...)`, neither is a hard hazard any more:

    * `UNSARE` (unsurveyed area, `Cell.unsurveyed_union()`) — found live,
      a real UNSARE patch near Skagen with no genuinely better-surveyed
      water nearby made the router refuse an otherwise fine route
      outright. Now folded into `chartcore::routing::preference::
      build_low_confidence_survey_union`'s own soft-avoid weight instead
      (see `chartcore::routing::hazards`' own module-doc note).
    * A `BRIDGE` this boat cannot clear CLOSED but whose `CATBRG` says it
      can open (`Cell.openable_bridge_union(air_draft_m)`) — a real
      opening can be requested, but this router has no VHF/schedule
      concept to confirm one is actually available, so it is never
      counted as passable water either (see `chartcore::routing::hazards::
      build_openable_bridge_union`'s own docs).

    Both are the SEPARATE, purely informational half of their own class:
    the combined ring set a caller runs an ALREADY-DECIDED route's own
    exact legs against (`chartcore.verify_route` — the same generic
    per-leg geometry check `/verify`'s own hard-hazard flagging already
    uses; a leg crossing EITHER ring set reads as one flag, not two —
    `chartcore.verify_route` itself unions every index it's given before
    checking, so passing both lists' rings together here is what makes
    that a single combined answer rather than two separate calls a caller
    would have to OR together) to answer "does this leg need a human's own
    judgement at all", surfaced as `PlanResponse.check_manually_legs`/
    `VerifyResponse.check_manually_legs` — never a reason to alter or
    refuse the route itself.

    No depth/margin gate (neither `UNSARE` nor a bridge's own opening
    status carries a depth value to gate on) and no chart-authority
    clipping, unlike `hazard_indexes_for_bbox`: this is an informational
    overlay, not a hazard union another chart's finer coverage should be
    allowed to erase. `air_draft_m <= 0.0` (unconfigured) means `openable_bridge_union`
    always returns `None` — mirrors `hazard_indexes_for_bbox`'s own
    air-draft gate, not a separate on/off switch here."""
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
    """The DEBUG-ONLY geometry for one search: its candidate-cell bbox
    (`_bbox_around`) and every ring in `indexes`, as raw `[lon, lat]` pairs
    (not `LatLon` objects — a coastline ring can run to tens of thousands
    of points)."""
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
    `lateral_margin_m` is a HARD buffer here.

    `None` when no path exists in the corridor, or when an endpoint is
    blocked and nothing navigable lies within `endpoint_grace_radius_m` of
    it."""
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
    """The DEBUG-ONLY bundle for one fine-search
    leg — the same shape `leg_debug_info` returns for the other engines,
    but for a search that re-derives chart truth itself so there is no
    `HazardIndex` to read rings off. Wraps `chartcore.artifact_route_debug`
    with the IDENTICAL param mapping `find_artifact_route` uses, so it
    profiles the exact search that leg ran (or failed).

    Returns (all `[lon, lat]` pairs, never this API's `{lat, lon}` shape —
    same size reasoning as `leg_debug_info`):

    * `reason` — `"ok"` / `"no_field"` / `"start_blocked"` /
      `"goal_blocked"` / `"severed"` / `"grid_too_large"`: WHICH of the
      search's failure points fired.
    * `start_snap_m`, `goal_snap_m` — how far each endpoint snapped, or
      `None` when that endpoint had no walkable cell in range.
    * `constraint_rings` — every constraint class the build produced
      (`hard`, `charted_depth`, `coverage`, `depth_avoid`, `depth_soft`,
      `unsurveyed`, `caution`, `cable`, `tss`, `preferred`, `survey`,
      `atba`, `check_manually`), each a list of rings.
    * `field` — the search grid: `cols`, `rows`, `cell_size_m`, `corners`
      (NW, NE, SE, SW `[lon, lat]`), `start_cell`/`goal_cell` `[col,
      row]`, and `codes_b64` — base64 of one byte per cell, row-major from
      the NW corner: `0` open · `1` hard · `2` unknown-blocked · `3`
      unknown-graced · `4` soft-penalised. `None` when no field was even
      built; `codes_b64` empty on a pathologically large grid."""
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
        # The machine key a sealed artifact opens with (None: plaintext,
        # a free set with no key) — the caller already refused an
        # encrypted set's artifact without one (`artifact_seal`).
        artifact_key=KEYRING.cached() if artifact_path is not None else None,
    )
    if timings is not None:
        if route is None:
            detail = "no path"
        else:
            # `topology_source`/`topology_fallback_reason` go in the LIVE
            # timing line, not only the opt-in debug payload: this logger
            # writes every request to the console and to `routing.log`
            # (see this module's own logger setup), so "the artifact was
            # not used, and here is §19's reason" is visible without
            # anyone having thought to ask for debug first. That is the
            # whole point of the fallback being loud — see
            # `_plan_via_mivnav`.
            why = route.topology_fallback_reason
            # A kept refinement splice actually MOVED the route (see
            # `chartcore.MivnavRoute`), so it belongs in the live line
            # next to the source/fallback reason, same "loud by default"
            # rule.
            refined = route.mivnav_refined_portals
            refined_note = (
                f", refined {len(refined)} demoted crossing(s)" if refined else ""
            )
            # §11: a nonzero wrong-side-buoyage count belongs in the live
            # line too, same "loud by default" rule as the fallback reason.
            penalised = route.topology_directional_penalized_portals
            directional_note = (
                f", {len(penalised)} buoyage-penalised crossing(s)" if penalised else ""
            )
            # §14: the provable optimality gap of the returned fine route
            # (route_cost vs the straight-line lower bound at this
            # request's multiplier floor). Loud by default — a large gap
            # is a signal the corridor/topology layer forced a detour it
            # could not cheaply prove necessary.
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
    """The COARSE portal-graph guide for `a`→`b` over a persisted
    `.mivnav`, for `_plan_via_mivnav` to run a leg-by-leg fine search
    along when `find_mivnav_route`'s own fine search returned `None`
    (a detour that leaves the fine search's ±50 km straight-line
    corridor cap — round an island, a peninsula, the whole top of a
    country). A thin wrapper around `chartcore.mivnav_coarse_route`; see
    `chartcore/src/mivnav/coarse.rs` for why the hierarchical shape is
    the only answer-preserving way to use the portal graph's global
    connectivity.

    Two distinct outcomes the caller must NOT stitch, kept distinct:

    * `ValueError` (propagated) — the artifact is missing / unreadable /
      §19-stale; the caller routes a straight line and says "no usable
      .mivnav", exactly as `find_mivnav_route`'s own rebuild-and-say-why
      path does;
    * `None` — the portal graph itself has no connection at this draft;
      genuinely not reachable by navigable water, the caller says so.

    The weight / directional args mean exactly what they do on
    `find_mivnav_route`, and are threaded through for the same reason:
    this route becomes the CORRIDOR the per-leg fine search is confined
    to, so a distance-only choice could push the stitched legs through a
    soft-avoided TSS or the wrong way down a one-way channel."""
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
        # §14: how close to optimal the returned FINE route provably is.
        # `best_known_lower_bound_mm` is the straight-line great-circle
        # distance at this request's effective multiplier floor;
        # `optimality_gap` = (route_cost - lb) / lb, an UPPER bound on the
        # true gap (the denominator is itself only a lower bound), so
        # "0.03" means the route is provably within ~3% of optimal — it
        # may be closer. `topology_lower_bound_mm` is the ALT landmark
        # bound on the TOPOLOGY cost (0 without a built artifact) and is
        # NOT comparable to `route_cost_mm`.
        "best_known_lower_bound_mm": route.best_known_lower_bound_mm,
        "optimality_gap": route.optimality_gap,
        "topology_lower_bound_mm": route.topology_lower_bound_mm,
        "verification_status": route.verification_status,
        "topology_corridor_bbox": route.topology_corridor_bbox,
        "topology_source": route.topology_source,
        "topology_fallback_reason": route.topology_fallback_reason or artifact_note,
        # §8.3/§12.4: which crossings were width-demoted, and which of
        # those the local vector refinement actually re-routed (a kept
        # splice — the route the caller got is the refined one). Both
        # empty unless `mivnav_beam_m > 0`.
        "topology_demoted_portals": route.topology_demoted_portals,
        "mivnav_refined_portals": route.mivnav_refined_portals,
        # §11: route crossings that paid a wrong-side lateral-mark penalty
        # for their direction of travel. Empty unless
        # `mivnav_directional_rules` was set. (Against-flow crossings are
        # forbidden outright, so they never appear on a route.)
        "topology_directional_penalized_portals": (
            route.topology_directional_penalized_portals
        ),
    }


#: Compilation scale from which a chart counts as an OVERVIEW (1:200,000
#: or coarser): its land is NOT part of `hazard_indexes_for_bbox`'s
#: unclipped land floor — an overview generalizes away small water like a
#: marina notch by design, and it covers everywhere (found live: a
#: 1:1,500,000 DK overview made such a notch unreachable).
_OVERVIEW_SCALE_MIN = 200_000


def flagged_run_index_spans(legs: list[bool]) -> list[tuple[int, int]]:
    """Every contiguous run of `True` in `legs` as `[i, j)` WAYPOINT-index
    spans (`legs[i:j]` are the flagged legs; `waypoints[i]`/`waypoints[j]`
    are the run's own two endpoints), in order. The one piece of "walk
    `approximate_legs`, group into runs" logic `flagged_run_spans_nm`
    (below, nm-length per run) and `routes.py`'s own per-run reason-
    building — `_approximate_warnings` (the `/plan` endpoint) and
    `_verify_reasons` (the standalone `/verify` route-safety-check
    endpoint) — all need identically, extracted so the three stop being
    three independently-maintained copies of the same walk. Neither
    endpoint's own reason TEXT lives here — a searched route's runs and a
    user-drawn route's runs mean different things (see `_verify_reasons`'
    own docs for why `/verify` deliberately does not reuse `/plan`'s
    wording) — only the run-finding itself is shared."""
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


