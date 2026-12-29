# SPDX-License-Identifier: GPL-2.0-only
"""``/routing`` — computing a passage between two points, and the
``FEATURE`` registration.

::

    POST /routing/plan               a hazard-avoiding path from one point
                                     to another
    POST /routing/prepare            a route is about to be asked for: open
                                     the mesh and get it ready
    POST /routing/profile            least charted depth along a line, and
                                     the depth at its end
    POST /routing/verify             flag legs of a given route that cross
                                     charted danger
    POST /routing/mivnav/build       put one chart set on the routing map
                                     (background job in a child process;
                                     also started automatically when idle)
    GET  /routing/mivnav/build       poll that job
    POST /routing/mivnav/build/cancel
    GET  /routing/mivnav/artifacts   which chart sets are on the map,
                                     and why the others are not

A route (:mod:`.mesh_plan`) is searched for on a precomputed triangle mesh of
the charts and then checked against the charts. By the wind it is the same
search with the boat's polar and a forecast (:mod:`.sailing`). Without an
answer there is a straight line, and why.

Every response carries at least ``[from, to]``, so a caller can always
draw something, and never a silent "this wasn't checked":
``approximate_legs``/``check_manually_legs`` flag the legs to draw
differently, and ``warnings`` says why.

**Watching a request work**: every call logs a step-by-step timing
breakdown at INFO (``hazards.Timings``) to the console and
``routing.log``. Pass ``{"debug": true}`` to get it back on the wire too.

Settings are ``mivnav.features.routing.config.RoutingConfig``, read live
per request. The boat's draft comes from SignalK when the request omits
it.
"""

from __future__ import annotations

import asyncio
import json
import logging
import math
import threading
import time
from collections.abc import AsyncIterator, Callable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal, cast

import chartcore
from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import StreamingResponse
from mivnav.features.routing.artifact_build import MivnavBuildError, MivnavBuildRunner
from mivnav.features.routing.boat import boat_draft, for_draft
from mivnav.features.routing.config import RoutingConfig
from mivnav.features.routing.geo import Point, haversine_m
from mivnav.features.routing.hazards import (
    Timings,
    check_manually_indexes_for_bbox,
    flagged_run_index_spans,
    hazard_indexes_for_bbox,
    point_in_any_hazard,
)
from mivnav.features.routing.memguard import SERVER_RESERVE
from mivnav.features.routing.mesh_plan import (
    check_reasons,
    Gone,
    MeshRoute,
    MeshUnavailable,
    NoWay,
    NoWayThere,
    Progress,
    depth_profile,
    leaving_at,
    plan_on_mesh,
    prepare_mesh,
)
from mivnav.features.routing.mivnav_artifact import (
    UnusableChartSetId,
)
from mivnav.features.routing.mivnav_artifact import (
    artifact_dir as mivnav_artifact_dir,
)
from mivnav.features.routing.mivnav_artifact import (
    artifact_status as mivnav_artifact_status,
)
from mivnav.features.routing.polar import STANDARD, BadPolar, Polar, read_polar
from mivnav.features.routing.provider import routing_data_provider
from mivnav.features.routing.runtime import (
    RoutingRuntime,
    build_routing_runtime,
    routing_guard,
    start_routing,
)
from mivnav.features.routing.sailing import Most, NoForecast, Sailing, forecast, sailing
from pydantic import BaseModel, ConfigDict, Field

from mivnav.api.charts import OchartsService, get_ocharts
from mivnav.api.deps import Runtime, get_runtime, get_signalk
from mivnav.config.model import Config
from mivnav.feature import CacheDir, Feature
from mivnav.memory import rss_bytes, trim_heap
from mivnav.signalk import SignalKService

router = APIRouter(prefix="/routing")

__all__ = ["FEATURE", "router"]

log = logging.getLogger(__name__)

#: Metres per nautical mile — the unit ``distance_nm`` reports in.
_METRES_PER_NM = 1852.0

#: Standing caveat on every ``/verify`` answer: it checks the hard hazard
#: union only, no traffic-lane or buoyage rules.
_NO_RULES_WARNING = (
    "hazard check only: traffic-lane crossing angle and buoyage side are not "
    "checked — verify manually before following"
)

#: Added when a route only exists through a depth area whose shallow
#: edge is too shallow but whose deep edge is enough (chartcore's
#: `depth_band`); those legs are also in `check_manually_legs`.
_DEPTH_BAND_WARNING = (
    "no route exists without crossing a charted depth area whose shallowest "
    "depth is less than this boat needs (its deepest is enough) — the legs "
    "through it are marked check manually. Verify the actual depth "
    "(soundings, harbour info) before entering"
)


#: Standing caveat on every planned route.
_PLANNED_WARNING = (
    "computed automatically from the installed charts: it checks charted "
    "obstructions, depth and survey quality, but models no traffic-lane "
    "direction or lock/bridge opening schedule — verify manually before "
    "following"
)

#: Metres, the fixed hard buffer `/verify` grows the hazard union by — not
#: zero, so a line can't graze the charted edge itself (datum/GPS error).
_HARD_LATERAL_FLOOR_M = 3.0


class LatLon(BaseModel):
    model_config = ConfigDict(extra="forbid")
    lat: float = Field(ge=-90, le=90)
    lon: float = Field(ge=-180, le=180)


class PlanRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True)
    #: ``from`` is a Python keyword, hence the alias — the wire shape stays
    #: the natural ``{"from": ..., "to": ...}``.
    from_: LatLon = Field(alias="from")
    to: LatLon
    #: Metres. Omit to fall back to SignalK's own reported draft, and failing that,
    #: ``RoutingConfig.default_draft_m``.
    draft_m: float | None = Field(default=None, gt=0)
    #: Metres the mast stands above the water, for this route; 0: do not look
    #: at bridges. Omit for ``RoutingConfig.air_draft_m``.
    mast_m: float | None = Field(default=None, ge=0, le=200)
    #: The route is being dragged about: only the best way, and an answer soon.
    #: Ask for it as an event stream: only there is it noticed that the client
    #: hung up.
    live: bool = False
    #: Unix seconds. Given: the fastest way by the wind forecast for a boat under
    #: sail leaving then (``PlanResponse.sailing``). Not for a ``live`` request;
    #: without a forecast a warning says so.
    depart_s: float | None = Field(default=None, ge=0)
    #: The boat's speed where the forecast ends, knots.
    speed_kn: float = Field(default=6.0, gt=0, le=60)
    #: Include ``PlanResponse.timings`` on the wire. The breakdown is logged either
    #: way (see ``hazards.Timings``).
    debug: bool = False


class PrepareRequest(BaseModel):
    #: Where the route will probably be: the boat. Picks the part of the map.
    at: LatLon | None = None


class PrepareResponse(BaseModel):
    #: False: nothing to get ready, or it could not be done.
    ready: bool


class CheckReasonInfo(BaseModel):
    """Why a leg is one to check by eye."""

    leg: int
    what: Literal[
        "depth", "sounding", "wreck", "rock", "obstruction", "unsurveyed", "bridge"
    ]
    #: Charted depth, for an area its shallow end; of a bridge the clearance
    #: when closed.
    least_m: float | None = None
    #: The deep end of a depth charted as a range.
    most_m: float | None = None
    #: On the leg.
    at: LatLon


#: What one way is better at than another.
WayGain = Literal[
    "faster", "less_engine", "fewer_tacks", "less_shallow", "less_traffic", "less_caution", "better_surveyed", "shorter",
]


class SailedLegInfo(BaseModel):
    seconds: float
    engine: bool
    #: Half way along the leg when the boat is there: true wind, knots, and degrees
    #: off the bow, starboard above zero. Null: beyond the forecast.
    wind_kn: float | None = None
    wind_off: float | None = None


class CourseInfo(BaseModel):
    """What `/leaving` works from. Nothing to read: hand it back as it is."""

    points: list[LatLon] = Field(min_length=2, max_length=5000)
    relaxed: bool = False
    #: Seconds under engine to and from the ends, always the same.
    ends_s: float = Field(default=0.0, ge=0)


class SailingInfo(BaseModel):
    """When the boat is where, by the wind forecast."""

    depart_s: float
    #: When the forecast was made, Unix seconds.
    forecast_s: float | None = None
    #: One per leg.
    legs: list[SailedLegInfo]
    #: Tacks and gybes.
    tacks: int
    engine_s: float
    #: The most wind on the way, knots, and whether it is above the limit.
    most_wind_kn: float | None = None
    too_windy: bool = False
    most_gust_kn: float | None = None
    #: Metres, and whether that is above the limit.
    most_wave_m: float | None = None
    too_high: bool = False
    #: Seconds in rough water.
    rough_s: float = 0.0
    #: Whether waves and currents were in the forecast.
    waves: bool = False
    currents: bool = False
    #: For `/leaving`; null: it cannot say anything about this way.
    course: CourseInfo | None = None


class PlanAlternative(BaseModel):
    """Another way there, different in kind and close to the best. Its
    fields mean what :class:`PlanResponse`'s do."""

    waypoints: list[LatLon]
    distance_nm: float
    warnings: list[str]
    approximate_legs: list[bool]
    check_manually_legs: list[bool]
    check_reasons: list[CheckReasonInfo] = Field(default_factory=list)
    sailing: SailingInfo | None = None
    #: What it is better at than the best way, the most telling first …
    better: list[WayGain] = Field(default_factory=list)
    #: … and what the best way is better at than it.
    worse: list[WayGain] = Field(default_factory=list)


class NoWayInfo(BaseModel):
    """Why the boat cannot get to an end."""

    #: ``end_shallow``, ``start_shallow``: not deep enough at that end.
    #: ``land``: an end is on land. ``no_way``: the ends are fine, nothing
    #: leads there.
    title_kind: Literal["end_shallow", "start_shallow", "land", "no_way"]
    #: The end, or for ``no_way`` the too shallow spot before it; null when
    #: there is no one spot.
    at: LatLon | None = None
    #: Charted depth there: the shallow end of the depth area. Below zero it
    #: dries.
    depth_m: float | None = None
    #: The deep end of that area; the same as ``depth_m`` for a sounding.
    depth_max_m: float | None = None
    #: The water this boat needs: it must be at least this deep.
    need_m: float


class PlanResponse(BaseModel):
    #: Always at least ``[from, to]`` — never empty, so a caller can draw a
    #: line without a length check first.
    waypoints: list[LatLon]
    distance_nm: float
    warnings: list[str]
    #: One entry per leg (``len(waypoints) - 1``): `True` where that leg
    #: is a straight-line stand-in the exact verifier could not confirm
    #: clear — draw it as a warning, not an ordinary route leg.
    approximate_legs: list[bool] = Field(default_factory=list)
    #: One entry per leg, same shape/order as ``approximate_legs``: `True`
    #: where that leg needs a human's own judgement — unsurveyed water, an
    #: openable bridge this boat can't clear closed, a "may be deep
    #: enough" depth area, or endpoint grace through uncharted water.
    check_manually_legs: list[bool] = Field(default_factory=list)
    #: What on the charts it is about, of each kind the worst per leg. Not
    #: for a ``live`` request. A flagged leg with none lacks a chart.
    check_reasons: list[CheckReasonInfo] = Field(default_factory=list)
    #: Other ways to choose from, the better ones first; the route itself is
    #: the recommended one.
    alternatives: list[PlanAlternative] = Field(default_factory=list)
    #: Only when asked for by ``depart_s``; without it ``no_wind`` says why.
    sailing: SailingInfo | None = None
    no_wind: str | None = None
    #: Present only when ``PlanRequest.debug`` was set — one entry per
    #: step (``{"step": ..., "ms": ..., "detail": ...}``), in the order
    #: they ran. See ``hazards.Timings``.
    timings: list[dict] | None = None
    #: What was planned for: draft and under-keel margin, and the mast height
    #: (0: bridges were not looked at).
    need_m: float = 0.0
    mast_m: float = 0.0
    #: Set when the boat cannot get to an end. There may still be a route to
    #: the nearest water: then not all of ``approximate_legs`` are true.
    no_way: NoWayInfo | None = None
    #: The router cannot tell: no routing map here yet, say (``warnings`` has the
    #: reason). The line is straight and unchecked. Worth asking again later.
    live_unavailable: bool = False


class LeavingLeg(BaseModel):
    """One leg of a trip: from one stop to the next."""

    model_config = ConfigDict(extra="forbid")
    course: CourseInfo
    #: Seconds at the stop at its end.
    stay_s: float = Field(default=0.0, ge=0)


class LeavingRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    legs: list[LeavingLeg] = Field(min_length=1, max_length=50)
    #: Unix seconds.
    departs_s: list[float] = Field(min_length=1, max_length=64)
    #: As in ``PlanRequest``.
    draft_m: float | None = Field(default=None, gt=0)
    mast_m: float | None = Field(default=None, ge=0, le=200)
    speed_kn: float = Field(default=6.0, gt=0, le=60)
    #: Tacks laid as for a route. Without it an answer comes at once, but a little too
    #: long and with far too many tacks.
    careful: bool = False


class LeavingTime(BaseModel):
    depart_s: float
    #: Under way, and at the stops between.
    seconds: float
    engine_s: float
    tacks: int
    most_wind_kn: float | None = None
    too_windy: bool = False
    most_gust_kn: float | None = None
    most_wave_m: float | None = None
    too_high: bool = False
    rough_s: float = 0.0


class LeavingResponse(BaseModel):
    #: One per ``departs_s``; null where the forecast does not reach.
    times: list[LeavingTime | None]
    no_wind: str | None = None


class ForecastGrid(BaseModel):
    """Fields as base64 of little-endian int16 in tenths, ``[time][row][column]``, row
    0 in the south; -32768: not known there."""

    #: When it was made, Unix seconds.
    made_s: float | None = None
    west: float
    south: float
    dlon: float
    dlat: float
    nx: int
    ny: int
    times: list[float]
    #: Wind towards east and north, and gusts: m/s.
    u: str
    v: str
    gust: str | None = None
    #: Wave height, m, and air, °C.
    wave: str | None = None
    temp: str | None = None


class ForecastResponse(BaseModel):
    forecast: ForecastGrid | None = None
    #: Why there is none.
    no_wind: str | None = None


class ProfileRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    #: One point asks how deep it is there.
    points: list[LatLon] = Field(min_length=1, max_length=5000)
    #: As in ``PlanRequest``; only for ``ProfileResponse.need_m``.
    draft_m: float | None = Field(default=None, gt=0)


class ProfileDepth(BaseModel):
    depth_m: float
    at: LatLon


class ProfileResponse(BaseModel):
    """Charted depths, the shallow end of a depth area each. Below zero it
    dries. All null when no chart with a routing mesh covers the line."""

    #: The least on the way, leaving out the harbour approaches (0.3 nm at
    #: both ends).
    least: ProfileDepth | None = None
    #: The first spot there, if any, on land, a structure or a danger of
    #: unknown depth: only a line drawn by hand has one.
    blocked: LatLon | None = None
    #: Part of the line has no charted depth: ``least`` is not all there is.
    unknown: bool = True
    #: At the last point: the shallow and the deep end of the depth area.
    end_depth_m: float | None = None
    end_depth_max_m: float | None = None
    #: The last point is on land.
    land: bool = False
    #: What this boat needs: at least this.
    need_m: float


class VerifyRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    #: At least 2: one leg.
    waypoints: list[LatLon] = Field(min_length=2)
    #: Omit for SignalK's own reported draft, then `RoutingConfig.default_draft_m`.
    draft_m: float | None = Field(default=None, gt=0)


class VerifyResponse(BaseModel):
    #: One entry per leg (`len(waypoints) - 1`), in the order of
    #: `VerifyRequest.waypoints`. `True` where that exact leg crosses charted danger
    #: at this draft/margin (`chartcore.verify_route`).
    flagged_legs: list[bool]
    #: One entry per leg, like `flagged_legs`: `True` where the leg crosses
    #: unsurveyed water (`UNSARE`), or a `BRIDGE` this boat can't clear closed but
    #: that can open. Informational: it never affects `safe`.
    check_manually_legs: list[bool]
    #: `True` iff no leg was flagged — the whole answer in one field for a
    #: caller that only wants a pass/fail.
    safe: bool
    #: One human reason per contiguous run of `True` in `flagged_legs`.
    reasons: list[str]
    #: Standing caveat (`_NO_RULES_WARNING`): traffic lanes and buoyage side are not
    #: checked.
    warnings: list[str]


def _verify_reason(
    i: int,
    j: int,
    waypoints: list[tuple[float, float]],
    indexes: list,
    draft_m: float,
    cfg: RoutingConfig,
) -> str:
    """One human reason the run of user-drawn legs `[i, j)` is flagged for
    `/verify`. Its wording differs from `/plan`'s: nothing here was searched, so a
    flagged run is a confirmed hazard crossing. Names a boundary waypoint that
    itself sits in charted danger (`point_in_any_hazard`), as that is the one to
    move.
    """
    lon0, lat0 = waypoints[i]
    lon1, lat1 = waypoints[j]
    start_pt = Point(lat0, lon0)
    end_pt = Point(lat1, lon1)
    margin = (
        f"draft {draft_m:.1f}m + {cfg.under_keel_margin_m:.1f}m keel margin, "
        f"{_HARD_LATERAL_FLOOR_M:.0f}m minimum clearance"
    )
    if point_in_any_hazard(indexes, start_pt):
        return f"waypoint {i} at {start_pt.lat:.4f}, {start_pt.lon:.4f} is itself inside charted danger ({margin})"
    if point_in_any_hazard(indexes, end_pt):
        return f"waypoint {j} at {end_pt.lat:.4f}, {end_pt.lon:.4f} is itself inside charted danger ({margin})"
    if j == i + 1:
        return (
            f"the leg from waypoint {i} to waypoint {j} ({start_pt.lat:.4f}, {start_pt.lon:.4f} to "
            f"{end_pt.lat:.4f}, {end_pt.lon:.4f}) crosses charted danger ({margin})"
        )
    return (
        f"waypoints {i} through {j} ({start_pt.lat:.4f}, {start_pt.lon:.4f} to "
        f"{end_pt.lat:.4f}, {end_pt.lon:.4f}) cross charted danger ({margin})"
    )


def _verify_reasons(
    waypoints: list[tuple[float, float]],
    flagged_legs: list[bool],
    indexes: list,
    draft_m: float,
    cfg: RoutingConfig,
) -> list[str]:
    """One `_verify_reason` per contiguous run of `True` in `flagged_legs`."""
    return [_verify_reason(i, j, waypoints, indexes, draft_m, cfg) for i, j in flagged_run_index_spans(flagged_legs)]


#: Degrees `_bbox_around_chain` pads a route's own extent by.
_CHAIN_BBOX_PAD_DEG = 0.01


def _bbox_around_chain(waypoints: list[tuple[float, float]]) -> tuple[float, float, float, float]:
    """`(w, s, e, n)` degrees tightly bounding every point in `waypoints`
    (``(lon, lat)`` pairs), padded by `_CHAIN_BBOX_PAD_DEG` — `/verify`'s
    candidate-cell box."""
    lons = [lon for lon, _ in waypoints]
    lats = [lat for _, lat in waypoints]
    pad = _CHAIN_BBOX_PAD_DEG
    return (min(lons) - pad, min(lats) - pad, max(lons) + pad, max(lats) + pad)


def _snap_reason(label: str, requested: Point, used: Point, snap_m: float) -> str:
    """One human reason a route does not start (or end) where it was asked
    to: a blocked endpoint is moved to the nearest navigable point."""
    return (
        f"the {label} was moved {snap_m:.0f}m, from {requested.lat:.4f}, {requested.lon:.4f} to "
        f"{used.lat:.4f}, {used.lon:.4f} — the requested point is not itself navigable at this "
        "draft/margin"
    )


#: Metres an endpoint may move before the response mentions it.
_MESH_SNAP_NOTICE_M = 10.0


def _plan_via_mesh(
    ocharts: OchartsService,
    a: Point,
    b: Point,
    draft_m: float,
    cfg: RoutingConfig,
    data_root: Path,
    timings: Timings,
    progress: Progress | None = None,
    live: bool = False,
    sail: Sailing | None = None,
    speed_kn: float = 6.0,
) -> PlanResponse:
    """The router's answer, or :class:`MeshUnavailable`."""
    best, *others = plan_on_mesh(
        ocharts,
        a,
        b,
        draft_m + cfg.under_keel_margin_m,
        draft_m,
        cfg,
        data_root,
        timings,
        progress,
        live=live,
        sail=sail,
    )
    return PlanResponse(
        **_mesh_answer(a, b, best, sail, speed_kn),
        alternatives=[
            PlanAlternative(
                **_mesh_answer(a, b, r, sail, speed_kn), better=r.better, worse=r.worse
            )
            for r in others
        ],
        no_way=_no_way_info(best.no_way, draft_m, cfg),
    )


def _no_way_info(why: NoWay | None, draft_m: float, cfg: RoutingConfig) -> NoWayInfo | None:
    if why is None:
        return None
    return NoWayInfo(
        title_kind=cast(Any, why.kind),
        at=None if why.at is None else LatLon(lat=why.at[1], lon=why.at[0]),
        depth_m=why.depth_m,
        depth_max_m=why.depth_m if why.depth_max_m is None else why.depth_max_m,
        need_m=draft_m + cfg.under_keel_margin_m,
    )


def _straight(
    a: Point, b: Point, why: NoWay | None, text: str, draft_m: float, cfg: RoutingConfig
) -> PlanResponse:
    """No route: a line to draw, and why."""
    return PlanResponse(
        waypoints=[LatLon(lat=p.lat, lon=p.lon) for p in (a, b)],
        distance_nm=haversine_m(a, b) / _METRES_PER_NM,
        warnings=[text],
        approximate_legs=[True],
        check_manually_legs=[False],
        no_way=_no_way_info(why, draft_m, cfg),
        live_unavailable=why is None,
    )


def _most_info(most: Most | None) -> dict[str, Any]:
    """The fields :class:`SailingInfo` and :class:`LeavingTime` share."""
    if most is None:
        return {}
    return {
        "most_wind_kn": round(most.wind_kn, 1),
        "too_windy": most.too_windy,
        "most_gust_kn": round(most.gust_kn, 1) or None,
        "most_wave_m": round(most.wave_m, 1) or None,
        "too_high": most.too_high,
        "rough_s": round(most.rough_s),
    }


def _sailing_info(
    route: MeshRoute, sail: Sailing | None, before_m: float, after_m: float, speed_kn: float
) -> SailingInfo | None:
    """``before_m``, ``after_m``: legs across to an end nobody can sail to, 0 for none."""
    if sail is None:
        return None

    def across(metres: float) -> list[SailedLegInfo]:
        seconds = metres / _METRES_PER_NM / speed_kn * 3600.0
        return [SailedLegInfo(seconds=seconds, engine=True)] if metres else []

    legs = sail.legs(route.waypoints, route.engine)
    tacks, side = 0, None
    for leg in legs:
        now = None if leg.engine or leg.wind is None else leg.wind[1] > 0
        tacks += None not in (side, now) and side != now
        side = now
    most = None
    for leg in legs:
        most = leg.most.also(most) if leg.most else most
    ends = [*across(before_m), *across(after_m)]
    course = None
    if (c := route.course) is not None:
        # An approach by shallower water was put in place of its last stretch.
        whole = sum(leg.seconds for leg in legs)
        more = max(whole - sail.takes(c.waypoints, c.engine), 0.0)
        course = CourseInfo(
            points=[LatLon(lat=lat, lon=lon) for lon, lat in c.points],
            relaxed=c.relaxed,
            ends_s=sum(leg.seconds for leg in ends) + more,
        )
    wire = [
        SailedLegInfo(
            seconds=leg.seconds,
            engine=leg.engine,
            wind_kn=leg.wind and round(leg.wind[0], 1),
            wind_off=leg.wind and round(leg.wind[1]),
        )
        for leg in legs
    ]
    return SailingInfo(
        depart_s=sail.depart,
        forecast_s=sail.made,
        legs=[*across(before_m), *wire, *across(after_m)],
        tacks=tacks,
        engine_s=sum(leg.seconds for leg in [*legs, *ends] if leg.engine),
        waves=sail.waves,
        currents=sail.currents,
        **_most_info(most),
        course=course,
    )


def _mesh_answer(
    a: Point, b: Point, route: MeshRoute, sail: Sailing | None = None, speed_kn: float = 6.0
) -> dict:
    """What a mesh route says on the wire. An end nobody can sail to is joined
    to the nearest water by a straight leg flagged ``approximate``."""
    points = [Point(lat, lon) for lon, lat in route.waypoints]
    warnings = []
    far = [
        f"the {label} is {_distance(metres)}"
        for label, metres, is_far in (
            ("start point", route.start_snap_m, route.start_far),
            ("destination", route.end_snap_m, route.end_far),
        )
        if is_far
    ]
    if far:
        warnings.append(
            f"{' and '.join(far)} from the nearest water this boat can use on the way there. "
            "The dashed line across is not checked."
        )
    warnings += [
        _snap_reason(label, asked, used, snap_m)
        for label, asked, used, snap_m, is_far in (
            ("start point", a, points[0], route.start_snap_m, route.start_far),
            ("destination", b, points[-1], route.end_snap_m, route.end_far),
        )
        if snap_m > _MESH_SNAP_NOTICE_M and not is_far
    ]
    if any(route.depth_band):
        warnings.append(_DEPTH_BAND_WARNING)
    warnings.append(_PLANNED_WARNING)
    before, after = [a] * route.start_far, [b] * route.end_far
    legs = len(points) - 1
    across = [haversine_m(p, q) for p, q in ((a, points[0]), (points[-1], b))]
    sailed = _sailing_info(
        route, sail, across[0] * route.start_far, across[1] * route.end_far, speed_kn
    )
    points = [*before, *points, *after]
    distance_m = sum(haversine_m(p, q) for p, q in zip(points, points[1:]))
    return {
        "waypoints": [LatLon(lat=p.lat, lon=p.lon) for p in points],
        "distance_nm": distance_m / _METRES_PER_NM,
        "warnings": warnings,
        "sailing": sailed,
        "approximate_legs": [True] * len(before) + [False] * legs + [True] * len(after),
        "check_manually_legs": [
            *([False] * len(before)),
            *route.check_manually,
            *([False] * len(after)),
        ],
    }


def _distance(metres: float) -> str:
    if metres < 1000.0:
        return f"{metres:.0f} m"
    return f"{metres / _METRES_PER_NM:.1f} nm"


def _plan(
    ocharts: OchartsService,
    a: Point,
    b: Point,
    draft_m: float,
    cfg: RoutingConfig,
    data_root: Path,
    timings: Timings,
    progress: Progress | None = None,
    live: bool = False,
    sail: Sailing | None = None,
    speed_kn: float = 6.0,
) -> PlanResponse:
    """The router's answer, or a straight line and why there is none."""
    try:
        return _plan_via_mesh(
            ocharts, a, b, draft_m, cfg, data_root, timings, progress,
            live=live, sail=sail, speed_kn=speed_kn,
        )  # fmt: skip
    except MeshUnavailable as e:
        if not live:
            log.info("routing: no route: %s", e)
        why = e.why if isinstance(e, NoWayThere) else None
        return _straight(a, b, why, str(e), draft_m, cfg)


@dataclass(eq=False)
class _Waiting:
    live: bool
    #: Newer live requests took its place.
    dropped: bool = False


class _PlanGate:
    """At most `slots` `/plan` computations at a time; later requests queue (up to
    `max_waiting` of them, for up to `wait_s` each) and otherwise get a 503.

    A long route takes several cores and much memory on a Raspberry Pi. Queuing
    rather than refusing because the editor turns any error into an unchecked
    straight line. The cap on waiters keeps a burst from tying up the server's
    worker threads (each waiter holds one).
    """

    def __init__(self, slots: int, max_waiting: int, wait_s: float) -> None:
        self._turn = threading.Condition()
        self._free = slots
        #: First come, first served.
        self._line: list[_Waiting] = []
        self.max_waiting = max_waiting
        self.wait_s = wait_s

    @contextmanager
    def slot(
        self, gone: Callable[[], bool] | None = None, live: bool = False
    ) -> Iterator[None]:
        """A turn. ``gone``: whether the client hung up; the request then
        leaves the line with :class:`Gone` (see :meth:`wake`). When too many
        ``live`` ones wait, the oldest has to go."""
        me = _Waiting(live=live)
        with self._turn:
            if not self._free or self._line:
                alike = [w for w in self._line if w.live == me.live and not w.dropped]
                if me.live and len(alike) >= _MAX_LIVE_WAITING:
                    alike[0].dropped = True
                    self._turn.notify_all()
                elif not me.live and len(alike) >= self.max_waiting:
                    raise _router_busy(f"{len(alike)} route requests already waiting")
            self._line.append(me)

            def out() -> bool:
                return me.dropped or (gone is not None and gone())

            def turn() -> bool:
                return out() or (self._free > 0 and self._line[0] is me)

            wait_s = min(self.wait_s, _LIVE_WAIT_S) if me.live else self.wait_s
            try:
                called = self._turn.wait_for(turn, wait_s)
                if gone is not None and gone():
                    raise Gone
                if me.dropped:
                    raise _router_busy("newer live requests came")
                if not called:
                    raise _router_busy(f"waited {wait_s:.0f} s for an earlier route")
                self._free -= 1
            finally:
                self._line.remove(me)
                self._turn.notify_all()
        try:
            yield
        finally:
            with self._turn:
                self._free += 1
                self._turn.notify_all()

    def wake(self) -> None:
        """A client hung up: let whoever waits look."""
        with self._turn:
            self._turn.notify_all()


def _router_busy(why: str) -> HTTPException:
    return HTTPException(
        status_code=503,
        detail=f"the router is busy planning another route ({why}); try again shortly",
        headers={"Retry-After": "30"},
    )


#: Live requests that may wait at once, and how long. Each client has one
#: under way at a time.
_MAX_LIVE_WAITING = 3
_LIVE_WAIT_S = 5.0

_PLAN_GATE = _PlanGate(slots=1, max_waiting=4, wait_s=600.0)


@contextmanager
def _turn(
    gate: _PlanGate,
    timings: Timings,
    gone: Callable[[], bool] | None = None,
    live: bool = False,
) -> Iterator[None]:
    t0 = time.monotonic()
    with gate.slot(gone, live):
        timings.record("plan_queue", t0, "waited for an earlier /plan to finish")
        yield


#: A plan that took longer than this gets its heap trimmed afterwards (the
#: trim walks every arena: tens of ms on a big heap, noise next to it).
_TRIM_AFTER_PLAN_S = 3.0


@router.post("/prepare")
def prepare(
    body: PrepareRequest,
    ocharts: OchartsService = Depends(get_ocharts),
    signalk: SignalKService = Depends(get_signalk),
    runtime: Runtime = Depends(get_runtime),
) -> PrepareResponse:
    """Get ready for a route that is about to be asked for: opens the mesh and works
    out where this boat can go on it, which the first route would otherwise wait for
    (seconds).
    """
    cfg = runtime.config.get().routing
    # Without a position, only a map that can be opened whole: do not guess.
    around = [] if body.at is None else [Point(body.at.lat, body.at.lon)]
    config = runtime.config.get()
    draft_m = boat_draft(None, signalk, cfg)
    cfg = for_draft(cfg, draft_m)
    autobuild = cast(RoutingRuntime, runtime.feature("routing")).autobuild
    with autobuild.route_activity(ocharts), _PLAN_GATE.slot():
        t0 = time.monotonic()
        try:
            depth_m = draft_m + cfg.under_keel_margin_m
            squares = prepare_mesh(ocharts, depth_m, cfg, config.data_root, around)
        except MeshUnavailable as e:
            log.info("routing: mesh not made ready: %s", e)
            return PrepareResponse(ready=False)
        log.info("routing: %d squares ready in %.2fs", len(squares[0]), time.monotonic() - t0)
    return PrepareResponse(ready=True)


#: What `/plan` streams as. The server's compression leaves this type alone;
#: it would hold small pieces back.
_EVENT_STREAM = "text/event-stream"


class _Pieces(Progress):
    """A plan's progress as server-sent events. It stops when nobody listens
    any more."""

    def __init__(self) -> None:
        self._hung_up = threading.Event()
        self._put: Callable[[dict | None], None] = lambda piece: None

    def gone(self) -> bool:
        return self._hung_up.is_set()

    def ways(self, ways: list[tuple[list[tuple[float, float]], bool]]) -> None:
        def wire(points, checked) -> dict:
            waypoints = [{"lat": lat, "lon": lon} for lon, lat in points]
            return {"waypoints": waypoints, "checked": checked}

        self._put({"kind": "ways", "ways": [wire(*w) for w in ways]})

    def stream(self, plan: Callable[[], PlanResponse]) -> StreamingResponse:
        """`plan`'s progress, then its answer or why there is none."""

        def run() -> None:
            try:
                last = {"kind": "done", "plan": plan().model_dump(mode="json")}
            except Gone:
                last = None
            except HTTPException as e:
                last = {"kind": "error", "status": e.status_code, "detail": str(e.detail)}
            except Exception:  # noqa: BLE001 — too late for a 500: the stream has begun
                log.exception("routing: planning failed")
                last = {"kind": "error", "status": 500, "detail": "planning failed"}
            if last is not None:
                self._put(last)
            self._put(None)

        async def events() -> AsyncIterator[str]:
            loop = asyncio.get_running_loop()
            pieces: asyncio.Queue[dict | None] = asyncio.Queue()

            def put(piece: dict | None) -> None:
                if self._hung_up.is_set():
                    return
                try:
                    loop.call_soon_threadsafe(pieces.put_nowait, piece)
                except RuntimeError:  # the server stops
                    self._hung_up.set()

            self._put = put
            threading.Thread(target=run, name="route-plan", daemon=True).start()
            try:
                while (piece := await pieces.get()) is not None:
                    yield f"data: {json.dumps(piece)}\n\n"
            finally:
                # Cancelled here when the client hangs up.
                self._hung_up.set()
                _PLAN_GATE.wake()

        return StreamingResponse(
            events(), media_type=_EVENT_STREAM, headers={"Cache-Control": "no-store"}
        )


@router.post("/plan", response_model=PlanResponse)
def plan_route(
    body: PlanRequest,
    request: Request,
    ocharts: OchartsService = Depends(get_ocharts),
    signalk: SignalKService = Depends(get_signalk),
    runtime: Runtime = Depends(get_runtime),
) -> PlanResponse | StreamingResponse:
    """A hazard-avoiding route from ``from`` to ``to``. Always returns something to
    draw: ``approximate_legs`` and ``warnings`` say what was not checked.

    Asked for as ``text/event-stream`` (``Accept``) it tells how it gets on, one
    JSON object per event: ``{"kind": "ways", "ways": [{"waypoints", "checked"}]}``
    (the ways so far, the likely best first; one not checked may cross anything;
    none: forget the last ones), and last ``{"kind": "done", "plan"}`` or ``{"kind":
    "error", "status", "detail"}``.
    """
    a = Point(body.from_.lat, body.from_.lon)
    b = Point(body.to.lat, body.to.lon)
    if _EVENT_STREAM in request.headers.get("accept", ""):
        pieces = _Pieces()
        return pieces.stream(lambda: _answer(body, a, b, ocharts, signalk, runtime, pieces))
    return _answer(body, a, b, ocharts, signalk, runtime, Progress())


def _answer(
    body: PlanRequest,
    a: Point,
    b: Point,
    ocharts: OchartsService,
    signalk: SignalKService,
    runtime: Runtime,
    progress: Progress,
) -> PlanResponse:
    """One `/plan`, when its turn comes."""
    cfg = runtime.config.get().routing
    if body.mast_m is not None:
        cfg = cfg.model_copy(update={"air_draft_m": body.mast_m})

    draft_m = boat_draft(body.draft_m, signalk, cfg)
    cfg = for_draft(cfg, draft_m)

    # Several live ones a second would flood the log.
    timings = Timings(logging.DEBUG if body.live else logging.INFO)
    t_total = time.monotonic()
    autobuild = cast(RoutingRuntime, runtime.feature("routing")).autobuild
    with autobuild.route_activity(ocharts) as activity:
        t_plan = time.monotonic()
        rss_before = rss_bytes()
        try:
            data_root = runtime.config.get().data_root
            sail, without = None, None
            if body.depart_s is not None and not body.live:
                try:
                    sail = sailing(runtime.config.get(), cfg, a, b, body.depart_s, body.speed_kn)
                except NoForecast as e:
                    without = str(e)
            with _turn(_PLAN_GATE, timings, progress.gone, live=body.live):
                t_plan = time.monotonic()
                response = _plan(
                    ocharts, a, b, draft_m, cfg, data_root, timings, progress,
                    live=body.live, sail=sail, speed_kn=body.speed_kn,
                )  # fmt: skip
            activity.unanswered = response.live_unavailable and not body.live
            if without is not None:
                response.no_wind = without
                response.warnings.insert(0, f"planned without the wind: {without}")
        finally:
            # A plan's heap stays with glibc until trimmed: up to a few GB. The rise
            # before the trim is the plan's high-water mark, which a map build must
            # leave the server (`memguard.ServerReserve`).
            if time.monotonic() - t_plan > _TRIM_AFTER_PLAN_S:
                SERVER_RESERVE.note_route(rss_before, rss_bytes())
                trim_heap("route plan")
        if not body.live:
            _say_why(response, ocharts, draft_m + cfg.under_keel_margin_m, cfg, data_root, timings)
    response.need_m = draft_m + cfg.under_keel_margin_m
    response.mast_m = cfg.air_draft_m
    timings.record("total", t_total, f"draft {draft_m:.1f}m")
    if body.debug:
        response.timings = timings.as_wire()
    return response


def _say_why(
    response: PlanResponse,
    ocharts: OchartsService,
    need_m: float,
    cfg: RoutingConfig,
    data_root: Path,
    timings: Timings,
) -> None:
    """Fill in ``check_reasons``. The route is as good without them."""
    t0 = time.monotonic()
    for way in (response, *response.alternatives):
        if not any(way.check_manually_legs):
            continue
        line = [(p.lon, p.lat) for p in way.waypoints]
        try:
            found = check_reasons(
                ocharts, line, way.check_manually_legs, need_m, cfg, data_root, timings
            )
        except Exception:
            log.warning("routing: cannot say why legs need checking", exc_info=True)
            return
        way.check_reasons = [
            CheckReasonInfo(
                leg=r.leg,
                what=cast(Any, r.what),
                least_m=r.least_m,
                most_m=r.most_m,
                at=LatLon(lat=r.at[1], lon=r.at[0]),
            )
            for r in found
        ]
        timings.record("check_reasons", t0, f"{len(found)} found")


#: What a harbour approach is, metres: 0.3 nm.
_APPROACH_M = 0.3 * _METRES_PER_NM


@router.post("/profile")
def profile(
    body: ProfileRequest,
    ocharts: OchartsService = Depends(get_ocharts),
    signalk: SignalKService = Depends(get_signalk),
    runtime: Runtime = Depends(get_runtime),
) -> ProfileResponse:
    """The least charted depth along a line, and the depth at its end: for
    people to read, not a check (that is `/verify`)."""
    config = runtime.config.get()
    cfg = config.routing
    draft_m = boat_draft(body.draft_m, signalk, cfg)
    cfg = for_draft(cfg, draft_m)
    need_m = draft_m + cfg.under_keel_margin_m
    points = [Point(p.lat, p.lon) for p in body.points]
    autobuild = cast(RoutingRuntime, runtime.feature("routing")).autobuild
    with autobuild.route_activity(ocharts):
        found = depth_profile(
            ocharts, points, _APPROACH_M, need_m, cfg, config.data_root, _PLAN_GATE.slot
        )
    if found is None:
        return ProfileResponse(need_m=need_m)
    lowest, highest = found.end_depth_m or (None, None)
    least = None
    if found.least is not None:
        depth_m, (lon, lat) = found.least
        least = ProfileDepth(depth_m=depth_m, at=LatLon(lat=lat, lon=lon))
    return ProfileResponse(
        least=least,
        blocked=None if found.blocked is None else LatLon(lat=found.blocked[1], lon=found.blocked[0]),
        unknown=found.unknown,
        end_depth_m=lowest,
        end_depth_max_m=highest,
        land=found.end_on_land,
        need_m=need_m,
    )


#: So many departures at a time, for a route asked for meanwhile to go in between.
_LEAVING_AT_ONCE = 4


@router.post("/leaving")
def leaving(
    body: LeavingRequest,
    ocharts: OchartsService = Depends(get_ocharts),
    signalk: SignalKService = Depends(get_signalk),
    runtime: Runtime = Depends(get_runtime),
) -> LeavingResponse:
    """The same ways (``SailingInfo.course``) by the wind when leaving at other times:
    for choosing when."""
    config = runtime.config.get()
    cfg = config.routing
    if body.mast_m is not None:
        cfg = cfg.model_copy(update={"air_draft_m": body.mast_m})
    draft_m = boat_draft(body.draft_m, signalk, cfg)
    cfg = for_draft(cfg, draft_m)
    need_m = draft_m + cfg.under_keel_margin_m
    courses = [[(p.lon, p.lat) for p in leg.course.points] for leg in body.legs]
    a, b = (Point(lat, lon) for lon, lat in (courses[0][0], courses[-1][-1]))
    out: list[LeavingTime | None] = [None] * len(body.departs_s)
    sail, why = None, None
    for depart in body.departs_s:
        try:
            sail = sailing(config, cfg, a, b, depart, body.speed_kn)
            break
        except NoForecast as e:
            why = str(e)
    if sail is None:
        return LeavingResponse(times=out, no_wind=why)
    within = [i for i, t in enumerate(body.departs_s) if sail.since <= t < sail.until]
    autobuild = cast(RoutingRuntime, runtime.feature("routing")).autobuild
    with autobuild.route_activity(ocharts):
        for first in range(0, len(within), _LEAVING_AT_ONCE):
            some = within[first : first + _LEAVING_AT_ONCE]
            worst: list[Most | None] = [None] * len(some)
            sums = [LeavingTime(depart_s=body.departs_s[i], seconds=0, engine_s=0, tacks=0) for i in some]
            for leg, course in zip(body.legs, courses):
                try:
                    with _PLAN_GATE.slot():
                        found = leaving_at(
                            ocharts, course, leg.course.relaxed,
                            [s.depart_s + s.seconds for s in sums],
                            sail, body.careful, need_m, cfg, config.data_root,
                        )
                except MeshUnavailable as e:
                    return LeavingResponse(times=out, no_wind=str(e))
                if found is None:
                    return LeavingResponse(times=out, no_wind="this boat cannot sail that way")
                for k, (s, (seconds, engine_s, tacks, most)) in enumerate(zip(sums, found)):
                    s.seconds += seconds + leg.course.ends_s + leg.stay_s
                    s.engine_s += engine_s + leg.course.ends_s
                    s.tacks += tacks
                    if most is not None:
                        worst[k] = Most(*most).also(worst[k])
            for i, s, most in zip(some, sums, worst):
                out[i] = s.model_copy(update=_most_info(most))
    return LeavingResponse(times=out)


class PolarRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str = Field(min_length=1, max_length=200)
    #: A polar file as it is (:mod:`.polar`).
    text: str = Field(min_length=1, max_length=300_000)


class PolarResponse(BaseModel):
    polar: Polar
    #: It is the server's own, not the boat's.
    standard: bool
    #: Per cent of a file just read that was empty and filled in.
    filled_pct: int = 0


@router.get("/polar")
def get_polar(runtime: Runtime = Depends(get_runtime)) -> PolarResponse:
    """The speeds under sail that routes by the wind go by."""
    own = runtime.config.get().routing.sail_polar
    return PolarResponse(polar=own or STANDARD, standard=own is None)


@router.put("/polar")
def put_polar(body: PolarRequest, runtime: Runtime = Depends(get_runtime)) -> PolarResponse:
    """Use the polar in this file from now on."""
    try:
        polar, filled = read_polar(body.text, body.name)
    except BadPolar as e:
        raise HTTPException(422, str(e)) from e
    runtime.patch_config({"routing": {"sail_polar": polar.model_dump()}})
    return PolarResponse(polar=polar, standard=False, filled_pct=filled)


@router.delete("/polar")
def delete_polar(runtime: Runtime = Depends(get_runtime)) -> PolarResponse:
    """Back to the server's own."""
    runtime.patch_config({"routing": {"sail_polar": None}})
    return PolarResponse(polar=STANDARD, standard=True)


@router.get("/forecast")
def forecast_grid(
    west: float = Query(ge=-360, le=360),
    south: float = Query(ge=-90, le=90),
    east: float = Query(ge=-360, le=720),
    north: float = Query(ge=-90, le=90),
    runtime: Runtime = Depends(get_runtime),
) -> ForecastResponse:
    """The weather forecast for a box, to be shown along a route and round it."""
    if west >= east or south >= north:
        raise HTTPException(422, "not a box")
    try:
        found = forecast(runtime.config.get(), west, south, east, north)
    except NoForecast as e:
        return ForecastResponse(no_wind=str(e))
    return ForecastResponse(forecast=ForecastGrid(**found))


@router.post("/verify")
def verify_route(
    body: VerifyRequest,
    ocharts: OchartsService = Depends(get_ocharts),
    signalk: SignalKService = Depends(get_signalk),
    runtime: Runtime = Depends(get_runtime),
) -> VerifyResponse:
    """Check every leg of ``waypoints``, exactly as given, against charted danger at
    this draft: land, too shallow water, obstructions, prohibited areas and, with an
    air draft set, bridges. Nothing is routed or simplified. Traffic lanes, fairways
    and buoyage are not checked; ``warnings`` says so.
    """
    cfg = runtime.config.get().routing

    draft_m = boat_draft(body.draft_m, signalk, cfg)
    cfg = for_draft(cfg, draft_m)
    safety_depth_m = draft_m + cfg.under_keel_margin_m

    waypoints = [(p.lon, p.lat) for p in body.waypoints]
    bbox = _bbox_around_chain(waypoints)
    indexes = hazard_indexes_for_bbox(
        ocharts, bbox, safety_depth_m, _HARD_LATERAL_FLOOR_M, air_draft_m=cfg.air_draft_m
    )

    flagged_legs = chartcore.verify_route(waypoints, indexes)
    reasons = _verify_reasons(waypoints, flagged_legs, indexes, draft_m, cfg)

    # UNSARE and an openable bridge are soft preferences, not hard hazards: checked
    # separately, only to flag "check manually", never folded into
    # `flagged_legs`/`safe`.
    check_manually_indexes = check_manually_indexes_for_bbox(ocharts, bbox, cfg.air_draft_m)
    check_manually_legs = chartcore.verify_route(waypoints, check_manually_indexes)

    return VerifyResponse(
        flagged_legs=flagged_legs,
        check_manually_legs=check_manually_legs,
        safe=not any(flagged_legs),
        reasons=reasons,
        warnings=[_NO_RULES_WARNING],
    )


# -- the routing map: build trigger and status ------------
#
# Started from POST /mivnav/build, or by the idle-time auto-build
# (`mivnav.features.routing.autobuild`). It runs in a child process under memory
# checks (`mivnav.features.routing.artifact_build`).
#
# One job at a time, no job ids: POST starts, GET polls, POST cancel. A second build
# while one runs is refused with 409.


def get_mivnav_build_runner(runtime: Runtime = Depends(get_runtime)) -> MivnavBuildRunner:
    """The one background map build runner, cast to this feature's concrete
    runtime type (``Runtime.feature`` is untyped).
    """
    return cast(RoutingRuntime, runtime.feature("routing")).artifact_build_runner()


class MivnavBuildRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    chart_set_id: str | None = Field(
        default=None,
        description=(
            "Which installed o-charts set to put on the routing map. May be "
            "omitted only when exactly one set is installed; with several, "
            "naming one is required — building the wrong one costs minutes of "
            "Pi CPU and leaves the one you wanted still unbuilt."
        ),
    )


@router.post("/mivnav/build")
def build_mivnav_artifact(
    body: MivnavBuildRequest | None = None,
    ocharts: OchartsService = Depends(get_ocharts),
    runner: MivnavBuildRunner = Depends(get_mivnav_build_runner),
) -> dict:
    """Start putting one chart set on the routing map, in the background, and
    return the job status immediately. Takes minutes of CPU; poll ``GET
    /routing/mivnav/build``.

    409 for an unknown or ambiguous chart set, a set with no readable cells, or a
    build already running; 422 for an invalid chart-set id.
    """
    try:
        runner.build(ocharts, (body.chart_set_id if body else None))
    except UnusableChartSetId as e:
        raise HTTPException(status_code=422, detail=str(e)) from e
    except MivnavBuildError as e:
        raise HTTPException(status_code=409, detail=str(e)) from e
    return runner.status()


@router.get("/mivnav/build")
def mivnav_build_status(
    runner: MivnavBuildRunner = Depends(get_mivnav_build_runner),
) -> dict:
    """The current (or most recent) build's status, as ``POST
    /routing/mivnav/build`` returns it.

    ``state`` is ``idle`` before the first build of this process, ``fetch``/``bake``
    while running, ``done``, or ``error`` (with ``error`` text; ``"cancelled"`` for
    a cancelled one).
    """
    return runner.status()


@router.post("/mivnav/build/cancel")
def cancel_mivnav_build(
    runner: MivnavBuildRunner = Depends(get_mivnav_build_runner),
) -> dict:
    """Stop a running build at once; nothing is published. 409 when none is running.
    The job settles to ``state: "error"``, ``error: "cancelled"``.
    """
    if not runner.cancel():
        raise HTTPException(status_code=409, detail="no build is running")
    return runner.status()


@router.get("/mivnav/artifacts")
def list_mivnav_artifacts(
    ocharts: OchartsService = Depends(get_ocharts),
    runtime: Runtime = Depends(get_runtime),
) -> dict:
    """One entry per installed chart set: whether its part of the routing map
    exists, whether it may be used right now, and if not, why. ``reason`` names the
    stale part; ``kind`` is the same machine-readable
    (``missing``/``unreadable``/``locked``/``chart_set``/``sequence``/``versions``,
    or ``null`` when usable).
    """
    config = runtime.config.get()
    routing_rt = cast(RoutingRuntime, runtime.feature("routing"))
    routing_rt.autobuild.saw_service(ocharts)
    out = []
    for set_id, cs in sorted(ocharts.sets().items()):
        try:
            status = mivnav_artifact_status(
                config.data_root, set_id, cs.sequence, ocharts=ocharts
            )
        except UnusableChartSetId as e:
            # The o-charts store skips such directories. Reported, not raised, so
            # one odd set cannot blank the whole listing.
            status = {
                "chart_set_id": set_id,
                "present": False,
                "usable": False,
                "kind": "unreadable",
                "reason": str(e),
            }
        status["cells"] = len(cs.cells)
        out.append(status)
    return {"artifacts": out, "auto_build": routing_rt.autobuild.status()}


def _cache_dirs(config: Config) -> tuple[CacheDir, ...]:
    # The routing map's files live under `data_root` (Settings →
    # Storage lists them as their own group, not under "Caches & logs").
    return (CacheDir("Routing map", mivnav_artifact_dir(config.data_root)),)


FEATURE: Feature[RoutingRuntime] = Feature(
    id="routing",
    routers=(router,),
    build_runtime=build_routing_runtime,
    data_provider=routing_data_provider,
    # Refuse a chart-config/`data_root` PATCH while a map build is decoding:
    # it would close the `OchartsService` the build decodes through, and move where
    # it is about to publish.
    guard=routing_guard,
    cache_dirs=_cache_dirs,
    # The idle-time auto-build scheduler runs from server start.
    startup=start_routing,
)
