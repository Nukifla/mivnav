# SPDX-License-Identifier: GPL-2.0-only
"""Selecting and decoding live o-charts cells along a route, and the hazard
unions `/verify` checks against.

Untyped on its `ocharts` parameter (`.sets()`, `.load_cell(cs, cell)`,
`.hazard_index(...)`, `.land_hazard_index(...)` are used duck-typed):
`backend/.importlinter` forbids importing `mivnav.features.ocharts` here.
`routes.py` resolves the real `OchartsService` and passes it in.

Everything here degrades rather than fails: a broken cell, a set with no
data for the area, or a chart with no hazards at this depth are ordinary
outcomes, not errors."""

from __future__ import annotations

import hashlib
import logging
import logging.handlers
import math
import time
from collections import Counter
from dataclasses import dataclass
from pathlib import Path

import chartcore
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


#: Degrees of latitude a route is cut into, and a cell may lie beside it, to
#: count as charting it (~2 km, ~100 m).
_ALONG_STEP_DEG = 0.02
_ALONG_PAD_DEG = 0.001


def candidates_along(ocharts, waypoints: list[tuple[float, float]]) -> list[tuple]:
    """Every installed `(set, cell)` that charts the water under the route
    `waypoints` (`(lon, lat)`), not the whole box around it. Header data only."""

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
    logged and skipped: a broken cell must not fail a whole route. `load(set, cell)`:
    in place of `ocharts.load_cell`."""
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
            log.warning("routing: cell %s unusable for a route", cell.path.name, exc_info=True)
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


def check_manually_indexes_for_bbox(
    ocharts,
    bbox: tuple[float, float, float, float],
    air_draft_m: float,
    timings: Timings | None = None,
) -> list:
    """The `chartcore.HazardIndex` rings of what this router cannot judge and a
    person should check:

    * `UNSARE` (unsurveyed area, `Cell.unsurveyed_union()`): not a hazard.
    * a `BRIDGE` the boat cannot clear closed but whose `CATBRG` says it can open
      (`Cell.openable_bridge_union(air_draft_m)`): whether it will open is unknown
      here. None when `air_draft_m <= 0.0`.

    A drawn route's legs are checked against these (`chartcore.verify_route`) to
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
