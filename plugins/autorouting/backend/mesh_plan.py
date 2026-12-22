# SPDX-License-Identifier: GPL-2.0-only
"""Planning with the mesh router (``RoutingConfig.engine == "mesh"``).

The search runs on a chart set's precomputed triangle mesh
(``chartcore/src/routing/mesh``), opened from its sealed file under the
policy of :mod:`.artifact_seal`. What it finds is only a proposal:
:func:`plan_on_mesh` then checks every leg against the hard constraints the
standard router obeys, built from the CURRENT cells of every installed set
under the route. A leg that fails is fed back as a place to avoid and the
search runs again. A route that still fails is never returned.

Where two ways that differ in kind (round Skagen, or through the Limfjord)
are close, it gives both, best first, each checked the same way.

It answers or says why not (:class:`MeshUnavailable`); the caller then plans
with the standard router and passes the reason on as a warning. Reasons are:
no usable mesh, both ends not on one chart set's mesh, no way through, a
CATZOC allowance (which grows hazards by survey quality; the mesh holds the
charted outlines only), or legs that cannot be made legal.
"""

from __future__ import annotations

import time
from dataclasses import dataclass
from pathlib import Path

import chartcore

from .artifact_seal import artifact_access
from .config import RoutingConfig
from .geo import Point
from .hazards import Timings, _decode_cells, candidates_along
from .mivnav_artifact import UnusableChartSetId, artifact_dir, mesh_path

#: Searches per chart set: the first, and after each failed check.
MAX_ATTEMPTS = 9
#: Of those, how many may go to making another way legal once the best is.
MAX_EXTRA_ATTEMPTS = 2
#: Ways given at most.
MAX_WAYS = 3
#: What a course change must save, in metres of pleasant water, per unit of
#: ``turn_cost_weight``: at the default 2.0 about 40 % fewer bends than with
#: next to nothing, for 0.5 % more of everything else (Danish set).
TURN_M_PER_WEIGHT = 100.0
MIN_TURN_M = 15.0


class MeshUnavailable(Exception):
    """The mesh router cannot answer; the text says why."""


@dataclass(frozen=True)
class MeshRoute:
    """A route whose every leg passed the check. ``(lon, lat)`` points."""

    chart_set_id: str
    waypoints: list[tuple[float, float]]
    #: Per leg: needs a human's judgement / crosses a "may be deep enough"
    #: depth area.
    check_manually: list[bool]
    depth_band: list[bool]
    start_snap_m: float
    end_snap_m: float


class Progress:
    """Told how a plan gets on, on the planning thread. This one ignores it."""

    def ways(self, ways: list[tuple[list[tuple[float, float]], bool]]) -> None:
        """The ways as far as they are known, the likely best first: the
        points of each, and whether every leg of it passed the check against
        the charts. Until then it may cross anything. Empty: the last ones
        led nowhere."""


class _RouteChecker:
    """The hard constraints of the cells under a route, rebuilt only when a
    new proposal leaves the cells already read."""

    def __init__(self, ocharts, boat: dict, timings: Timings) -> None:
        self._ocharts = ocharts
        self._boat = boat
        self._timings = timings
        self._cells: dict[tuple[str, str], tuple] = {}
        self._check = None

    def check(self, waypoints: list[tuple[float, float]]):
        t0 = time.monotonic()
        found = {
            (cs.id, str(cell.path)): (cs, cell)
            for cs, cell in candidates_along(self._ocharts, waypoints)
        }
        if self._check is None or not found.keys() <= self._cells.keys():
            self._cells.update(found)
            cells = _decode_cells(self._ocharts, list(self._cells.values()), None)
            self._timings.record("mesh_check_cells", t0, f"{len(cells)} cells")
            t0 = time.monotonic()
            self._check = chartcore.MeshCheck(cells, **self._boat)
        result = self._check.check(waypoints)
        self._timings.record("mesh_check", t0, f"{sum(result[0])} of {len(result[0])} legs fail")
        return result


def plan_on_mesh(
    ocharts,
    a: Point,
    b: Point,
    required_depth_m: float,
    cfg: RoutingConfig,
    data_root: Path,
    chart_sets: list[tuple[str, int]],
    timings: Timings,
    progress: Progress | None = None,
) -> list[MeshRoute]:
    """Legal routes from ``a`` to ``b`` on the first of ``chart_sets``
    (``(id, sequence)``, best first) that has one, else
    :class:`MeshUnavailable`. The best comes first, then other ways worth
    choosing from, if any."""
    if cfg.artifact_catzoc_allowance_mode != "off":
        raise MeshUnavailable("it does not support a survey-quality (CATZOC) allowance")
    if not chart_sets:
        raise MeshUnavailable("no installed chart set covers this trip")
    progress = progress or Progress()
    boat = _boat(cfg, required_depth_m)
    checker = _RouteChecker(ocharts, boat, timings)
    reasons: list[str] = []
    for set_id, sequence in chart_sets:
        try:
            return _on_one_set(
                ocharts, a, b, cfg, data_root, set_id, sequence, boat, checker, timings, progress
            )
        except MeshUnavailable as e:
            progress.ways([])
            reasons.append(f"{set_id}: {e}")
    raise MeshUnavailable("; ".join(reasons))


def prepare_mesh(
    ocharts, required_depth_m: float, cfg: RoutingConfig, data_root: Path, set_id: str, sequence: int
) -> None:
    """Open a chart set's mesh and work out this boat's water on it, which
    the first route would otherwise wait for. :class:`MeshUnavailable` when
    it cannot."""
    search = _searcher(ocharts, _boat(cfg, required_depth_m), cfg, data_root, set_id, sequence)
    try:
        search((0.0, 0.0), (0.0, 0.0), [], 0)
    except ValueError as e:
        raise MeshUnavailable(f"its routing mesh cannot be used ({e})") from e


def has_mesh(data_root: Path, set_id: str) -> bool:
    try:
        return mesh_path(data_root, set_id).exists()
    except UnusableChartSetId:
        return False


def _boat(cfg: RoutingConfig, required_depth_m: float) -> dict:
    return {
        "required_depth_m": required_depth_m,
        "required_air_draft_m": cfg.air_draft_m,
        "lateral_margin_m": cfg.lateral_margin_m,
        "allow_restricted_entry": cfg.artifact_allow_restricted_entry,
    }


def _searcher(ocharts, boat: dict, cfg: RoutingConfig, data_root: Path, set_id: str, sequence: int):
    """``search(start, end, avoid, max_ways, sketch)`` on a chart set's mesh, points
    as ``(lon, lat)``: ``chartcore.mesh_route`` for this boat and settings."""
    try:
        path = mesh_path(data_root, set_id)
    except UnusableChartSetId as e:
        raise MeshUnavailable(str(e)) from e
    key, locked = artifact_access(ocharts, set_id, artifact_dir(data_root))
    if locked is not None:
        raise MeshUnavailable(locked)
    if not path.exists():
        raise MeshUnavailable("its routing mesh is not built yet")

    def search(start, end, avoid, max_ways, sketch=None) -> dict:
        return chartcore.mesh_route(
            path,
            set_id,
            sequence,
            start,
            end,
            key=key,
            avoid=avoid,
            snap_m=_snap_m(cfg),
            **boat,
            iala_region=cfg.iala_region,
            avoid_depth_m=cfg.avoid_depth_below_m,
            avoid_depth_weight=cfg.avoid_depth_weight,
            prefer_depth_m=cfg.soft_prefer_depth_below_m,
            prefer_depth_weight=cfg.soft_prefer_depth_weight,
            shallow_avoidance_radius_m=cfg.shallow_avoidance_radius_m,
            shallow_avoidance_weight=cfg.shallow_avoidance_weight,
            buoyage_avoidance_radius_m=cfg.buoyage_avoidance_radius_m,
            buoyage_avoidance_weight=cfg.buoyage_avoidance_weight,
            tss_avoidance_weight=cfg.tss_avoidance_weight,
            caution_area_avoidance_weight=cfg.caution_area_avoidance_weight,
            low_confidence_survey_avoidance_weight=cfg.low_confidence_survey_avoidance_weight,
            turn_m=max(cfg.turn_cost_weight * TURN_M_PER_WEIGHT, MIN_TURN_M),
            max_ways=max_ways,
            sketch=sketch,
        )

    return search


def _snap_m(cfg: RoutingConfig) -> float:
    return max(cfg.artifact_endpoint_grace_radius_m, 1.0)


def _on_one_set(
    ocharts, a, b, cfg, data_root, set_id, sequence, boat, checker, timings, progress
) -> list[MeshRoute]:
    search = _searcher(ocharts, boat, cfg, data_root, set_id, sequence)

    def checked(way: dict, checker: _RouteChecker) -> tuple[MeshRoute, int, list]:
        """The route, how many of its legs fail, and where."""
        blocked, band, manual, points = checker.check(way["waypoints"])
        route = MeshRoute(
            chart_set_id=set_id,
            waypoints=way["waypoints"],
            check_manually=[m or d for m, d in zip(manual, band)],
            depth_band=band,
            start_snap_m=way["start_snap_m"],
            end_snap_m=way["end_snap_m"],
        )
        return route, sum(blocked), points

    avoid: list[tuple[float, float]] = []
    failing = extra = 0
    legal: list[MeshRoute] = []
    for attempt in range(MAX_ATTEMPTS):
        t0 = time.monotonic()
        try:
            # Once a way has passed, nothing less is shown any more.
            sketch = None if legal else lambda ways: progress.ways([(w, False) for w in ways])
            found = search((a.lon, a.lat), (b.lon, b.lat), avoid, MAX_WAYS, sketch)
        except ValueError as e:  # stale, foreign, damaged, …
            raise MeshUnavailable(f"its routing mesh cannot be used ({e})") from e
        no_route = found.get("no_route")
        ways = found.get("ways", [])
        detail = no_route or ", ".join(f"{len(w['waypoints']) - 1} legs" for w in ways)
        timings.record("mesh_search", t0, f"{set_id}, try {attempt + 1}: {detail}")
        if no_route is not None:
            if legal or failing:
                break
            if no_route == "not_connected":
                raise MeshUnavailable(
                    "no water deep enough for this boat connects the start and the "
                    f"destination, or one of them is over {_snap_m(cfg):.0f} m from such water"
                )
            raise MeshUnavailable("no way through for this boat")
        best, failing, points = checked(ways[0], checker)
        if failing:
            if legal:
                break
            avoid.extend(points)
            continue
        routes, refused = [best], []
        shown = [(w["waypoints"], i == 0) for i, w in enumerate(ways)]
        if not legal:
            progress.ways(shown)
        for i, way in enumerate(ways[1:], 1):
            # Another way is over other cells: a checker of its own, so the
            # two sets of constraints are never in memory together for long.
            route, fails, points = checked(way, _RouteChecker(ocharts, boat, timings))
            if fails:
                refused.extend(points)
            else:
                routes.append(route)
                # One refused stays as it is: it is searched for again.
                shown[i] = (route.waypoints, True)
                if len(routes) > len(legal):
                    progress.ways(shown)
        if len(routes) > len(legal):
            legal = routes
        if not refused or extra == MAX_EXTRA_ATTEMPTS:
            break
        extra += 1
        avoid.extend(refused)
    if legal:
        return legal
    raise MeshUnavailable(
        f"{failing} leg(s) of its route cross charted danger and could not be moved clear"
    )
