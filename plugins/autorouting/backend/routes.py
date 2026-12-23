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
    POST /routing/mivnav/build       build one chart set's precomputed
                                     `.mivnav` routing graph (background
                                     job in a child process; also
                                     started automatically when idle)
    GET  /routing/mivnav/build       poll that job
    POST /routing/mivnav/build/cancel
    GET  /routing/mivnav/artifacts   which chart sets have a usable
                                     graph, and why the others do not

**Two routers**, picked by ``RoutingConfig.engine``. The mesh router
(``_plan_via_mesh``, :mod:`.mesh_plan`) searches a precomputed triangle
mesh and checks the result against the current charts; whatever it cannot
answer goes to the standard one, with a warning saying why.

**How the standard router finds a route** (``_plan_via_mivnav``):

1. The draft-aware fine search (``chartcore.mivnav_route``, which runs
   ``chartcore::routing::artifact`` underneath) over every chart cell
   along the straight line. A long direct route gets its turns and both
   ends re-searched over short fine windows (``_relax_joints``).
2. When that finds nothing (land in the way past the fine search's
   corridor cap), the chart set's precomputed ``.mivnav`` portal graph
   gives a coarse corridor around the obstruction
   (``_plan_via_mivnav_coarse``) and the fine search is re-run leg by
   leg along it (``_stitch_mivnav_coarse_route``), joints smoothed the
   same way.
3. Otherwise a straight line with a warning naming which step failed.

Every response carries at least ``[from, to]``, so a caller can always
draw something, and never a silent "this wasn't checked":
``approximate_legs``/``check_manually_legs`` flag the legs to draw
differently, and ``warnings`` says why.

**Watching a request work**: every call logs a step-by-step timing
breakdown at INFO (``hazards.Timings``) to the console and
``routing.log``. Pass ``{"debug": true}`` to get the same breakdown, plus
the failed-leg debug grids and the coarse corridor, back on the wire.

Settings are ``mivnav_plugin_autorouting.config.RoutingConfig``, read live
per request. The boat's draft comes from SignalK when the request omits
it.
"""

from __future__ import annotations

import asyncio
import json
import logging
import math
import os
import threading
import time
from collections.abc import AsyncIterator, Callable, Iterator
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal, cast

import chartcore
from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Request
from fastapi.responses import StreamingResponse
from mivnav_plugin_autorouting.artifact_build import MivnavBuildError, MivnavBuildRunner
from mivnav_plugin_autorouting.artifact_editions import previous_edition_artifact
from mivnav_plugin_autorouting.artifact_seal import KEYRING, artifact_access
from mivnav_plugin_autorouting.config import (
    RoutingConfig,
    autorouting_config,
    guard_config,
)
from mivnav_plugin_autorouting.geo import Point, haversine_m
from mivnav_plugin_autorouting.hazards import (
    _OVERVIEW_SCALE_MIN,
    StitchedRoute,
    Timings,
    _bbox_around,
    _candidate_cells,
    candidate_chart_sets_for_line,
    cells_for_line,
    check_manually_indexes_for_bbox,
    find_artifact_route,
    find_artifact_route_debug,
    find_mivnav_coarse_route,
    find_mivnav_route,
    flagged_run_index_spans,
    hazard_indexes_for_bbox,
    leg_debug_info,
    mivnav_diagnostics,
    point_in_any_hazard,
)
from mivnav_plugin_autorouting.memguard import SERVER_RESERVE
from mivnav_plugin_autorouting.mesh_plan import (
    check_reasons,
    SHALLOW,
    Gone,
    MeshRoute,
    MeshUnavailable,
    NoWay,
    NoWayThere,
    Progress,
    depth_profile,
    keep_prepared,
    plan_on_mesh,
    prepare_mesh,
    Squares,
)
from mivnav_plugin_autorouting.mivnav_artifact import (
    ENGINE_MESH,
    ENGINE_MIVNAV,
    TOPOLOGY_SOURCE_ARTIFACT,
    UnusableChartSetId,
)
from mivnav_plugin_autorouting.mivnav_artifact import (
    artifact_dir as mivnav_artifact_dir,
)
from mivnav_plugin_autorouting.mivnav_artifact import (
    artifact_path as mivnav_artifact_path,
)
from mivnav_plugin_autorouting.mivnav_artifact import (
    artifact_status as mivnav_artifact_status,
)
from mivnav_plugin_autorouting.provider import routing_data_provider
from mivnav_plugin_autorouting.runtime import (
    RoutingRuntime,
    build_routing_runtime,
    routing_guard,
    start_routing,
)
from pydantic import BaseModel, ConfigDict, Field

from mivnav.api.charts import OchartsService, get_ocharts
from mivnav.api.deps import Runtime, get_runtime, get_signalk
from mivnav.config import ConfigError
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


def _depth_band_warnings(route: Any) -> list[str]:
    return [_DEPTH_BAND_WARNING] if getattr(route, "crosses_depth_band", False) else []


#: Standing caveat on every planned route.
_MIVNAV_WARNING = (
    "computed automatically from the installed charts: it checks charted "
    "obstructions, depth and survey quality, but models no traffic-lane "
    "direction or lock/bridge opening schedule — verify manually before "
    "following"
)

#: Prepended to a route stitched along the coarse portal-graph corridor
#: (`_stitch_mivnav_coarse_route`) — reached only when the direct fine
#: search found no path.
_MIVNAV_COARSE_WARNING = (
    "the fine search found no direct route, so this route follows the "
    "precomputed portal-graph corridor with the draft-aware fine search "
    "re-run leg by leg along it — an automatic long detour: individual legs "
    "are verified against charted land and depth, but the overall path is "
    "NOT checked for lock/bridge/cable clearance. Verify manually before "
    "following"
)

#: Metres. The `.mivnav` band `_plan_via_mivnav_coarse` asks for a GUIDE
#: route at when the graph has none at the real draft — the shallowest
#: rung of `chartcore::mivnav::BAND_LADDER_M`. Guide only: the stitched
#: legs are always fine-searched at the real required depth.
_MIVNAV_GUIDE_BAND_M = 1.0

#: Metres. Endpoint grace for the COARSE portal-graph search only —
#: larger than `RoutingConfig.artifact_endpoint_grace_radius_m` because
#: the coarse guide's start/end only have to REACH the portal network; the
#: per-leg fine search does the precise endpoint work from the real
#: `a`/`b`. A few km, not tens: on the sparse national DK graph a bigger
#: grace snaps an endpoint so far that the first/last stitched leg is too
#: long for the fine search to follow.
_MIVNAV_COARSE_GRACE_M = 5_000.0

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
    #: Metres. Omit to fall back to SignalK's own reported draft, and
    #: failing that, ``RoutingConfig.default_draft_m`` — see that field's
    #: docstring for why the fallback is conservative, not accurate.
    draft_m: float | None = Field(default=None, gt=0)
    #: Metres the mast stands above the water, for this route; 0: do not look
    #: at bridges. Omit for ``RoutingConfig.air_draft_m``.
    mast_m: float | None = Field(default=None, ge=0, le=200)
    #: The route is being dragged about: only the mesh router, only the best
    #: way, and an answer soon. It ends in ``PlanResponse.no_way`` or
    #: ``live_unavailable`` where the full request would ask the standard
    #: router. Ask for it as an event stream: only there is it noticed that
    #: the client hung up.
    live: bool = False
    #: Include ``PlanResponse.timings`` on the wire. The breakdown is
    #: BUILT and LOGGED either way (see ``hazards.Timings`` — the point is
    #: to watch a request work in ``just dev``'s own console), so this
    #: only controls whether it also comes back in the response; false by
    #: default so a normal caller's payload stays exactly as small as it
    #: was before this existed.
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


class PlanAlternative(BaseModel):
    """Another way there, different in kind and close to the best. Its
    fields mean what :class:`PlanResponse`'s do."""

    waypoints: list[LatLon]
    distance_nm: float
    warnings: list[str]
    approximate_legs: list[bool]
    check_manually_legs: list[bool]
    check_reasons: list[CheckReasonInfo] = Field(default_factory=list)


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
    #: the recommended one. Only the mesh router gives any.
    alternatives: list[PlanAlternative] = Field(default_factory=list)
    #: Present only when ``PlanRequest.debug`` was set — one entry per
    #: step (``{"step": ..., "ms": ..., "detail": ...}``), in the order
    #: they ran. See ``hazards.Timings``.
    timings: list[dict] | None = None
    #: Present only when ``PlanRequest.debug`` was set: the direct search's
    #: ``{"bbox", "hazard_rings", "mivnav": mivnav_diagnostics}``, or one
    #: ``find_artifact_route_debug`` bundle per fine-search leg that
    #: failed (the route-test overlay draws these).
    debug_legs: list[dict] | None = None
    #: Present only when ``PlanRequest.debug`` was set AND the route was
    #: stitched along the coarse portal graph: that corridor, as
    #: ``[lon, lat]`` pairs, before the fine search refined it — so an odd
    #: bend can be told apart as the guide's or the fine search's.
    debug_coarse_waypoints: list[list[float]] | None = None
    #: The OLDER chart-set edition whose `.mivnav` served as the topology
    #: guide, because the current edition has none yet (it is built in
    #: the background); `None` otherwise. The route itself is searched
    #: over the current charts either way; a warning says the same.
    previous_edition_topology: str | None = None
    #: The router that made this route: ``"mivnav"`` (standard) or
    #: ``"mesh"``. The standard one also answers what the mesh router cannot
    #: (a warning then says why).
    engine: str = ENGINE_MIVNAV
    #: What was planned for: draft and under-keel margin, and the mast height
    #: (0: bridges were not looked at).
    need_m: float = 0.0
    mast_m: float = 0.0
    #: Set when the boat cannot get to an end. There may still be a route to
    #: the nearest water: then not all of ``approximate_legs`` are true.
    no_way: NoWayInfo | None = None
    #: A ``live`` request the mesh router has no answer to: no mesh here, or
    #: it takes a full request to tell. The line is straight and unchecked.
    live_unavailable: bool = False
    #: The chart set `(id, sequence)` whose mesh this came from. Not sent.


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
    #: At least 2 — one leg minimum. `LatLon` objects, same wire shape as
    #: every other request on this router (chartcore's own `(lon, lat)`
    #: tuple convention stays internal).
    waypoints: list[LatLon] = Field(min_length=2)
    #: Same fallback chain as `PlanRequest.draft_m` — omit to use
    #: SignalK's own reported draft, then `RoutingConfig.default_draft_m`.
    draft_m: float | None = Field(default=None, gt=0)


class VerifyResponse(BaseModel):
    #: One entry per leg (`len(waypoints) - 1`), in the SAME order as
    #: `VerifyRequest.waypoints` — nothing here is ever dropped, added, or
    #: reordered (contrast `PlanResponse.waypoints`, which can differ from
    #: what was asked for). `True` where that EXACT leg crosses charted
    #: danger at this draft/margin: an exact geometry check
    #: (`chartcore.verify_route`), never a raster-resolution approximation
    #: the way `PlanResponse.approximate_legs` sometimes is — nothing here
    #: was ever searched or simplified, so `True` is a confirmed hazard
    #: crossing, not a hedge. See `_verify_reason`'s own docs.
    flagged_legs: list[bool]
    #: One entry per leg, same shape/order as `flagged_legs`: `True` where
    #: that EXACT leg needs a human's own judgement — crosses charted
    #: `UNSARE` (unsurveyed area) water, OR crosses a `BRIDGE` this boat
    #: can't clear closed but that can mechanically open. Purely
    #: informational — both are soft preferences now, not hard hazards
    #: (see `chartcore::routing::hazards`' own module-doc notes), so this
    #: never affects `safe` below. "Check this stretch manually", not a
    #: failure.
    check_manually_legs: list[bool]
    #: `True` iff no leg was flagged — the whole answer in one field for a
    #: caller that only wants a pass/fail.
    safe: bool
    #: One human reason per contiguous RUN of `True` in `flagged_legs`
    #: (`flagged_run_index_spans`) — see `_verify_reason`'s own docs for
    #: why this wording is deliberately NOT `PlanResponse`'s own
    #: `_unreachable_reason`/`_midroute_reason` text.
    reasons: list[str]
    #: Same standing caveat `/plan` always appends (`_NO_RULES_WARNING`)
    #: — traffic-lane crossing angle and buoyage side are never checked
    #: here either (this endpoint builds no TSS/fairway/buoyage index at
    #: all, only the hard hazard union).
    warnings: list[str]


def _draft_from_signalk(signalk: SignalKService) -> float | None:
    """The boat's own draft, if SignalK has a fix and a reported value —
    ``design.draft.current``/``design.draft.maximum`` collapsed to one
    ``draftM`` on the wire (``mivnav.signalk.model``). ``None`` on no fix,
    SignalK disabled, or no draft ever reported — a caller falls back to
    ``RoutingConfig.default_draft_m``, never treats this as "shallow
    enough"."""
    own = signalk.snapshot().get("self") or {}
    draft = own.get("draftM")
    return float(draft) if isinstance(draft, (int, float)) else None


def _verify_reason(
    i: int,
    j: int,
    waypoints: list[tuple[float, float]],
    indexes: list,
    draft_m: float,
    cfg: RoutingConfig,
) -> str:
    """One human reason the run of user-drawn legs `[i, j)` is flagged for
    `/verify` — deliberately NOT `_unreachable_reason`/`_midroute_reason`'s
    own wording (`/plan`'s reasons). Both of those say things true only of
    a SEARCHED route — "...routed as close as possible, then a straight
    line for the rest", "...could not be exactly verified at this route's
    grid resolution" — and both are actively FALSE for `/verify`: nothing
    here was ever auto-routed, rasterized, or simplified, so a flagged run
    is a confirmed exact-geometry hazard crossing, not a hedge about a
    search's own limits. This is the resolution the design snag surfaced
    live: `flagged_run_index_spans` is the one piece of logic actually
    worth sharing with `_approximate_warnings` (both just walk runs of
    `True`); the TEXT itself has to differ because what a flagged run
    MEANS differs between the two endpoints.

    Checks each of the run's own two boundary waypoints for sitting
    INSIDE charted danger first (`point_in_any_hazard`, the same signal
    `_unreachable_reason` uses) — worth calling out specifically since it
    names exactly which waypoint to move, not just which stretch to
    re-examine. Falls back to a plain "this leg/these legs cross charted
    danger" otherwise."""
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
    """One `_verify_reason` per contiguous run of `True` in `flagged_legs`
    — the SAME run-walk `_approximate_warnings` uses (`flagged_run_index_
    spans`), paired with `/verify`'s own reason text instead of `/plan`'s.
    """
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


def _artifact_approximate_reason(start: Point, end: Point) -> str:
    """One human reason a run of fine-search legs came back flagged in
    `approximate_legs`: the exact verifier could not confirm that stretch
    clear of the hard-constraint union at the resolution it was searched
    at."""
    return (
        f"the stretch between {start.lat:.4f}, {start.lon:.4f} and {end.lat:.4f}, {end.lon:.4f} "
        "could not be exactly verified against the charted hazards — check it manually before "
        "following"
    )


def _artifact_snap_reason(label: str, requested: Point, used: Point, snap_m: float) -> str:
    """One human reason a route does not start (or end) where it was asked
    to: endpoint snapping to the grid, or endpoint grace moving a blocked
    endpoint to the nearest navigable point. Only emitted when the move is
    bigger than the grid's cell size — a sub-cell move is just snapping."""
    return (
        f"the {label} was moved {snap_m:.0f}m, from {requested.lat:.4f}, {requested.lon:.4f} to "
        f"{used.lat:.4f}, {used.lon:.4f} — the requested point is not itself navigable at this "
        "draft/margin, or falls outside the searched grid"
    )


def _corridor_chart_sets(
    ocharts: OchartsService, a: Point, b: Point
) -> list[tuple[str, int, int, int, int]]:
    """`(set_id, sequence, candidate cell count, finest scale, cells finer
    than overview)` per installed set contributing a candidate cell to
    `a`→`b`, most cells first. `candidate_chart_sets_for_line` plus each
    set's finest scale, over the same corridor and the same header-only
    selection."""
    by_set: dict[str, tuple[int, int, int, int]] = {}
    for cs, cell in _candidate_cells(ocharts, _bbox_around(a, b)):
        seq, n, finest, fine = by_set.get(cs.id, (cs.sequence, 0, cell.scale, 0))
        by_set[cs.id] = (
            seq,
            n + 1,
            min(finest, cell.scale),
            fine + (cell.scale < _OVERVIEW_SCALE_MIN),
        )
    return sorted(
        (
            (set_id, seq, n, finest, fine)
            for set_id, (seq, n, finest, fine) in by_set.items()
        ),
        key=lambda t: (-t[2], t[0]),
    )


#: The `Timings` step naming the dominant set's `.mivnav` picked for a
#: corridor several sets chart, and the sets it does not cover.
_DOMINANT_SET_STEP = "mivnav_artifact_dominant"


def _mivnav_artifact_for_request(
    ocharts: OchartsService,
    a: Point,
    b: Point,
    data_root: Path,
    cfg: RoutingConfig,
    timings: Timings | None = None,
) -> tuple[Path | None, str | None, int, str | None]:
    """Which persisted `.mivnav` (if any) this request's topology layer
    may read: `(path, chart_set_id, sequence, reason_not_to)`.

    A `.mivnav` is built PER CHART SET, and the topology layer reads ONE.
    The artifact never decides the route, which is what makes it safe to
    read one set's when the corridor has cells of others:
    `chartcore.mivnav_route` runs the fine search over ALL of `cells`
    (every set's) first and returns its waypoints; the artifact's
    topology only feeds diagnostics and the beam refinement, and a refined
    splice is re-verified against the draft-aware hard constraints of all
    of `cells` (`refine_fine_route`'s `build_query_constraints(models,
    ..)`). The coarse fallback uses its portal graph for guide points
    only, and fine-searches every leg over the current cells.

    "Charts the corridor" means contributes a cell finer than overview
    scale (`_OVERVIEW_SCALE_MIN`, the same line the land floor uses). A
    set whose only candidate cells are overview cells is ignored (a
    1:1,500,000 cell shared by both Norwegian sets touched every Danish
    corridor). When SEVERAL sets chart it (Øresund->Skagen: DK 159 cells,
    NOs 3, NOw 1), the dominant one's artifact is read — most fine cells
    in the corridor, ties to the finest scale — or, without one built
    (current or previous edition), the next set's that has. Rebuilding the
    topology from the request's cells instead cost 237 s and the
    service's whole memory headroom on the Pi, to improve diagnostics.
    Only when no charting set has an artifact does it rebuild
    (`(None, None, 0, reason)`). The sets the artifact lacks go on the
    `_DOMINANT_SET_STEP` timing (debug).

    Deliberately does NOT check the file's own staleness here — that is
    `chartcore.mivnav_route`'s job (`ArtifactReader::staleness`, §19, one
    open instead of two) and its answer is the one that reaches the wire.
    This only answers the question chartcore cannot: which chart set is
    this request even about.

    When that set has no `.mivnav` yet but an older edition of it has,
    the older one is returned with ITS identity
    (`_previous_edition_instead`)."""
    t0 = time.monotonic()
    sets = _corridor_chart_sets(ocharts, a, b)
    if not sets:
        return None, None, 0, "no installed chart set covers this route's corridor"
    charting = [s for s in sets if s[3] < _OVERVIEW_SCALE_MIN]
    if len(sets) == 1:
        chosen = sets[0]
    elif len(charting) == 1:
        chosen = charting[0]
        log.info(
            "routing: corridor uses %s's .mivnav; ignoring overview-only sets %s",
            chosen[0],
            ", ".join(s[0] for s in sets if s is not chosen),
        )
    elif not charting:
        named = ", ".join(f"{s[0]} ({s[2]} cells)" for s in sets)
        return (
            None,
            None,
            0,
            f"this route's corridor spans {len(sets)} chart sets ({named}) and none charts "
            f"it finer than 1:{_OVERVIEW_SCALE_MIN:,}; a .mivnav artifact covers one chart "
            "set, so the topology layer rebuilt the region from this request's own cells "
            "instead",
        )
    else:
        ranked = sorted(charting, key=lambda s: (-s[4], s[3], s[0]))
        reasons = []
        for s in ranked:
            path, set_id, sequence, reason = _set_artifact(
                ocharts, s[0], s[1], data_root, cfg, timings, must_exist=True
            )
            if path is None:
                reasons.append(f"{s[0]}: {reason}")
                continue
            others = ", ".join(
                f"{o[0]} ({o[4]} fine cells, finest 1:{o[3]:,})" for o in ranked if o is not s
            )
            note = (
                f"{len(ranked)} chart sets chart this corridor finer than "
                f"1:{_OVERVIEW_SCALE_MIN:,}; topology from {set_id}'s .mivnav ({s[4]} fine "
                f"cells), which lacks {others} — the fine search reads them all"
            )
            log.info("routing: %s", note)
            if timings is not None:
                timings.record(_DOMINANT_SET_STEP, t0, note)
            return path, set_id, sequence, None
        named = ", ".join(f"{s[0]} ({s[2]} cells)" for s in sets)
        return (
            None,
            None,
            0,
            f"this route's corridor spans {len(sets)} chart sets ({named}) and "
            f"{len(charting)} of them chart it finer than 1:{_OVERVIEW_SCALE_MIN:,}, none "
            f"with a .mivnav ({'; '.join(reasons)}), so the topology layer rebuilt the "
            "region from this request's own cells instead",
        )
    return _set_artifact(ocharts, chosen[0], chosen[1], data_root, cfg, timings)


def _set_artifact(
    ocharts: OchartsService,
    set_id: str,
    sequence: int,
    data_root: Path,
    cfg: RoutingConfig,
    timings: Timings | None,
    *,
    must_exist: bool = False,
) -> tuple[Path | None, str | None, int, str | None]:
    """`set_id`'s `.mivnav` as `_mivnav_artifact_for_request` returns it:
    its own, else the previous edition's. With `must_exist`, a set with
    neither is `(None, None, 0, reason)`; without, its own path is
    returned anyway (chartcore then rebuilds and says why)."""
    try:
        path = mivnav_artifact_path(data_root, set_id, cfg.artifact_catzoc_allowance_mode)
    except UnusableChartSetId as e:
        # Cannot happen through the o-charts store (it skips such
        # directories outright) — reported rather than raised because
        # nothing about a route request should fail on it.
        return None, None, 0, str(e)
    # At rest the artifact is sealed with the machine key; an o-charts
    # set's is not used at all without it (see `artifact_seal`).
    key, locked = artifact_access(ocharts, set_id, mivnav_artifact_dir(data_root))
    if locked is not None:
        return None, None, 0, locked
    previous = _previous_edition_instead(path, set_id, cfg, key, timings)
    if previous is not None:
        return (*previous, None)
    if must_exist:
        try:
            exists = path.exists()
        except OSError:
            exists = False
        if not exists:
            return None, None, 0, "none built"
    return path, set_id, sequence, None


#: The `Timings` step that says a previous edition's `.mivnav` was picked;
#: `plan_route` turns it into `previous_edition_topology` and a warning.
_PREVIOUS_EDITION_STEP = "mivnav_previous_edition"


def _previous_edition_instead(
    path: Path,
    set_id: str,
    cfg: RoutingConfig,
    key: bytes | None,
    timings: Timings | None,
) -> tuple[Path, str, int] | None:
    """`(path, older set id, its built sequence)` when `set_id` has no
    `.mivnav` at `path` but an older edition of the same family has one
    (`artifact_editions.previous_edition_artifact`). Passing the OLD
    identity is what lets chartcore's staleness check accept that file —
    explicitly, here, and only here. Safe because the artifact guides,
    never decides: the fine search runs over the current cells (see
    `artifact_editions`). Recorded as a `_PREVIOUS_EDITION_STEP` step."""
    if not cfg.artifact_previous_edition_fallback:
        return None
    try:
        if path.exists():
            return None
    except OSError:
        return None
    previous = previous_edition_artifact(
        path.parent, set_id, cfg.artifact_catzoc_allowance_mode, key
    )
    if previous is None:
        return None
    if timings is not None:
        timings.record(
            _PREVIOUS_EDITION_STEP,
            time.monotonic(),
            f"{set_id} has no .mivnav yet; topology guide from {previous.chart_set_id}",
        )
    return previous.path, previous.chart_set_id, previous.sequence


def _mivnav_stale_artifact_reason(path: Path, route) -> str | None:
    """The warning text for the one genuinely dangerous fallback: an
    artifact for this chart set EXISTS on disk and was not used.

    A missing artifact needs no warning — it is the documented default
    state of a boat that has never run a build. An artifact that is
    THERE and silently ignored is the other thing entirely, and it is
    exactly CLAUDE.md's `#TSSLPT-OVERSCALE` shape: someone ran a build,
    the build reported success, and every subsequent route quietly
    ignored its output because the charts moved underneath it. The only
    way that becomes visible is if something says so, so this does — with
    §19's own named component (schema/derivation/authority/band-ladder/
    resolution-policy, or the sequence/chart-set mismatch), never a bare
    "stale"."""
    if route.topology_source == TOPOLOGY_SOURCE_ARTIFACT:
        return None
    try:
        if not path.exists():
            return None
    except OSError:
        return None
    return (
        f"a precomputed .mivnav artifact exists for this chart set but was not used: "
        f"{route.topology_fallback_reason or 'unknown reason'} — the route itself is "
        "unaffected (the fine search decides it either way), but rebuild the artifact "
        "(POST /routing/mivnav/build) to get the precomputed topology back"
    )


def _mivnav_straight_line(
    a: Point,
    b: Point,
    cfg: RoutingConfig,
    warnings: list[str],
    debug_legs: list[dict] | None = None,
) -> "PlanResponse":
    """The one straight-line-with-a-warning shape every `_plan_via_mivnav`
    dead end returns: the usual causes first, then `warnings` (why the
    coarse detour did not help either). Always one approximate leg.
    `debug_legs` (only when the request asked for debug) carries
    per-failed-leg `find_artifact_route_debug` payloads for the route-test
    overlay."""
    no_path = (
        "found no path for this request — an endpoint in unsurveyed or "
        "uncharted water beyond the grace radius, an endpoint inside charted "
        "danger, or nothing navigable connecting them (CATZOC allowance "
        f"'{cfg.artifact_catzoc_allowance_mode}'; 'full' buffers every hazard "
        "by a kilometre on a chart carrying no M_QUAL survey-quality zones) — "
        "routed as a straight line instead"
    )
    return PlanResponse(
        waypoints=[LatLon(lat=a.lat, lon=a.lon), LatLon(lat=b.lat, lon=b.lon)],
        distance_nm=haversine_m(a, b) / _METRES_PER_NM,
        warnings=[no_path, *warnings],
        approximate_legs=[True],
        debug_legs=debug_legs or None,
    )


def _densify_lonlat(
    pts: list[tuple[float, float]], max_step_m: float
) -> list[tuple[float, float]]:
    """`pts` (`(lon, lat)`) with evenly spaced points inserted along every
    segment longer than `max_step_m`. A straightened corridor segment is
    clear on the baked grid end to end, so points on it do not bend the
    route; they only keep each fine-search leg within its budget."""
    out = pts[:1]
    for (lon0, lat0), (lon1, lat1) in zip(pts, pts[1:]):
        n = max(1, math.ceil(haversine_m(Point(lat0, lon0), Point(lat1, lon1)) / max_step_m))
        for k in range(1, n):
            f = k / n
            out.append((lon0 + (lon1 - lon0) * f, lat0 + (lat1 - lat0) * f))
        out.append((lon1, lat1))
    return out


def _stitch_mivnav_corridor(
    ocharts: OchartsService,
    coarse: "chartcore.MivnavCoarseRoute",
    required_depth_m: float,
    cfg: RoutingConfig,
    timings: Timings,
    collect_debug: bool,
) -> tuple[StitchedRoute | None, list[dict]]:
    """Stitch the fine search along `coarse`'s STRAIGHTENED corridor
    (`waypoints` — only the corners land or a hazard force; Livø
    Bredning used to come out as an L along two tile edges), falling back
    to the raw one (`raw_waypoints`, every portal crossing) when a
    straightened leg cannot be followed. A straightened corridor of just
    `[from, to]` is the straight line the caller's fine search already
    tried, so that goes straight to the raw corridor."""
    raw = list(getattr(coarse, "raw_waypoints", coarse.waypoints))
    straight = list(coarse.waypoints)
    debug_legs: list[dict] = []
    if len(straight) > 2 and straight != raw:
        stitched, debug_legs = _stitch_mivnav_coarse_route(
            ocharts,
            _densify_lonlat(straight, cfg.mivnav_leg_m / 2),
            required_depth_m,
            cfg,
            timings,
            collect_debug,
            max_leg_m=cfg.mivnav_leg_m,
        )
        if stitched is not None:
            timings.record(
                "mivnav_corridor",
                time.monotonic(),
                f"straightened corridor: {len(raw)} -> {len(straight)} points",
            )
            return stitched, debug_legs
        timings.record(
            "mivnav_corridor", time.monotonic(), "straightened corridor not followed; raw corridor"
        )
    stitched, raw_debug = _stitch_mivnav_coarse_route(
        ocharts,
        raw,
        required_depth_m,
        cfg,
        timings,
        collect_debug,
        max_leg_m=cfg.mivnav_leg_m,
    )
    return stitched, debug_legs + raw_debug


#: A direct fine search coarser than this gets `_relax_joints`' windows.
_DIRECT_FINE_CELL_M = 8.0

#: Fine searches `_relax_joints` runs at once. Each also parallelises its
#: own constraint build, so more than the Pi's four cores buys nothing.
_RELAX_WORKERS = min(4, os.cpu_count() or 1)


def _artifact_leg_kwargs(cfg: RoutingConfig, required_depth_m: float, timings: Timings) -> dict:
    """`find_artifact_route` keyword arguments for one fine-search leg or
    window at this config — shared by the stitcher and `_relax_joints`."""
    return dict(
        required_depth_m=required_depth_m,
        required_air_draft_m=cfg.air_draft_m,
        lateral_margin_m=cfg.lateral_margin_m,
        endpoint_grace_radius_m=cfg.artifact_endpoint_grace_radius_m,
        catzoc_allowance_mode=cfg.artifact_catzoc_allowance_mode,
        allow_restricted_entry=cfg.artifact_allow_restricted_entry,
        tss_avoidance_weight=cfg.tss_avoidance_weight,
        fairway_preference_weight=cfg.fairway_preference_weight,
        cable_avoidance_weight=cfg.cable_avoidance_weight,
        caution_area_avoidance_weight=cfg.caution_area_avoidance_weight,
        low_confidence_survey_avoidance_weight=cfg.low_confidence_survey_avoidance_weight,
        turn_cost_weight=cfg.turn_cost_weight,
        avoid_depth_below_m=cfg.avoid_depth_below_m,
        avoid_depth_weight=cfg.avoid_depth_weight,
        soft_prefer_depth_below_m=cfg.soft_prefer_depth_below_m,
        soft_prefer_depth_weight=cfg.soft_prefer_depth_weight,
        shallow_avoidance_radius_m=cfg.shallow_avoidance_radius_m,
        shallow_avoidance_weight=cfg.shallow_avoidance_weight,
        buoyage_avoidance_radius_m=cfg.buoyage_avoidance_radius_m,
        buoyage_avoidance_weight=cfg.buoyage_avoidance_weight,
        iala_region=cfg.iala_region,
        timings=timings,
    )


def _relax_joints(
    ocharts: OchartsService,
    waypoints: list[tuple[float, float]],
    approximate_legs: list[bool],
    check_manually_legs: list[bool],
    joints: list[int],
    leg_kwargs: dict,
    timings: Timings,
    window_m: float = 1_000.0,
    end_slack: float = 1.5,
) -> tuple[list[tuple[float, float]], list[bool], list[bool], float]:
    """Smooth the kink at each joint between stitched legs: re-run the fine
    search over a short window, `window_m` before to `window_m` after the
    joint, and splice it in when it is no longer and adds no approximate
    or check-manually segment the window did not already have.

    The route's own start and end get the same window, one-sided: a long
    leg into a harbour is searched at 32 m cells, where a 100 m gate is
    three cells and the buoy sides cannot be honoured (Tunø: in past the
    outside of the red mark). There the fine window may come out up to
    `end_slack` times longer — it is the accurate one, not a shortcut.

    Every joint is a corridor point — a tile-seam crossing the route
    otherwise has to touch (Oddesund: through the opening, then along the
    bridge to a point at its east end; Venø Sund: out of the deep channel
    to a point near the shore). A short window keeps each search at fine
    cells (1 km either side: a ~2 km leg searches at 4 m in a harbour;
    2 km either side came out at 8 m and put the Aarhus marina entrance
    staircase back) and about a second; re-searching whole neighbouring legs
    instead (15–30 km, coarse cells) doubled the route time and rarely
    beat the original.

    `waypoints` are `(lon, lat)`; the two flag lists are per segment;
    `joints` index `waypoints`. Returns the new three lists and the change
    in route length, metres."""
    pts = list(waypoints)
    approx = list(approximate_legs)
    check = list(check_manually_legs)
    seg_len = lambda k: haversine_m(Point(pts[k][1], pts[k][0]), Point(pts[k + 1][1], pts[k + 1][0]))

    def walk(j: int, step: int) -> tuple[int, tuple[float, float], float]:
        """From point `j`, `window_m` along the route (`step` -1 back, +1
        on): `(segment index, point, distance walked)`."""
        walked = 0.0
        k = j - 1 if step < 0 else j
        while 0 <= k < len(pts) - 1:
            length = seg_len(k)
            if walked + length >= window_m:
                f = (window_m - walked) / length if length else 0.0
                p0, p1 = (pts[k + 1], pts[k]) if step < 0 else (pts[k], pts[k + 1])
                return k, (p0[0] + (p1[0] - p0[0]) * f, p0[1] + (p1[1] - p0[1]) * f), window_m
            walked += length
            k += step
        end = 0 if step < 0 else len(pts) - 1
        return (0 if step < 0 else len(pts) - 2), pts[end], walked

    def search(a: tuple[float, float], b: tuple[float, float]):
        pa, pb = Point(a[1], a[0]), Point(b[1], b[0])
        return find_artifact_route(pa, pb, cells_for_line(ocharts, pa, pb, timings), **leg_kwargs)

    delta = 0.0
    kept = 0
    floor = len(pts)  # points from here on were rewritten; joints there are stale
    last = len(pts) - 1
    order = sorted({*joints, 0, last}, reverse=True)  # right to left: earlier indices stay valid

    # Every window searched up front, in parallel, on the unmodified
    # route (the fine search releases the GIL). The splice loop below
    # uses a result only while its window lies wholly left of everything
    # already rewritten — then its input is unchanged and so is its
    # answer — and searches again otherwise, so the route is the same as
    # one window at a time.
    windows: dict[int, tuple] = {}
    for j in order:
        if 0 <= j <= last:
            ka, a, _ = walk(j, -1)
            kb, b, _ = walk(j, +1)
            if kb >= ka:
                windows[j] = (ka, a, kb, b)
    with ThreadPoolExecutor(max_workers=_RELAX_WORKERS) as pool:
        ahead = {j: pool.submit(search, w[1], w[3]) for j, w in windows.items()}
        for j in order:
            is_end = j in (0, last)
            if not 0 <= j <= last or j > floor or (not is_end and not 0 < j < len(pts) - 1):
                continue
            ka, a, back = walk(j, -1)
            kb, b, fwd = walk(j, +1)
            if kb < ka:
                continue
            old_len = back + fwd
            old_check = any(check[ka : kb + 1])
            old_approx = any(approx[ka : kb + 1])
            if j in ahead and kb < floor and windows[j] == (ka, a, kb, b):
                leg = ahead[j].result()
            else:
                leg = search(a, b)
            delta, kept, floor = _splice_window(
                pts, approx, check, ka, kb, a, b, leg, old_len, old_check, old_approx,
                is_end, end_slack, delta, kept, floor,
            )
    # A window that reached the route's own start or end splices the fine
    # search's snapped copy of that point next to the original: drop the
    # zero-length segments that leaves.
    k = 0
    while k < len(pts) - 1:
        if seg_len(k) < 1.0:
            del pts[k + 1]
            del approx[k]
            del check[k]
        else:
            k += 1
    timings.record("mivnav_relax", time.monotonic(), f"{kept}/{len(joints) + 2} joints and ends smoothed")
    return pts, approx, check, delta


def _splice_window(
    pts, approx, check, ka, kb, a, b, leg, old_len, old_check, old_approx,
    is_end, end_slack, delta, kept, floor,
):
    """`_relax_joints`' accept-and-splice step for one window, in place.
    Returns the updated `(delta, kept, floor)`."""
    max_len = old_len * end_slack if is_end else old_len - 1.0
    if (
        leg is None
        or leg.distance_m > max_len
        or (any(leg.check_manually_legs) and not old_check)
        or (any(leg.approximate_legs) and not old_approx)
    ):
        return delta, kept, floor
    mid = list(leg.waypoints)
    pts[ka + 1 : kb + 1] = mid
    approx[ka : kb + 1] = [approx[ka], *leg.approximate_legs, approx[kb]]
    check[ka : kb + 1] = [check[ka], *leg.check_manually_legs, check[kb]]
    delta += (
        haversine_m(Point(a[1], a[0]), Point(mid[0][1], mid[0][0]))
        + leg.distance_m
        + haversine_m(Point(mid[-1][1], mid[-1][0]), Point(b[1], b[0]))
        - old_len
    )
    return delta, kept + 1, ka


def _stitch_mivnav_coarse_route(
    ocharts: OchartsService,
    coarse_waypoints: list[tuple[float, float]],
    required_depth_m: float,
    cfg: RoutingConfig,
    timings: Timings,
    collect_debug: bool = False,
    max_leg_m: float | None = None,
) -> tuple[StitchedRoute | None, list[dict]]:
    """Re-run `find_artifact_route` — the draft-aware fine search — along each consecutive pair of
    `coarse_waypoints` (`(lon, lat)`, the portal-graph guide from
    `find_mivnav_coarse_route`) and concatenate into one `StitchedRoute`.
    Each leg gets its OWN small `cells_for_line` slice, so the
    region-global-scalar problem that closed one-big-corridor scoping
    (`chartcore::mivnav::query`'s docs) never bites — every leg genuinely
    is a short local route.

    Returns `(route, debug_legs)`. `route` is `None` when it cannot be
    assembled: the FIRST leg finds no water at all (a broken guide), or a
    leg still fails after the single recovery below. `debug_legs` is empty
    unless `collect_debug`; when set, each leg that FAILED the fine search
    contributes one `find_artifact_route_debug` entry (which of the
    search's failure points fired, the constraint rings, the search
    grid) — that is the payload the route-test debug overlay draws.

    Recovery: a portal crossing can land in water the fine search's
    stricter hard-constraint class calls blocked. The FIRST time an
    interior leg fails, that one coarse point is dropped and the leg
    re-aimed at the next point. A SECOND failure fails the stitch — no
    unbounded skipping, which would just collapse the detour back toward
    a near-straight `first -> last` attempt the fine search already
    rejected. The real destination is never skipped.

    Joints between legs are smoothed by `_relax_joints`. The one seam it
    does not verify is where
    two consecutive legs' own endpoint snaps of the SAME coarse point
    differ (both are navigable portal-crossing water, a cell or two
    apart); the running polyline keeps the earlier leg's snapped point,
    and `_MIVNAV_COARSE_WARNING`'s "verify manually" covers it."""
    pts = [Point(lat, lon) for lon, lat in coarse_waypoints]
    debug_legs: list[dict] = []
    if len(pts) < 2:
        return None, debug_legs

    leg_kwargs = _artifact_leg_kwargs(cfg, required_depth_m, timings)

    # Cumulative distance along the coarse polyline, for `max_leg_m`'s
    # grouping of several coarse points into one fine-search leg.
    along = [0.0]
    for p, q in zip(pts, pts[1:]):
        along.append(along[-1] + haversine_m(p, q))

    def far_from(s: int, i: int) -> int:
        """Aim as far down the corridor as the leg budget allows; the fine
        search between two points it has room for straightens the portal
        graph's tile-granular zigzag by itself."""
        if max_leg_m is None:
            return i
        while i + 1 < len(pts) and along[i + 1] - along[s] <= max_leg_m:
            i += 1
        return i

    # A leg is a pure function of its two corridor indices, so the legs
    # the loop asks for next if every one succeeds are searched ahead, in
    # parallel (the fine search releases the GIL), and memoised: the loop
    # itself, and so the route, is the same as one leg at a time.
    pool = ThreadPoolExecutor(max_workers=_RELAX_WORKERS)
    futures: dict[tuple[int, int], Any] = {}
    done: dict[tuple[int, int], Any] = {}

    def search_leg(s: int, t: int):
        leg_cells = cells_for_line(ocharts, pts[s], pts[t], timings)
        return leg_cells, find_artifact_route(pts[s], pts[t], leg_cells, **leg_kwargs)

    def submit(s: int, t: int) -> None:
        f = futures.get((s, t))
        if (s, t) not in done and (f is None or f.cancelled()):
            futures[(s, t)] = pool.submit(search_leg, s, t)

    def leg_at(s: int, t: int):
        # The leg the loop needs now: if it is still queued behind
        # speculative ones, run it here instead of waiting for them.
        if (s, t) not in done:
            f = futures.pop((s, t), None)
            if f is not None and not f.cancel():
                done[(s, t)] = f.result()
            else:
                done[(s, t)] = search_leg(s, t)
        return done[(s, t)]

    def drop_queued() -> None:
        # The chain changed (halved or skipped): queued guesses down the
        # old chain would only compete with the legs needed now.
        for f in futures.values():
            f.cancel()

    def speculate(s: int) -> None:
        while s < len(pts) - 1:
            t = far_from(s, s + 1)
            submit(s, t)
            s = t

    try:
        waypoints: list[tuple[float, float]] = []
        approximate_legs: list[bool] = []
        check_manually_legs: list[bool] = []
        legs: list[tuple[Point, Point, Any]] = []  # (start, target, fine-search result)
        crosses_depth_band = False
        distance_m = 0.0
        first_leg = None
        last_leg = None
        start = pts[0]
        start_i = 0
        i = 1
        skipped = False
        speculate(0)
        while i < len(pts):
            i = far_from(start_i, i)
            target = pts[i]
            leg_cells, leg = leg_at(start_i, i)
            if leg is None:
                drop_queued()
            while leg is None and max_leg_m is not None and i - start_i > 1:
                # A grouped leg failed (its straight-line corridor misses the
                # water the coarse route bends through): halve back toward the
                # start along the corridor before declaring the leg failed.
                i = (start_i + i) // 2
                target = pts[i]
                if i - start_i > 1:
                    # Failures often come twice running: the next halving
                    # step in the background meanwhile.
                    submit(start_i, (start_i + i) // 2)
                leg_cells, leg = leg_at(start_i, i)
            if leg is None:
                if collect_debug:
                    # Profile the exact search that just failed — this leg is
                    # the one the straight-line warning is about.
                    debug_kwargs = {
                        k: v for k, v in leg_kwargs.items() if k != "timings"
                    }
                    debug_legs.append(
                        find_artifact_route_debug(
                            start, target, leg_cells, timings=timings, **debug_kwargs
                        )
                    )
                # One recovery only: drop this interior coarse point and aim
                # at the next one. Never the real destination, never twice.
                if i < len(pts) - 1 and not skipped:
                    skipped = True
                    i += 1
                    continue
                return None, debug_legs
            legs.append((start, target, leg))
            start = target
            start_i = i
            i += 1
            speculate(start_i)

        if not legs:
            return None, debug_legs

        joints: list[int] = []
        for _start, _target, leg in legs:
            if waypoints:
                joints.append(len(waypoints) - 1)
            if not waypoints:
                # Seed from the SNAPPED start, not the raw requested point —
                # the segment the fine search actually verified.
                waypoints.extend(leg.waypoints)
                first_leg = leg
            else:
                # `leg.waypoints[0]` is this leg's own snapped copy of the
                # shared coarse point; the running tail already holds the
                # previous leg's snapped copy of it — append past it.
                waypoints.extend(leg.waypoints[1:])
            approximate_legs.extend(leg.approximate_legs)
            check_manually_legs.extend(leg.check_manually_legs)
            crosses_depth_band = crosses_depth_band or getattr(leg, "crosses_depth_band", False)
            distance_m += leg.distance_m
            last_leg = leg

        if first_leg is None or last_leg is None:
            return None, debug_legs
        # Nothing queued is needed any more; free the cores for relax.
        pool.shutdown(wait=False, cancel_futures=True)
        waypoints, approximate_legs, check_manually_legs, delta = _relax_joints(
            ocharts, waypoints, approximate_legs, check_manually_legs, joints, leg_kwargs, timings
        )
        distance_m += delta

        endpoint_warnings: list[str] = []
        if first_leg.start_snap_m > first_leg.cell_size_m:
            lon0, lat0 = first_leg.waypoints[0]
            endpoint_warnings.append(
                _artifact_snap_reason("start point", pts[0], Point(lat0, lon0), first_leg.start_snap_m)
            )
        if last_leg.end_snap_m > last_leg.cell_size_m:
            lon1, lat1 = last_leg.waypoints[-1]
            endpoint_warnings.append(
                _artifact_snap_reason("destination", pts[-1], Point(lat1, lon1), last_leg.end_snap_m)
            )

        return (
            StitchedRoute(
                waypoints=waypoints,
                distance_m=distance_m,
                approximate_legs=approximate_legs,
                check_manually_legs=check_manually_legs,
                crosses_depth_band=crosses_depth_band,
                endpoint_warnings=endpoint_warnings,
            ),
            debug_legs,
        )

    finally:
        # Speculative legs the loop never asked for: drop the queued ones;
        # a running one finishes in the background (chartcore cannot be
        # interrupted).
        pool.shutdown(wait=False, cancel_futures=True)


def _dominant_built_mivnav_artifact(
    ocharts: OchartsService,
    a: Point,
    b: Point,
    data_root: Path,
    cfg: RoutingConfig,
    timings: Timings | None = None,
) -> tuple[Path, str, int] | None:
    """`(path, set_id, sequence)` for the installed chart set that
    contributes the MOST candidate cells to this corridor AND has a
    `.mivnav` built on disk — or `None` if none does.

    For the COARSE fallback only. `_mivnav_artifact_for_request` refuses
    to pass an artifact whenever the corridor bbox touches more than one
    installed set, which is right for the primary path (the topology
    cross-check would be over a region missing charts the fine search
    sees). But a fat straight-line bbox for a route between two points
    ONE set fully covers routinely clips a neighbouring set's border
    cells (measured live: Copenhagen→Esbjerg picks up 23 `fnc-de` cells
    alongside 239 `oeuSENC-DK` ones). The coarse guide only needs the
    topology of the set the route actually runs through; the per-leg
    fine searches still see every set's cells via their own
    `cells_for_line`. So here we take the dominant set that has an
    artifact. A genuinely trans-boundary route — neither set covering
    both endpoints — still degrades honestly: `mivnav_coarse_route` can
    only snap an endpoint inside the artifact's own region, so an
    endpoint in the other set yields `None` (disconnected) and a
    straight line."""
    for set_id, sequence, _n in candidate_chart_sets_for_line(ocharts, a, b):
        try:
            path = mivnav_artifact_path(data_root, set_id, cfg.artifact_catzoc_allowance_mode)
        except UnusableChartSetId:
            continue
        try:
            if path.exists():
                return path, set_id, sequence
        except OSError:
            continue
        previous = _previous_edition_instead(
            path, set_id, cfg, KEYRING.resolve(ocharts), timings
        )
        if previous is not None:
            return previous
    return None


def _plan_via_mivnav_coarse(
    ocharts: OchartsService,
    a: Point,
    b: Point,
    required_depth_m: float,
    cfg: RoutingConfig,
    data_root: Path,
    request_artifact: tuple[Path | None, str | None, int, str | None],
    timings: Timings,
    collect_debug: bool,
    resolved: "tuple[Any, str, PlanResponse | None] | None" = None,
) -> "PlanResponse":
    """`_plan_via_mivnav`'s fallback when the ordinary fine search
    returned `None`: use the persisted portal graph to route AROUND
    whatever blocks the straight corridor, then fine-search leg by leg
    along it.

    `resolved` is `_resolve_mivnav_coarse`'s answer when the caller
    already has it (it runs alongside the fine search); otherwise it is
    worked out here."""
    if resolved is None:
        resolved = _resolve_mivnav_coarse(
            ocharts, a, b, required_depth_m, cfg, data_root, request_artifact, timings
        )
    coarse, guide_note, failed = resolved
    if failed is not None:
        return failed
    stitched, stitch_debug_legs = _stitch_mivnav_corridor(
        ocharts, coarse, required_depth_m, cfg, timings, collect_debug
    )
    if stitched is None:
        return _mivnav_straight_line(
            a,
            b,
            cfg,
            [
                f"the mivnav portal graph found a coarse route ({coarse.hops} hops{guide_note}) but the "
                "fine search could not follow it (a leg crossed water the exact search "
                "rejects).",
                _MIVNAV_WARNING,
            ],
            stitch_debug_legs,
        )
    return PlanResponse(
        waypoints=[LatLon(lat=lat, lon=lon) for lon, lat in stitched.waypoints],
        distance_nm=stitched.distance_m / _METRES_PER_NM,
        warnings=[
            _MIVNAV_COARSE_WARNING,
            *stitched.endpoint_warnings,
            *_depth_band_warnings(stitched),
            _MIVNAV_WARNING,
        ],
        approximate_legs=stitched.approximate_legs,
        check_manually_legs=stitched.check_manually_legs,
        # A route that only assembled after dropping a coarse point still
        # carries that dropped leg's `find_artifact_route_debug` here.
        debug_legs=(stitch_debug_legs or None) if collect_debug else None,
        debug_coarse_waypoints=(
            [[lon, lat] for lon, lat in coarse.waypoints] if collect_debug else None
        ),
    )


def _resolve_mivnav_coarse(
    ocharts: OchartsService,
    a: Point,
    b: Point,
    required_depth_m: float,
    cfg: RoutingConfig,
    data_root: Path,
    request_artifact: tuple[Path | None, str | None, int, str | None],
    timings: Timings,
) -> "tuple[Any, str, PlanResponse | None]":
    """The portal-graph half of `_plan_via_mivnav_coarse`: pick the
    `.mivnav` and ask it for a coarse route (with the shallow-band guide
    retry). `(coarse, guide_note, None)`, or `(None, "", straight_line)`
    naming why there is nothing to stitch along. Needs no fine search, so
    `_plan_via_mivnav` runs it alongside one."""
    artifact_path, chart_set_id, chart_set_sequence, artifact_note = request_artifact

    if artifact_path is None or chart_set_id is None:
        # The primary path refused an artifact (usually: the corridor
        # bbox clips a second installed set). The coarse guide only needs
        # the dominant set's topology — try that one if it is built.
        dominant = _dominant_built_mivnav_artifact(ocharts, a, b, data_root, cfg, timings)
        if dominant is None:
            return None, "", _mivnav_straight_line(
                a,
                b,
                cfg,
                [
                    "no chart set with a built .mivnav covers this route, so there was no "
                    f"coarse detour to try ({artifact_note or 'no artifact'}). Build one for "
                    "the chart set this route runs through (POST /routing/mivnav/build).",
                    _MIVNAV_WARNING,
                ],
            )
        artifact_path, chart_set_id, chart_set_sequence = dominant
        timings.record(
            "mivnav_coarse_artifact",
            time.monotonic(),
            f"corridor spans >1 set; coarse guide uses dominant built set {chart_set_id}",
        )

    try:
        coarse = find_mivnav_coarse_route(
            a,
            b,
            artifact_path=artifact_path,
            chart_set_id=chart_set_id,
            chart_set_sequence=chart_set_sequence,
            required_depth_m=required_depth_m,
            endpoint_grace_radius_m=_MIVNAV_COARSE_GRACE_M,
            tss_avoidance_weight=cfg.tss_avoidance_weight,
            fairway_preference_weight=cfg.fairway_preference_weight,
            mivnav_directional_rules=cfg.mivnav_directional_rules,
            timings=timings,
        )
    except ValueError as exc:
        # A precomputed .mivnav for this chart set exists but is missing /
        # unreadable / §19-stale — distinct from "graph disconnected".
        return None, "", _mivnav_straight_line(
            a,
            b,
            cfg,
            [
                "the precomputed .mivnav for this chart set could not be used for a "
                f"coarse detour ({exc}). Rebuild it (POST /routing/mivnav/build).",
                _MIVNAV_WARNING,
            ],
        )
    guide_note = ""
    if coarse is None and required_depth_m > _MIVNAV_GUIDE_BAND_M:
        # The baked grid is coarser than a narrow dredged channel: a cell
        # that is part bank reads as shallow, so a sund the fine search
        # can follow at 8 m cells (measured: Svendborgsund, ≥3 m all the
        # way) is severed at the real band. Ask the graph at its
        # shallowest band for a GUIDE only — every stitched leg below is
        # still the fine search at the real `required_depth_m`, so a too-
        # permissive guide can only cost a refusal, never a shallower
        # route.
        try:
            coarse = find_mivnav_coarse_route(
                a,
                b,
                artifact_path=artifact_path,
                chart_set_id=chart_set_id,
                chart_set_sequence=chart_set_sequence,
                required_depth_m=_MIVNAV_GUIDE_BAND_M,
                endpoint_grace_radius_m=_MIVNAV_COARSE_GRACE_M,
                tss_avoidance_weight=cfg.tss_avoidance_weight,
                fairway_preference_weight=cfg.fairway_preference_weight,
                mivnav_directional_rules=cfg.mivnav_directional_rules,
                timings=timings,
            )
        except ValueError:
            coarse = None
        if coarse is not None:
            guide_note = f" (guide from the {_MIVNAV_GUIDE_BAND_M:.0f} m band)"
            timings.record(
                "mivnav_coarse_guide",
                time.monotonic(),
                f"no route at the real band; shallow-band guide has {coarse.hops} hops",
            )
    if coarse is None or len(getattr(coarse, "raw_waypoints", coarse.waypoints)) <= 2:
        # `<= 2` means the portal graph connected the two points with no
        # interior hop — the same `[from, to]` the fine search already
        # rejected, so there is nothing new to stitch along.
        return None, "", _mivnav_straight_line(
            a,
            b,
            cfg,
            [
                "the mivnav portal graph has no connection between these points at this "
                f"draft ({required_depth_m:.1f} m = draft + under-keel margin) that the fine "
                "search does not already reject — they are not reachable by navigable water "
                "at this draft.",
                _MIVNAV_WARNING,
            ],
        )

    return coarse, guide_note, None


def _plan_via_mivnav(
    ocharts: OchartsService,
    a: Point,
    b: Point,
    draft_m: float,
    cfg: RoutingConfig,
    data_root: Path,
    timings: Timings,
    collect_debug: bool = False,
) -> "PlanResponse":
    """The whole `/plan` path — see the module docstring for the steps.

    The direct search is `chartcore.mivnav_route`: the fine search over
    this corridor's cells, with the chart set's `.mivnav` topology run
    alongside it (read from disk when this corridor is one chart set's and
    the file is current, rebuilt from the cells otherwise — the route is
    the fine search's either way). `mivnav_beam_m > 0` lets it locally
    re-route a marginal-width crossing; `mivnav_directional_rules` adds
    TSS-direction / buoyage-side costs to the topology layer.

    A `.mivnav` that exists but was skipped (stale) adds a warning naming
    why (`_mivnav_stale_artifact_reason`), so a build that silently
    stopped being used can't look like success."""
    required_depth_m = draft_m + cfg.under_keel_margin_m
    cells = cells_for_line(ocharts, a, b, timings)
    t_artifact = time.monotonic()
    artifact_path, chart_set_id, chart_set_sequence, artifact_note = (
        _mivnav_artifact_for_request(ocharts, a, b, data_root, cfg, timings)
    )
    if artifact_note is not None:
        timings.record("mivnav_artifact", t_artifact, artifact_note)
    request_artifact = (artifact_path, chart_set_id, chart_set_sequence, artifact_note)
    leg_kwargs = _artifact_leg_kwargs(cfg, required_depth_m, timings)
    # The portal-graph lookup the no-path fallback needs is independent of
    # the fine search, so it runs alongside it (both release the GIL), with
    # its own timings, kept only if the fallback is taken.
    coarse_timings = Timings()
    coarse_pool = ThreadPoolExecutor(max_workers=1)
    coarse_ahead = coarse_pool.submit(
        _resolve_mivnav_coarse,
        ocharts, a, b, required_depth_m, cfg, data_root, request_artifact, coarse_timings,
    )
    coarse_pool.shutdown(wait=False)
    route = find_mivnav_route(
        a,
        b,
        cells,
        **leg_kwargs,
        mivnav_beam_m=cfg.mivnav_beam_m,
        mivnav_directional_rules=cfg.mivnav_directional_rules,
        artifact_path=artifact_path,
        chart_set_id=chart_set_id,
        chart_set_sequence=chart_set_sequence,
    )
    if route is None:
        # The straight-line corridor is blocked: route around it on the
        # portal graph and fine-search leg by leg along that.
        resolved = coarse_ahead.result()
        timings.steps.extend(coarse_timings.steps)
        response = _plan_via_mivnav_coarse(
            ocharts,
            a,
            b,
            required_depth_m,
            cfg,
            data_root,
            request_artifact,
            timings,
            collect_debug,
            resolved=resolved,
        )
        if collect_debug and not response.debug_legs and len(response.waypoints) == 2:
            # A straight-line give-up with nothing else to show: profile
            # the direct fine search that failed first, so the debug
            # overlay can tell a blocked endpoint from a real obstruction.
            debug_kwargs = {k: v for k, v in leg_kwargs.items() if k != "timings"}
            response.debug_legs = [
                find_artifact_route_debug(a, b, cells, timings=timings, **debug_kwargs)
            ]
        return response

    route_pts = list(route.waypoints)
    approximate_legs = list(route.approximate_legs)
    check_manually_legs = list(route.check_manually_legs)
    distance_m = route.distance_m
    if route.cell_size_m > _DIRECT_FINE_CELL_M and len(route_pts) >= 2:
        # A long direct search runs on a coarse grid (tens of metres per
        # cell), where harbour gates and buoy fences are a cell or two:
        # Hundested's entrance got a detour in and out. Give every turn and
        # both ends the same short fine-search window a stitched route
        # gets.
        route_pts, approximate_legs, check_manually_legs, delta = _relax_joints(
            ocharts,
            route_pts,
            approximate_legs,
            check_manually_legs,
            list(range(1, len(route_pts) - 1)),
            leg_kwargs,
            timings,
        )
        distance_m += delta
    waypoints = [LatLon(lat=lat, lon=lon) for lon, lat in route_pts]

    warnings: list[str] = []
    for label, requested, (lon, lat), snap_m in (
        ("start point", a, route.waypoints[0], route.start_snap_m),
        ("destination", b, route.waypoints[-1], route.end_snap_m),
    ):
        if snap_m > route.cell_size_m:
            warnings.append(_artifact_snap_reason(label, requested, Point(lat, lon), snap_m))
    for i, j in flagged_run_index_spans(approximate_legs):
        lon0, lat0 = route_pts[i]
        lon1, lat1 = route_pts[j]
        warnings.append(_artifact_approximate_reason(Point(lat0, lon0), Point(lat1, lon1)))
    if artifact_path is not None:
        stale = _mivnav_stale_artifact_reason(artifact_path, route)
        if stale is not None:
            warnings.append(stale)
    warnings.extend(_depth_band_warnings(route))
    warnings.append(_MIVNAV_WARNING)

    return PlanResponse(
        waypoints=waypoints,
        distance_nm=distance_m / _METRES_PER_NM,
        warnings=warnings,
        approximate_legs=approximate_legs,
        check_manually_legs=check_manually_legs,
        debug_legs=(
            [
                {
                    **leg_debug_info(a, b, []),
                    "mivnav": mivnav_diagnostics(route, artifact_note=artifact_note),
                }
            ]
            if collect_debug
            else None
        ),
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
) -> PlanResponse:
    """The mesh router's answer, or :class:`MeshUnavailable`."""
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
    )
    return PlanResponse(
        **_mesh_answer(a, b, best),
        alternatives=[PlanAlternative(**_mesh_answer(a, b, r)) for r in others],
        engine=ENGINE_MESH,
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


#: Farther than this the standard router is not asked where the mesh router
#: found no way: it has to read every chart along it, 6 GB of them and minutes
#: from Aarhus to Bergen, which leaves the Pi no memory for anything else.
_STANDARD_FAR_M = 60 * _METRES_PER_NM
#: The same while the mesh router cannot be asked, its map being built, say.
_STANDARD_FARTHEST_M = 150 * _METRES_PER_NM


def _plan_live(
    ocharts: OchartsService,
    a: Point,
    b: Point,
    draft_m: float,
    cfg: RoutingConfig,
    data_root: Path,
    timings: Timings,
    progress: Progress | None,
) -> PlanResponse:
    """The mesh router's best way, or at once why there is none."""
    why = None
    try:
        if cfg.engine != ENGINE_MESH:
            raise MeshUnavailable("the mesh router is switched off")
        return _plan_via_mesh(ocharts, a, b, draft_m, cfg, data_root, timings, progress, live=True)
    except NoWayThere as e:
        why, text = e.why, str(e)
    except MeshUnavailable as e:
        text = str(e)
    return _straight(a, b, why, text, draft_m, cfg)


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
        engine=ENGINE_MESH,
        no_way=_no_way_info(why, draft_m, cfg),
        live_unavailable=why is None,
    )


def _mesh_answer(a: Point, b: Point, route: MeshRoute) -> dict:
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
        _artifact_snap_reason(label, asked, used, snap_m)
        for label, asked, used, snap_m, is_far in (
            ("start point", a, points[0], route.start_snap_m, route.start_far),
            ("destination", b, points[-1], route.end_snap_m, route.end_far),
        )
        if snap_m > _MESH_SNAP_NOTICE_M and not is_far
    ]
    if any(route.depth_band):
        warnings.append(_DEPTH_BAND_WARNING)
    warnings.append(_MIVNAV_WARNING)
    before, after = [a] * route.start_far, [b] * route.end_far
    legs = len(points) - 1
    points = [*before, *points, *after]
    distance_m = sum(haversine_m(p, q) for p, q in zip(points, points[1:]))
    return {
        "waypoints": [LatLon(lat=p.lat, lon=p.lon) for p in points],
        "distance_nm": distance_m / _METRES_PER_NM,
        "warnings": warnings,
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
    collect_debug: bool,
    progress: Progress | None = None,
) -> PlanResponse:
    """Plan with the chosen router; the standard one takes over whatever the
    mesh router cannot answer. Each has its own queue: the
    standard one may take a minute, and a mesh route need not wait for that."""
    refused = why = None
    gone = progress.gone if progress is not None else None
    if cfg.engine == ENGINE_MESH:
        try:
            with _turn(_PLAN_GATE, timings, gone):
                return _plan_via_mesh(ocharts, a, b, draft_m, cfg, data_root, timings, progress)
        except MeshUnavailable as e:
            refused = str(e)
            why = e.why if isinstance(e, NoWayThere) else None
            if why is not None and why.kind in SHALLOW:
                # The boat would run aground: no router changes that.
                return _straight(a, b, why, refused, draft_m, cfg)
            far_m = _STANDARD_FAR_M if why is not None else _STANDARD_FARTHEST_M
            if haversine_m(a, b) > far_m and cfg.artifact_catzoc_allowance_mode == "off":
                answer = _straight(a, b, why, refused, draft_m, cfg)
                answer.live_unavailable = False
                return answer
            log.info("routing: the mesh router gave up, using the standard one: %s", refused)
    with _turn(_STANDARD_GATE, timings, gone):
        response = _plan_via_mivnav(
            ocharts, a, b, draft_m, cfg, data_root, timings, collect_debug
        )
    if refused is not None:
        response.warnings.insert(
            0, f"planned with the standard router, because the mesh router could not: {refused}"
        )
    # The standard router may know better.
    if all(response.approximate_legs):
        response.no_way = _no_way_info(why, draft_m, cfg)
    return response


@dataclass(eq=False)
class _Waiting:
    live: bool
    #: Newer live requests took its place.
    dropped: bool = False


class _PlanGate:
    """At most `slots` `/plan` computations at a time; later requests
    queue (up to `max_waiting` of them, for up to `wait_s` each) and
    otherwise get a 503.

    A route whose topology is rebuilt from cells costs ~1 GB RSS and ~3
    cores for over a minute on the Pi; seven at once (measured) ran
    387–799 s each and took MemAvailable past the watchdog line. Queuing
    rather than refusing because the editor plans its legs one after
    another and turns any error into an unchecked straight line, so a
    short wait is the better answer. The cap on waiters keeps a burst
    from also tying up the server's worker threads (each waiter holds
    one). Work a request leaves running in the background after it
    returns (a speculative stitch leg, the coarse lookup) is not
    counted."""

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
_STANDARD_GATE = _PlanGate(slots=1, max_waiting=4, wait_s=600.0)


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
_TRIM_AFTER_PLAN_S = 1.0


def _flag_previous_edition(response: PlanResponse, timings: Timings) -> None:
    """Say so when an older edition's `.mivnav` guided this route."""
    for step in timings.steps:
        if step.label == _PREVIOUS_EDITION_STEP:
            older = step.detail.rsplit(" ", 1)[-1]
            response.previous_edition_topology = older
            response.warnings.append(
                f"the routing graph used is the previous chart edition's ({older}): the "
                "current edition's is not built yet (it is built in the background when the "
                "boat is idle). The route was searched over the current charts."
            )
            return


def _boat_draft(asked: float | None, signalk: SignalKService, cfg: RoutingConfig) -> float:
    draft_m = asked if asked is not None else _draft_from_signalk(signalk)
    return cfg.default_draft_m if draft_m is None else draft_m


@router.post("/prepare")
def prepare(
    body: PrepareRequest,
    after: BackgroundTasks,
    ocharts: OchartsService = Depends(get_ocharts),
    signalk: SignalKService = Depends(get_signalk),
    runtime: Runtime = Depends(get_runtime),
) -> PrepareResponse:
    """The route editor opened. The first mesh route after a start, a change
    of settings or a quiet spell waits for the mesh to be opened and the
    boat's water to be worked out on it (seconds on a Pi); do that now."""
    cfg = autorouting_config(runtime.config.get())
    if cfg.engine != ENGINE_MESH or cfg.artifact_catzoc_allowance_mode != "off":
        return PrepareResponse(ready=False)
    # Without a position, only a map that can be opened whole: do not guess.
    around = [] if body.at is None else [Point(body.at.lat, body.at.lon)]
    squares = _make_ready(ocharts, signalk, runtime, around)
    if squares is None:
        return PrepareResponse(ready=False)
    after.add_task(keep_prepared, squares)
    return PrepareResponse(ready=True)


def _make_ready(
    ocharts: OchartsService,
    signalk: SignalKService,
    runtime: Runtime,
    trip: list[Point],
    if_open: bool = False,
) -> Squares | None:
    """Get this boat's water on the map round a trip ready for the next route."""
    config = runtime.config.get()
    cfg = autorouting_config(config)
    depth_m = _boat_draft(None, signalk, cfg) + cfg.under_keel_margin_m
    autobuild = cast(RoutingRuntime, runtime.feature("routing")).autobuild
    with autobuild.route_activity(ocharts), _PLAN_GATE.slot():
        t0 = time.monotonic()
        try:
            squares = prepare_mesh(ocharts, depth_m, cfg, config.data_root, trip, if_open)
        except MeshUnavailable as e:
            log.info("routing: mesh not made ready: %s", e)
            return None
        log.info(
            "routing: %d squares of the map ready in %.1fs", len(squares[0]), time.monotonic() - t0
        )
    return squares


class _Lull:
    """Runs the last job it was given, once nobody has come with another for
    ``quiet_s``: never in the way of someone moving a route about."""

    def __init__(self, quiet_s: float) -> None:
        self.quiet_s = quiet_s
        self._lock = threading.Lock()
        self._timer: threading.Timer | None = None

    def then(self, job: Callable[[], None]) -> None:
        with self._lock:
            if self._timer is not None:
                self._timer.cancel()
            self._timer = threading.Timer(self.quiet_s, job)
            self._timer.daemon = True
            self._timer.start()


#: An editor that was open already when the server started, or through a quiet
#: spell, does not ask for `/prepare`. Its routes work the mesh out themselves;
#: this keeps that for the next time.
_AFTER_PLANS = _Lull(quiet_s=5.0)


def _keep_after_plan(
    ocharts: OchartsService, signalk: SignalKService, runtime: Runtime, trip: list[Point]
) -> None:
    try:
        squares = _make_ready(ocharts, signalk, runtime, trip, if_open=True)
        if squares is not None:
            keep_prepared(squares)
    except HTTPException:  # the router is busy: the next route brings it up again
        pass


#: What `/plan` streams as. The server's compression leaves this type alone;
#: it would hold small pieces back.
_EVENT_STREAM = "text/event-stream"


class _Pieces(Progress):
    """A plan's progress as server-sent events. It stops when nobody listens
    any more, but for a search of the standard router, which runs to its end."""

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
                _STANDARD_GATE.wake()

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
    """A hazard-avoiding route from ``body.from_`` to ``body.to`` — see the
    module docstring. Always returns something to draw.

    Asked for as ``text/event-stream`` (``Accept``) it tells how it gets on,
    one JSON object per event: ``{"kind": "ways", "ways": [{"waypoints",
    "checked"}]}`` (the ways so far, the likely best first; one not checked
    may cross anything; none: forget the last ones), and last ``{"kind":
    "done", "plan"}`` or ``{"kind": "error", "status", "detail"}``."""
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
    boats_own = cfg = autorouting_config(runtime.config.get())
    if body.mast_m is not None:
        cfg = cfg.model_copy(update={"air_draft_m": body.mast_m})

    draft_m = _boat_draft(body.draft_m, signalk, cfg)

    # Several live ones a second would drown the journal.
    timings = Timings(logging.DEBUG if body.live else logging.INFO)
    t_total = time.monotonic()
    autobuild = cast(RoutingRuntime, runtime.feature("routing")).autobuild
    with autobuild.route_activity(ocharts):
        t_plan = time.monotonic()
        rss_before = rss_bytes()
        try:
            data_root = runtime.config.get().data_root
            trip = (ocharts, a, b, draft_m, cfg, data_root, timings)
            if body.live:
                with _turn(_PLAN_GATE, timings, progress.gone, live=True):
                    t_plan = time.monotonic()
                    response = _plan_live(*trip, progress)
            else:
                response = _plan(*trip, body.debug, progress)
        finally:
            # A plan's heap (decoded corridors, constraint unions, a
            # rebuilt topology) stays with glibc until trimmed: ~2.3 GB
            # on the Pi after one Øresund->Skagen route. The rise before
            # the trim is the plan's high-water mark — what a .mivnav
            # build must leave the server (`memguard.ServerReserve`).
            if time.monotonic() - t_plan > _TRIM_AFTER_PLAN_S:
                SERVER_RESERVE.note_route(rss_before, rss_bytes())
                trim_heap("route plan")
        if not body.live:
            _say_why(response, ocharts, draft_m + cfg.under_keel_margin_m, cfg, data_root, timings)
    if (
        response.engine == ENGINE_MESH
        and not response.live_unavailable
        and response.no_way is None
        and not body.live
        and cfg == boats_own
        and draft_m == _boat_draft(None, signalk, cfg)
    ):
        _AFTER_PLANS.then(lambda: _keep_after_plan(ocharts, signalk, runtime, [a, b]))
    response.need_m = draft_m + cfg.under_keel_margin_m
    response.mast_m = cfg.air_draft_m
    _flag_previous_edition(response, timings)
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
    cfg = autorouting_config(config)
    need_m = _boat_draft(body.draft_m, signalk, cfg) + cfg.under_keel_margin_m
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


@router.post("/verify")
def verify_route(
    body: VerifyRequest,
    ocharts: OchartsService = Depends(get_ocharts),
    signalk: SignalKService = Depends(get_signalk),
    runtime: Runtime = Depends(get_runtime),
) -> VerifyResponse:
    """Exact per-leg hazard check for a route this app never searched —
    a user-drawn or otherwise already-fixed waypoint chain.

    Unlike `/plan`, nothing here is routed, simplified, or approximated:
    every leg of `body.waypoints`, EXACTLY as given, is checked against
    the same hard hazard union `/plan` itself builds (same depth/margin/
    air-draft rules — `hazard_indexes_for_bbox`, `_HARD_LATERAL_FLOOR_M`,
    `cfg.air_draft_m`), via chartcore's own exact `verify_route` (no
    `simplify_path` shortcutting, unlike `chartcore.resimplify_route` —
    see that function's own docs for why this endpoint needed its own
    entry point rather than reusing it: renumbering the caller's own legs
    would silently break `flagged_legs`' own "same order as the request"
    contract).

    Only the HARD hazard union is checked — no TSS/fairway/buoyage/
    caution/survey preference layer (those are soft cost terms for a
    SEARCH to weigh, meaningless for a plain "does this exact line cross
    charted danger" check) — `VerifyResponse.warnings` says so.
    """
    cfg = autorouting_config(runtime.config.get())

    draft_m = _boat_draft(body.draft_m, signalk, cfg)
    safety_depth_m = draft_m + cfg.under_keel_margin_m

    waypoints = [(p.lon, p.lat) for p in body.waypoints]
    bbox = _bbox_around_chain(waypoints)
    indexes = hazard_indexes_for_bbox(
        ocharts, bbox, safety_depth_m, _HARD_LATERAL_FLOOR_M, air_draft_m=cfg.air_draft_m
    )

    flagged_legs = chartcore.verify_route(waypoints, indexes)
    reasons = _verify_reasons(waypoints, flagged_legs, indexes, draft_m, cfg)

    # UNSARE and an openable bridge are both soft preferences now, not
    # hard hazards (see chartcore::routing::hazards' own module-doc
    # notes) — checked separately from `indexes` above, purely to flag
    # "check manually", never folded into `flagged_legs`/`safe`.
    check_manually_indexes = check_manually_indexes_for_bbox(ocharts, bbox, cfg.air_draft_m)
    check_manually_legs = chartcore.verify_route(waypoints, check_manually_indexes)

    return VerifyResponse(
        flagged_legs=flagged_legs,
        check_manually_legs=check_manually_legs,
        safe=not any(flagged_legs),
        reasons=reasons,
        warnings=[_NO_RULES_WARNING],
    )


# -- the precomputed .mivnav artifact: build trigger and status ------------
#
# Never a side effect of chart-set install, update or delete: a build
# starts from POST /mivnav/build, or from the idle-time auto-build
# (`mivnav_plugin_autorouting.autobuild`, on by default since 2026-11-30)
# once no route has been asked for in a while. It runs in a child process
# under memory checks (`mivnav_plugin_autorouting.artifact_build`).
#
# One job at a time, no job ids, POST starts / GET polls / POST cancel —
# the `IngestRunner` shape POI and satellite already ride
# (`mivnav.api.datasets`' own `POST /{id}/ingest`, `POST /{id}/ingest/
# cancel`, both returning `runner.status()`), reused rather than a second
# background-job pattern invented alongside it. There are no job ids
# because the runner is genuinely single-slot: a second build while one
# runs is refused with 409, so "the job" is unambiguous.


def get_mivnav_build_runner(runtime: Runtime = Depends(get_runtime)) -> MivnavBuildRunner:
    """The one background ``.mivnav`` build runner — cast to the concrete
    runtime type this feature registered, exactly as
    ``mivnav.features.poi.routes.get_poi_store`` does (``Runtime.feature``
    is deliberately untyped; see its own docstring)."""
    return cast(RoutingRuntime, runtime.feature("routing")).artifact_build_runner()


class MivnavBuildRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    chart_set_id: str | None = Field(
        default=None,
        description=(
            "Which installed o-charts set to build the artifact for. May be "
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
    """Start a background build of one chart set's precomputed ``.mivnav``
    routing artifact, and return the job status immediately. With the mesh
    router chosen (``RoutingConfig.engine``) it builds the set's routing
    mesh instead, about a minute of CPU; the rest is about the graph.

    The build runs every rung of the band ladder over the WHOLE chart set
    (§6 forbids it knowing any vessel's draft, so it precomputes all bands
    or none) — minutes of CPU, which is exactly why it is a background job
    and never part of a route request. Poll ``GET /routing/mivnav/build``;
    the finished status carries §20's record per run (tile counts, tiles
    per resolution rung, blocked/no-coverage/charted-depth cells), which
    is the only evidence that the build saw the charts it should have.

    The CATZOC allowance mode is taken from
    ``RoutingConfig.artifact_catzoc_allowance_mode`` at the moment the job
    starts and is part of the artifact's file name — a route request
    running under a different mode will not find this artifact and will
    say so rather than silently use one built under a laxer policy (see
    :mod:`mivnav_plugin_autorouting.mivnav_artifact`).

    409 for an unknown/ambiguous chart set, a set with no readable cells,
    or a build already running; 422 for a chart-set id that cannot be
    turned into a path at all."""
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
    """The current (or most recent) ``.mivnav`` build's status — the same
    blob ``POST /routing/mivnav/build`` returns, polled.

    ``state`` is ``idle`` before the first build of this process,
    ``fetch``/``bake`` while running, ``done``, or ``error`` (with
    ``error`` text; ``"cancelled"`` for a cancelled one). Everything the
    build measured rides on the same blob — see
    :class:`mivnav_plugin_autorouting.artifact_build.JobStatus`."""
    return runner.status()


@router.post("/mivnav/build/cancel")
def cancel_mivnav_build(
    runner: MivnavBuildRunner = Depends(get_mivnav_build_runner),
) -> dict:
    """Ask a running build to stop. 409 when none is running.

    The build runs in a child process, which a cancel kills: it stops
    at once, at any stage, and nothing is published. The job settles
    to ``state: "error"``/``error: "cancelled"``."""
    if not runner.cancel():
        raise HTTPException(status_code=409, detail="no mivnav artifact build is running")
    return runner.status()


@router.get("/mivnav/artifacts")
def list_mivnav_artifacts(
    ocharts: OchartsService = Depends(get_ocharts),
    runtime: Runtime = Depends(get_runtime),
) -> dict:
    """One entry per installed chart set: whether the chosen router's file
    (``engine``: the ``.mivnav`` artifact, or the routing mesh) exists, whether it may be USED right now, and if not, precisely why.

    This is the surface that makes the route path's fallback checkable
    rather than merely honest — `_plan_via_mivnav` names its reason on
    every request it serves, but only here can you ask the question
    without planning a route first. ``reason`` is
    ``chartcore::mivnav::Staleness``' own text, which NAMES the stale
    component (schema/derivation/authority/band-ladder/resolution-policy,
    or the chart-set/sequence mismatch); ``kind`` is the same fact
    machine-readable (``missing``/``unreadable``/``chart_set``/
    ``sequence``/``versions``, or ``null`` when usable).

    Reported against the CURRENT
    ``RoutingConfig.artifact_catzoc_allowance_mode``, because that is what
    a route request would look for — an artifact built under a different
    mode reads as ``missing`` here, which is the honest answer to "is
    there one this boat can use", not a claim that no file exists."""
    config = runtime.config.get()
    cfg = autorouting_config(config)
    mode = cfg.artifact_catzoc_allowance_mode
    routing_rt = cast(RoutingRuntime, runtime.feature("routing"))
    routing_rt.autobuild.saw_service(ocharts)
    out = []
    for set_id, cs in sorted(ocharts.sets().items()):
        try:
            status = mivnav_artifact_status(
                config.data_root, set_id, cs.sequence, mode, ocharts=ocharts, engine=cfg.engine
            )
        except UnusableChartSetId as e:
            # The o-charts store skips such directories outright, so this
            # is unreachable through it — reported rather than raised so
            # one odd set can never blank the whole listing.
            status = {
                "chart_set_id": set_id,
                "catzoc_allowance_mode": mode,
                "engine": cfg.engine,
                "present": False,
                "usable": False,
                "kind": "unreadable",
                "reason": str(e),
            }
        status["cells"] = len(cs.cells)
        status["previous_edition"] = None
        if (
            cfg.engine == ENGINE_MIVNAV
            and status["kind"] == "missing"
            and cfg.artifact_previous_edition_fallback
        ):
            previous = previous_edition_artifact(
                mivnav_artifact_dir(config.data_root), set_id, mode, KEYRING.cached()
            )
            if previous is not None:
                status["previous_edition"] = {
                    "chart_set_id": previous.chart_set_id,
                    "path": str(previous.path),
                }
        out.append(status)
    return {
        "engine": cfg.engine,
        "catzoc_allowance_mode": mode,
        "artifacts": out,
        "auto_build": routing_rt.autobuild.status(),
    }


def _guard(runtime: RoutingRuntime, current: Config, candidate: Config) -> str | None:
    """A bad ``plugins.autorouting`` block is a 422 (``ConfigError``), not a
    409: it is the patch that is wrong, not a busy feature. Then the
    running-build veto (:func:`routing_guard`)."""
    reason = guard_config(candidate)
    if reason is not None:
        raise ConfigError(reason)
    return routing_guard(runtime, current, candidate)


def _cache_dirs(config: Config) -> tuple[CacheDir, ...]:
    # The precomputed `.mivnav` graphs live under `data_root` (Settings →
    # Storage lists them as their own group, not under "Caches & logs").
    return (CacheDir("Routing graphs", mivnav_artifact_dir(config.data_root)),)


FEATURE: Feature[RoutingRuntime] = Feature(
    id="routing",
    routers=(router,),
    build_runtime=build_routing_runtime,
    data_provider=routing_data_provider,
    # Refuse a chart-config/`data_root` PATCH while a `.mivnav` build is
    # running — that patch would close the `OchartsService` the build is
    # still decoding through, and move where it is about to publish. Same
    # hook and same shape as o-charts' own install guard; added after code
    # review found the window. Also validates the plugin's settings block.
    guard=_guard,
    cache_dirs=_cache_dirs,
    # The idle-time auto-build scheduler runs from server start.
    startup=start_routing,
)
