# SPDX-License-Identifier: GPL-2.0-only
"""Planning with the mesh router (``RoutingConfig.engine == "mesh"``).

The search runs on a chart set's precomputed triangle mesh
(``chartcore/src/routing/mesh``), opened from its sealed file under the
policy of :mod:`.artifact_seal`. What it finds is only a proposal:
:func:`plan_on_mesh` then checks every leg against the hard constraints the
standard router obeys, built from the CURRENT cells of every installed set
under the route. A leg that fails is fed back as a place to avoid and the
search runs again. A route that still fails is never returned.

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
) -> MeshRoute:
    """A legal route from ``a`` to ``b`` on the first of ``chart_sets``
    (``(id, sequence)``, best first) that has one, else
    :class:`MeshUnavailable`."""
    if cfg.artifact_catzoc_allowance_mode != "off":
        raise MeshUnavailable("it does not support a survey-quality (CATZOC) allowance")
    if not chart_sets:
        raise MeshUnavailable("no installed chart set covers this trip")
    boat = {
        "required_depth_m": required_depth_m,
        "required_air_draft_m": cfg.air_draft_m,
        "lateral_margin_m": cfg.lateral_margin_m,
        "allow_restricted_entry": cfg.artifact_allow_restricted_entry,
    }
    checker = _RouteChecker(ocharts, boat, timings)
    reasons: list[str] = []
    for set_id, sequence in chart_sets:
        try:
            return _on_one_set(
                ocharts, a, b, cfg, data_root, set_id, sequence, boat, checker, timings
            )
        except MeshUnavailable as e:
            reasons.append(f"{set_id}: {e}")
    raise MeshUnavailable("; ".join(reasons))


def _on_one_set(
    ocharts, a, b, cfg, data_root, set_id, sequence, boat, checker, timings
) -> MeshRoute:
    try:
        path = mesh_path(data_root, set_id)
    except UnusableChartSetId as e:
        raise MeshUnavailable(str(e)) from e
    key, locked = artifact_access(ocharts, set_id, artifact_dir(data_root))
    if locked is not None:
        raise MeshUnavailable(locked)
    if not path.exists():
        raise MeshUnavailable("its routing mesh is not built yet")

    snap_m = max(cfg.artifact_endpoint_grace_radius_m, 1.0)
    avoid: list[tuple[float, float]] = []
    failing = 0
    for attempt in range(MAX_ATTEMPTS):
        t0 = time.monotonic()
        try:
            found = chartcore.mesh_route(
                path,
                set_id,
                sequence,
                (a.lon, a.lat),
                (b.lon, b.lat),
                key=key,
                avoid=avoid,
                snap_m=snap_m,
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
                low_confidence_survey_avoidance_weight=(
                    cfg.low_confidence_survey_avoidance_weight
                ),
            )
        except ValueError as e:  # stale, foreign, damaged, …
            raise MeshUnavailable(f"its routing mesh cannot be used ({e})") from e
        no_route = found.get("no_route")
        detail = no_route or f"{len(found['waypoints']) - 1} legs"
        timings.record("mesh_search", t0, f"{set_id}, try {attempt + 1}: {detail}")
        if no_route is not None:
            if failing:
                break
            if no_route == "not_connected":
                raise MeshUnavailable(
                    "no water deep enough for this boat connects the start and the "
                    f"destination, or one of them is over {snap_m:.0f} m from such water"
                )
            raise MeshUnavailable("no way through for this boat")
        waypoints = found["waypoints"]
        blocked, band, manual, points = checker.check(waypoints)
        failing = sum(blocked)
        if not failing:
            return MeshRoute(
                chart_set_id=set_id,
                waypoints=waypoints,
                check_manually=[m or d for m, d in zip(manual, band)],
                depth_band=band,
                start_snap_m=found["start_snap_m"],
                end_snap_m=found["end_snap_m"],
            )
        avoid.extend(points)
    raise MeshUnavailable(
        f"{failing} leg(s) of its route cross charted danger and could not be moved clear"
    )
