# SPDX-License-Identifier: GPL-2.0-only
"""Planning with the mesh router (``RoutingConfig.engine == "mesh"``).

The search runs on a precomputed triangle mesh of all charts installed, whoever made
them (:mod:`.chart_map`, ``chartcore/src/routing/mesh``), opened from its sealed
files under the policy of :mod:`.artifact_seal`. What it finds is only a proposal:
:func:`plan_on_mesh` then checks every leg against the hard constraints the standard
router obeys, built from the current cells of every installed set under the route
(read from the mesh files, which keep what can stop a boat; decoded where there is
none). A leg that fails is fed back as a place to avoid and the search runs again. A
route that still fails is never returned.

Where two ways that differ in kind (round Skagen, or through the Limfjord)
are close, it gives both, best first, each checked the same way.

It answers or says why not (:class:`MeshUnavailable`); the caller then plans
with the standard router and passes the reason on as a warning. Reasons are:
no usable mesh, an end where none is built, no way through, a
CATZOC allowance (which grows hazards by survey quality; the mesh holds the
charted outlines only), or legs that cannot be made legal.
"""

from __future__ import annotations

import logging
import threading
import time
from collections import Counter
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from dataclasses import dataclass, field, replace
from pathlib import Path

import chartcore

from . import chart_map
from .artifact_seal import artifact_access
from .config import RoutingConfig
from .geo import Point, haversine_m
from .hazards import Timings, _decode_cells, _file_digest, candidates_along
from .mivnav_artifact import UnusableChartSetId, artifact_dir, kept_as, mesh_path
from .sailing import Sailing

log = logging.getLogger(__name__)

#: Searches: the first, and after each failed check.
MAX_ATTEMPTS = 9
#: Of those, how many may go to making another way legal once the best is.
MAX_EXTRA_ATTEMPTS = 2
#: Ways given at most.
MAX_WAYS = 3
#: Searches for a route that is still being dragged about.
LIVE_ATTEMPTS = 2
#: What a course change must save, in metres of pleasant water, per unit of
#: ``turn_cost_weight``: at the default 2.0 about 40 % fewer bends than with next to
#: nothing, for 0.5 % more of everything else.
TURN_M_PER_WEIGHT = 100.0
MIN_TURN_M = 15.0
#: How far an end nobody can sail to may be from the water the route goes to
#: instead, metres.
FAR_M = 50_000.0
#: The last way into (or out of) a harbour, metres: there, where nothing else
#: leads in, water will do that is only maybe deep enough for the bare draught.
APPROACH_M = 3704.0
#: An approach takes over this far before what bars the boat's full demand.
TAKE_OVER_M = 300.0
#: Searches for one approach; once one will do, only one more for a better.
APPROACH_ATTEMPTS = 4
#: What counts as no nearer, metres.
NEARER_M = 20.0
#: Where the charts refuse one spot of a way, it is searched again from this far
#: before to this far after it, metres; so many times at most.
PATCH_M = 10_000.0
PATCH_ATTEMPTS = 3
#: What the new stretch may cost more than the old one, in metres of way, and as
#: a part of the whole: far less than the network is wrong by.
PATCH_WORTH_M = 100.0
PATCH_WORTH = 0.002


class MeshUnavailable(Exception):
    """The mesh router cannot answer; the text says why."""

    #: There may be a way by squares of the map that were not opened.
    elsewhere = False


@dataclass(frozen=True)
class NoWay:
    """What keeps the boat from an end."""

    #: ``end_shallow``, ``start_shallow``, ``land`` (either end) or
    #: ``no_way``: the end is fine but nothing leads there.
    kind: str
    #: The spot that is too shallow, or the end nobody gets to: ``(lon, lat)``.
    at: tuple[float, float] | None = None
    #: Charted depth there, metres: the shallow and the deep end.
    depth_m: float | None = None
    depth_max_m: float | None = None


#: The kinds that no router can do anything about.
SHALLOW = ("end_shallow", "start_shallow")


class NoWayThere(MeshUnavailable):
    """The mesh has both ends, and no way between them for this boat."""

    def __init__(self, text: str, why: NoWay) -> None:
        super().__init__(text)
        self.why = why


@dataclass(frozen=True)
class Course:
    """What a way by the wind looks like when leaving at another time is worked out
    from: ``chartcore.mesh_leaving``."""

    #: ``(lon, lat)``: the line the tacks were laid along.
    points: list[tuple[float, float]]
    relaxed: bool
    #: That way as it was found, before anything was done to it.
    waypoints: list[tuple[float, float]]
    engine: list[bool]


class Gone(Exception):
    """Nobody waits for this route any more."""


@dataclass(frozen=True)
class MeshRoute:
    """A route whose every leg passed the check. ``(lon, lat)`` points."""

    waypoints: list[tuple[float, float]]
    #: Per leg: needs a human's judgement / crosses a "may be deep enough"
    #: depth area.
    check_manually: list[bool]
    depth_band: list[bool]
    #: … is under engine. Only by the wind (:mod:`.sailing`); else all false.
    engine: list[bool]
    start_snap_m: float
    end_snap_m: float
    #: The route begins / ends at the nearest water, too far from where it was
    #: asked to for that to count as the same place.
    start_far: bool = False
    end_far: bool = False
    #: Why, when one is.
    no_way: NoWay | None = None
    #: What it is better at than the best way, and the best than it:
    #: ``chartcore.mesh_route``.
    better: list[str] = field(default_factory=list)
    worse: list[str] = field(default_factory=list)
    #: Only by the wind.
    course: Course | None = None


class Progress:
    """Told how a plan gets on, on the planning thread. This one ignores it."""

    def ways(self, ways: list[tuple[list[tuple[float, float]], bool]]) -> None:
        """The ways as far as they are known, the likely best first: the
        points of each, and whether every leg of it passed the check against
        the charts. Until then it may cross anything. Empty: the last ones
        led nowhere."""

    def gone(self) -> bool:
        """Nobody listens any more: stop at the next chance."""
        return False


class _RouteChecker:
    """Checks routes against the hard constraints of the cells under them."""

    def __init__(self, ocharts, boat: dict, data_root: Path, timings: Timings) -> None:
        self._ocharts = ocharts
        self._boat = boat
        self._data_root = data_root
        self._timings = timings
        #: Ways between the same ends run over much the same charts.
        self._cells: dict[tuple[str, str], object] = {}
        self._ahead: threading.Thread | None = None

    def is_for(self, boat: dict, timings: Timings) -> bool:
        """Of this request, and for this boat?"""
        return self._timings is timings and self._boat == boat

    def read_ahead(self, waypoints: list[tuple[float, float]]) -> None:
        """Read the charts under a line much like the ones to be checked, while
        those are still being worked out. Only the first time."""
        if self._ahead is not None:
            return

        def read() -> None:
            try:
                candidates = candidates_along(self._ocharts, waypoints)
                _decode_cells(self._ocharts, candidates, None, self._loader(candidates))
            except Exception:  # noqa: BLE001 — the check itself says what is wrong
                log.debug("routing: charts not read ahead", exc_info=True)

        self._ahead = threading.Thread(target=read, name="mivnav-routing-charts", daemon=True)
        self._ahead.start()

    def check(self, waypoints: list[tuple[float, float]]):
        t0 = time.monotonic()
        if self._ahead is not None:
            self._ahead.join()
        candidates = candidates_along(self._ocharts, waypoints)
        cells = _decode_cells(self._ocharts, candidates, None, self._loader(candidates))
        self._timings.record("mesh_check_cells", t0, f"{len(cells)} cells")
        t0 = time.monotonic()
        result = chartcore.MeshCheck(cells, **self._boat).check(waypoints)
        self._timings.record("mesh_check", t0, f"{sum(result[0])} of {len(result[0])} legs fail")
        return result

    def reasons(self, waypoints: list[tuple[float, float]]) -> list[tuple]:
        """Why legs need a human's judgement: ``chartcore.MeshCheck.reasons``."""
        candidates = candidates_along(self._ocharts, waypoints)
        cells = _decode_cells(self._ocharts, candidates, None, self._loader(candidates))
        return chartcore.MeshCheck(cells, **self._boat).reasons(waypoints)

    def on_land(self, at: tuple[float, float]) -> bool:
        candidates = candidates_along(self._ocharts, [at, at])
        cells = _decode_cells(self._ocharts, candidates, None, self._loader(candidates))
        return chartcore.MeshCheck(cells, **self._boat).on_land(at)

    def _loader(self, candidates: list[tuple]):
        def name(cs, cell) -> tuple[str, str]:
            return cs.id, kept_as(cell.path)

        self._cells.update(self._kept([c for c in candidates if name(*c) not in self._cells]))

        def load(cs, cell):
            found = self._cells.get(name(cs, cell))
            if found is None:
                found = self._cells[name(cs, cell)] = self._ocharts.load_cell(cs, cell)
            return found

        return load

    def _kept(self, candidates: list[tuple]) -> dict[tuple[str, str], object]:
        """Those of the cells that the mesh files hold: read in a moment,
        where decoding one can take a second. Only from a file made of the
        very chart files installed now."""
        names: dict[str, list[str]] = {}
        sequence = {}
        for cs, cell in candidates:
            names.setdefault(cs.id, []).append(kept_as(cell.path))
            sequence[cs.id] = cs.sequence
        kept = {}
        for set_id, wanted in names.items():
            try:
                path, key = _mesh_file(self._ocharts, self._data_root, set_id)
                cells = chartcore.mesh_cells(
                    path,
                    set_id,
                    sequence[set_id],
                    wanted,
                    key=key,
                    required_depth_m=self._boat["required_depth_m"],
                )
            except (MeshUnavailable, ValueError):
                continue
            kept.update({(set_id, n): c for n, c in zip(wanted, cells) if c is not None})
        return kept


#: Of the last route: its reasons are asked for next, on the charts just read.
#: Only ever one, for it holds tens of MB.
_last_checker: _RouteChecker | None = None

#: Routes being worked out, and who waits for there to be none.
_under_way = threading.Condition()
_routes = 0


@contextmanager
def _holding_the_map() -> Iterator[None]:
    """Around all that picks squares and then uses them, maybe more than once: the map
    kept open does not go meanwhile. One that lost it would open all of it again,
    for itself, and there may be no memory for that.
    """
    global _routes
    with _under_way:
        _routes += 1
    try:
        yield
    finally:
        with _under_way:
            _routes -= 1
            _under_way.notify_all()


def let_go(wait_s: float = 10.0) -> bool:
    """Close every map as soon as no route is on it. ``False``: there was one
    all the time, and nothing is closed."""
    global _home, _last_checker
    with _under_way:
        if not _under_way.wait_for(lambda: _routes == 0, wait_s):
            return False
        _home = _Home()
        _last_checker = None
        chartcore.mesh_cache_clear()
        return True


@_holding_the_map()
def plan_on_mesh(
    ocharts,
    a: Point,
    b: Point,
    required_depth_m: float,
    draft_m: float,
    cfg: RoutingConfig,
    data_root: Path,
    timings: Timings,
    progress: Progress | None = None,
    live: bool = False,
    sail: Sailing | None = None,
) -> list[MeshRoute]:
    """Legal routes from ``a`` to ``b``, else :class:`MeshUnavailable`. The best
    comes first, then other ways worth choosing from, if any. Where the charts
    say a boat cannot go to an end, the route keeps to the nearest water that
    leads to the other (``start_far``, ``end_far``).

    ``live``: the route is being dragged about. Only the best way, and soon.
    ``sail``: by the wind; every tack is a waypoint, and checked like any leg."""
    if cfg.artifact_catzoc_allowance_mode != "off":
        raise MeshUnavailable("it does not support a survey-quality (CATZOC) allowance")
    progress = progress or Progress()
    boat = _boat(cfg, required_depth_m)
    global _last_checker
    checker = _last_checker = _RouteChecker(ocharts, boat, data_root, timings)
    afloat = None
    if draft_m < required_depth_m:
        floats = {**boat, "required_depth_m": draft_m}
        afloat = _RouteChecker(ocharts, floats, data_root, timings)
    whose = boat_and_taste(cfg, required_depth_m)
    squares = _squares(ocharts, data_root, [a, b], whose)

    def plan(squares: Squares) -> list[MeshRoute]:
        look = _depths(squares)
        # Only where a chart says so is an end out of reach; and no other water will
        # do for a spot where the boat runs aground.
        far_m = tuple(
            FAR_M if _is_charted(look, p) and not _aground(look, p, draft_m) else 0.0
            for p in (a, b)
        )
        _opened(squares, whose)
        search = _searcher(boat, cfg, squares, far_m, draft_m, sail)

        def why(route: MeshRoute | None, refused: bool) -> NoWay | None:
            try:
                return _why_not(a, b, route, refused, look, required_depth_m, draft_m, checker)
            except ValueError:  # a file was replaced meanwhile
                return None

        return _on_the_map(a, b, cfg, search, checker, afloat, timings, progress, why, live, sail)

    routes, none = [], None
    try:
        routes = plan(squares)
    except MeshUnavailable as e:
        none = e
    if live:
        if none is not None:
            raise none
        return routes
    # The boat may have to go a far longer way than one that is less deep: is
    # there one farther out, or a shorter one than was found?
    if none is not None:
        elsewhere = none.elsewhere
    else:
        here = chart_map.current(ocharts, data_root, squares[1])
        elsewhere = here.shorter_outside([a, b], _long(routes[0]), _searched(squares, whose))
    if elsewhere:
        wide = _squares(ocharts, data_root, [a, b], whose, wide=True)
        if not frozenset(wide[0]) <= _searched(squares, whose):
            t0 = time.monotonic()
            try:
                farther = plan(wide)
                if none is not None or _long(farther[0]) < _long(routes[0]):
                    routes, none = farther, None
            except MeshUnavailable as e:
                none = none and e
            timings.record("mesh_wide", t0, f"{len(wide[0])} squares")
    if none is not None:
        raise none
    return routes


def _long(route: MeshRoute) -> float:
    return sum(_m(p, q) for p, q in zip(route.waypoints, route.waypoints[1:]))


@dataclass(frozen=True)
class CheckReason:
    """One thing on the charts that makes a leg one to check by eye."""

    leg: int
    #: ``depth``, ``sounding``, ``wreck``, ``rock``, ``obstruction``,
    #: ``unsurveyed`` or ``bridge``.
    what: str
    #: Charted depth, metres; of a bridge the clearance when closed.
    least_m: float | None
    #: The deep end of a depth charted as a range.
    most_m: float | None
    #: ``(lon, lat)``.
    at: tuple[float, float]


def check_reasons(
    ocharts,
    points: list[tuple[float, float]],
    flagged: list[bool],
    required_depth_m: float,
    cfg: RoutingConfig,
    data_root: Path,
    timings: Timings,
) -> list[CheckReason]:
    """What is charted on the ``flagged`` legs of a route, whichever router
    made it. A leg with nothing here was flagged for want of a chart."""
    boat = _boat(cfg, required_depth_m)
    checker = _last_checker
    if checker is None or not checker.is_for(boat, timings):
        checker = _RouteChecker(ocharts, boat, data_root, timings)
    out: list[CheckReason] = []
    first = 0
    while first < len(flagged):
        end = first
        while end < len(flagged) and flagged[end]:
            end += 1
        if end > first:
            found = checker.reasons(points[first : end + 1])
            out += [CheckReason(first + leg, *rest) for leg, *rest in found]
        first = end + 1
    return out


#: Files and the key to them.
Squares = tuple[list[chart_map.File], bytes | None]
#: The squares opened last for a trip.
_open_now: list[chart_map.File] = []


@dataclass(frozen=True)
class _Home:
    """The map kept open round the boat (:mod:`.ready`), and for which boat."""

    files: frozenset[chart_map.File] = frozenset()
    boat: dict | None = None


_home = _Home()


def keep_home(squares: Squares, boat: dict, threads: int) -> bool:
    """Keep these squares open from now on, for ``boat``
    (:func:`boat_and_taste`). ``ValueError`` when they cannot be used,
    ``False`` when routes kept the ones before in use."""
    global _home
    if not let_go():
        return False
    files, key = squares
    chartcore.mesh_open_home(files, chartcore.MeshBoat(**boat), threads, key=key)
    _home = _Home(frozenset(files), boat)
    return True


def open_charts(ocharts, data_root: Path) -> None:
    """Have at hand what every first check would wait for: the files the charts
    are kept in, and which charts two sets share."""
    names: Counter[str] = Counter()
    for set_id, cs in ocharts.sets().items():
        names.update(c.path.name for c in cs.cells)
        try:
            path, key = _mesh_file(ocharts, data_root, set_id)
            chartcore.mesh_cells(path, set_id, cs.sequence, [], key=key, required_depth_m=0.0)
        except (MeshUnavailable, ValueError):  # its charts are read one by one
            continue
    for cs in ocharts.sets().values():
        for cell in cs.cells:
            if names[cell.path.name] > 1:
                _file_digest(cell.path)


def _squares(
    ocharts, data_root: Path, points: list[Point], boat: dict | None = None, wide: bool = False
) -> Squares:
    """The part of the map for a trip by ``points``. ``boat``: if its water is
    wanted, not only the depths."""
    key = map_key(ocharts, data_root)
    here = chart_map.current(ocharts, data_root, key)
    home = _home
    at_home = home.files if boat in (None, home.boat) and chartcore.mesh_has_home() else ()
    files = here.for_trip(points, _open_now, wide, at_home)
    if not files:
        if not all(here.is_charted(p) for p in points):
            raise MeshUnavailable("no installed chart covers both ends of this trip")
        raise MeshUnavailable("its routing map is not built yet from the charts installed now")
    return files, key


def _searched(squares: Squares, boat: dict | None) -> frozenset[chart_map.File]:
    """All that is looked at when these are asked for: the map kept open counts
    only if it is for this ``boat``, or if only depths are wanted."""
    files = frozenset(squares[0])
    home = _home
    return home.files if boat in (None, home.boat) and files <= home.files else files


def _opened(squares: Squares, boat: dict | None) -> None:
    global _open_now
    if _searched(squares, boat) != _home.files:
        _open_now = squares[0]


def _depths(squares: Squares):
    """``look(points, skip_m=0, if_open=False)``: ``chartcore.mesh_profile`` on
    these squares."""
    files, key = squares

    def look(points, skip_m: float = 0.0, if_open: bool = False) -> dict | None:
        return chartcore.mesh_profile(files, points, key=key, skip_m=skip_m, if_open=if_open)

    return look


def _is_charted(look, p: Point) -> bool:
    try:
        return look([(p.lon, p.lat)])["end"] != "unknown"
    except ValueError:  # the search says what is wrong with the file
        return False


def _too_shallow(ground, draft_m: float) -> bool:
    """Not even the deep end of this charted depth floats the boat. Water charted
    exactly as deep as the draft does."""
    if isinstance(ground, str):
        return False
    return ground[0] < draft_m - 1e-6 and ground[1] <= draft_m


def _aground(look, p: Point, draft_m: float) -> bool:
    try:
        ground = look([(p.lon, p.lat)])["end"]
    except ValueError:  # the search says what is wrong with the file
        return False
    return _too_shallow(ground, draft_m)


def _why_not(
    a: Point,
    b: Point,
    route: MeshRoute | None,
    refused: bool,
    look,
    need_m: float,
    draft_m: float,
    checker: _RouteChecker,
) -> NoWay | None:
    """What is wrong with the ends ``route`` does not get to; with either when
    there is none, or the charts ``refused`` it. ``None``: an end is on no
    chart of this mesh, so it has no say. An end is too shallow when not even
    the deep end of its charted depth floats the boat."""
    ends = [
        # kind, where it was asked for, the water it was moved to, too far off
        ("end_shallow", (b.lon, b.lat), route and route.waypoints[-1], route and route.end_far),
        ("start_shallow", (a.lon, a.lat), route and route.waypoints[0], route and route.start_far),
    ]
    if route is None and "unknown" in (look([at])["end"] for _, at, _, _ in ends):
        return None
    grounds = [(shallow, at, look([at])["end"]) for shallow, at, _, _ in ends]
    aground = [
        NoWay(shallow, at, *ground)
        for shallow, at, ground in grounds
        if _too_shallow(ground, draft_m)
    ]
    if route is not None and not refused:
        ends = [e for e in ends if e[3]]
    elif aground:
        return aground[0]
    for shallow, at, water, far in ends:
        if look([at])["end"] != "never":
            continue
        if water is None or far:
            if checker.on_land(at):
                return NoWay("land", at)
            continue
        # On the quay: the water beside it counts.
        ground = look([water])["end"]
        if _too_shallow(ground, draft_m):
            return NoWay(shallow, water, *ground)
    # Good water that nothing leads to: from where the boat runs aground, or
    # name what lies before it.
    if aground:
        return aground[0]
    for _, at, water, far in ends:
        if water is not None and far:
            least = look([water, at])["least"]
            if least is not None and least[0] < need_m - 1e-6:
                return NoWay("no_way", least[1], least[0])
            return NoWay("no_way", at)
    return NoWay("no_way")


@dataclass(frozen=True)
class DepthProfile:
    #: Least charted depth, metres, and where ``(lon, lat)``.
    least: tuple[float, tuple[float, float]] | None
    #: The first spot on land, a structure or a danger of unknown depth.
    blocked: tuple[float, float] | None
    #: Part of the line has no charted depth.
    unknown: bool
    #: Charted depth at the last point: the shallow and the deep end.
    end_depth_m: tuple[float, float] | None
    end_on_land: bool


@_holding_the_map()
def depth_profile(
    ocharts,
    points: list[Point],
    skip_m: float,
    required_depth_m: float,
    cfg: RoutingConfig,
    data_root: Path,
    turn,
) -> DepthProfile | None:
    """What the charts say of the depth along ``points``, from the squares that
    are open if they do, else from those round it, opened inside ``turn()``.
    ``None``: no map here."""
    line = [(p.lon, p.lat) for p in points]
    try:
        squares = _squares(ocharts, data_root, points)
        look = _depths(squares)
        found = look(line, skip_m, if_open=True)
        if found is None:
            with turn():
                found = look(line, skip_m)
                _opened(squares, None)
    except (MeshUnavailable, ValueError):
        return None
    if found is None:
        return None
    end = found["end"]
    boat = _boat(cfg, required_depth_m)
    checker = _RouteChecker(ocharts, boat, data_root, Timings())
    return DepthProfile(
        least=found["least"],
        blocked=found["blocked"],
        unknown=found["unknown"],
        end_depth_m=None if isinstance(end, str) else end,
        end_on_land=end == "never" and checker.on_land(line[-1]),
    )


@_holding_the_map()
def prepare_mesh(
    ocharts, required_depth_m: float, cfg: RoutingConfig, data_root: Path, points: list[Point]
) -> Squares:
    """Open the map round ``points`` with this boat's water on it, which the
    first route would otherwise wait for. :class:`MeshUnavailable` when it
    cannot."""
    whose = boat_and_taste(cfg, required_depth_m)
    squares = _squares(ocharts, data_root, points, whose)
    search = _searcher(_boat(cfg, required_depth_m), cfg, squares)
    try:
        search((0.0, 0.0), (0.0, 0.0), [], 0)
    except ValueError as e:
        raise MeshUnavailable(f"the routing map cannot be used ({e})") from e
    _opened(squares, whose)
    return squares


@_holding_the_map()
def leaving_at(
    ocharts,
    course: list[tuple[float, float]],
    relaxed: bool,
    departs: list[float],
    sail: Sailing,
    careful: bool,
    required_depth_m: float,
    cfg: RoutingConfig,
    data_root: Path,
) -> list[tuple[float, float, int, tuple[float, bool] | None]] | None:
    """What a trip along ``course`` (:class:`Course`) is like when leaving at each of
    ``departs``: seconds, those under engine, tacks, the most wind and whether that is
    too much. ``None``: this boat cannot sail it. :class:`MeshUnavailable`: no map."""
    whose = boat_and_taste(cfg, required_depth_m)
    ends = [Point(lat, lon) for lon, lat in (course[0], course[-1])]
    squares = _squares(ocharts, data_root, ends, whose)
    files, key = squares
    try:
        found = chartcore.mesh_leaving(
            files,
            chartcore.MeshBoat(**whose),
            course,
            sail.weather,
            departs,
            key=key,
            relaxed=relaxed,
            rounds=3 if careful else 0,
        )
    except ValueError as e:
        raise MeshUnavailable(f"the routing map cannot be used ({e})") from e
    _opened(squares, whose)
    return found


def _boat(cfg: RoutingConfig, required_depth_m: float) -> dict:
    return {
        "required_depth_m": required_depth_m,
        "required_air_draft_m": cfg.air_draft_m,
        "lateral_margin_m": cfg.lateral_margin_m,
        "allow_restricted_entry": cfg.artifact_allow_restricted_entry,
    }


def boat_and_taste(cfg: RoutingConfig, required_depth_m: float) -> dict:
    """All that a boat's water on the map depends on: ``chartcore.MeshBoat``'s
    arguments."""
    return {**_boat(cfg, required_depth_m), **_taste(cfg)}


def _taste(cfg: RoutingConfig) -> dict:
    return {
        "iala_region": cfg.iala_region,
        "avoid_depth_m": cfg.avoid_depth_below_m,
        "avoid_depth_weight": cfg.avoid_depth_weight,
        "prefer_depth_m": cfg.soft_prefer_depth_below_m,
        "prefer_depth_weight": cfg.soft_prefer_depth_weight,
        "shallow_avoidance_radius_m": cfg.shallow_avoidance_radius_m,
        "shallow_avoidance_weight": cfg.shallow_avoidance_weight,
        "buoyage_avoidance_radius_m": cfg.buoyage_avoidance_radius_m,
        "buoyage_avoidance_weight": cfg.buoyage_avoidance_weight,
        "tss_avoidance_weight": cfg.tss_avoidance_weight,
        "caution_area_avoidance_weight": cfg.caution_area_avoidance_weight,
        "low_confidence_survey_avoidance_weight": cfg.low_confidence_survey_avoidance_weight,
        "turn_m": max(cfg.turn_cost_weight * TURN_M_PER_WEIGHT, MIN_TURN_M),
    }


def map_key(ocharts, data_root: Path) -> bytes | None:
    """The key to the map. Without one only free charts are in it."""
    key = None
    for set_id in ocharts.sets():
        key, locked = artifact_access(ocharts, set_id, artifact_dir(data_root))
        if locked is not None:
            raise MeshUnavailable(locked)
    return key


def _mesh_file(ocharts, data_root: Path, set_id: str) -> tuple[Path, bytes | None]:
    """A chart set's kept charts and the key to them."""
    try:
        path = mesh_path(data_root, set_id)
    except UnusableChartSetId as e:
        raise MeshUnavailable(str(e)) from e
    key, locked = artifact_access(ocharts, set_id, artifact_dir(data_root))
    if locked is not None:
        raise MeshUnavailable(locked)
    if not path.exists():
        raise MeshUnavailable("its charts are not kept yet")
    return path, key


def _searcher(
    boat: dict,
    cfg: RoutingConfig,
    squares: Squares,
    far_m: tuple[float, float] = (0.0, 0.0),
    draft_m: float | None = None,
    sail: Sailing | None = None,
):
    """``search(start, end, avoid, max_ways, sketch, approaching, after_s)`` on these
    squares, points as ``(lon, lat)``: ``chartcore.mesh_route`` for this boat and
    settings. ``after_s``: begun so long after leaving. An approach is under engine."""
    files, key = squares

    def search(start, end, avoid, max_ways, sketch=None, approaching=None, after_s=0.0) -> dict:
        # An approach is always searched towards its end, 0 the route's start.
        reach_m = far_m if approaching is None else (0.0, min(far_m[approaching], APPROACH_M))
        by_wind = sail is not None and approaching is None
        found = chartcore.mesh_route(
            files,
            start,
            end,
            key=key,
            avoid=avoid,
            snap_m=_snap_m(cfg),
            reach_m=reach_m,
            bare_depth_m=draft_m,
            approaching=approaching is not None,
            **boat,
            **_taste(cfg),
            max_ways=max_ways,
            sketch=sketch,
            weather=sail.after(after_s) if sail is not None and by_wind else None,
        )
        if sail is not None and not by_wind:
            for way in found.get("ways", []):
                way["engine"] = [True] * len(way["engine"])
        return found

    return search


def _snap_m(cfg: RoutingConfig) -> float:
    return max(cfg.artifact_endpoint_grace_radius_m, 1.0)


@dataclass(frozen=True)
class _Checked:
    """A line and what the charts say of it, by leg."""

    points: list[tuple[float, float]]
    manual: list[bool]
    band: list[bool]
    blocked: list[bool]
    engine: list[bool]
    #: Where.
    hits: list[tuple[float, float]]

    @property
    def failing(self) -> int:
        return sum(self.blocked)

    def turned(self) -> _Checked:
        return replace(
            self,
            points=self.points[::-1],
            manual=self.manual[::-1],
            band=self.band[::-1],
            blocked=self.blocked[::-1],
            engine=self.engine[::-1],
        )


def _look_at(
    checker: _RouteChecker, points: list[tuple[float, float]], engine: list[bool] | None = None
) -> _Checked:
    blocked, band, manual, hits = checker.check(points)
    manual = [m or d for m, d in zip(manual, band)]
    return _Checked(points, manual, band, blocked, engine or [False] * len(manual), hits)


def _m(p: tuple[float, float], q: tuple[float, float]) -> float:
    return haversine_m(Point(p[1], p[0]), Point(q[1], q[0]))


def _way_to_go(points: list[tuple[float, float]], at: tuple[float, float]) -> float:
    """Metres of way from ``at``, a spot on the line, to its last point."""
    best, off_least = 0.0, float("inf")
    left = 0.0
    for p, q in zip(points[-2::-1], points[:0:-1]):
        long = _m(p, q)
        off = _m(p, at) + _m(at, q) - long
        if off < off_least:
            best, off_least = left + _m(at, q), off
        left += long
    return best


def _cut(line: _Checked, left_m: float) -> _Checked:
    """``line`` without its last ``left_m`` metres."""
    points = list(line.points)
    while len(points) > 1:
        long = _m(points[-2], points[-1])
        if long > left_m:
            t = left_m / long
            (x, y), (u, v) = points[-1], points[-2]
            points[-1] = (x + (u - x) * t, y + (v - y) * t)
            break
        left_m -= long
        points.pop()
    legs = len(points) - 1
    return _Checked(
        points,
        line.manual[:legs],
        line.band[:legs],
        line.blocked[:legs],
        line.engine[:legs],
        line.hits,
    )


def _approach(search, checker, afloat, end: int, start, to) -> _Checked | None:
    """From ``start``, deep enough, into ``to``, by water that may at least float
    the boat. What the full demand forbids is gone round if it can be."""
    avoid: list[tuple[float, float]] = []
    best: tuple[int, _Checked] | None = None
    for _ in range(APPROACH_ATTEMPTS):
        had = best
        found = search(start, to, avoid, 1, None, end)
        if "ways" not in found:
            break
        way = found["ways"][0]
        if best is not None and way["end_snap_m"] > _m(to, best[1].points[-1]) + NEARER_M:
            break  # stopping short is no way round
        points, engine = way["waypoints"], way["engine"]
        if _m(start, points[0]) > 1.0:
            points, engine = [start, *points], [engine[0], *engine]
        full = _look_at(checker, points, engine)
        if not full.failing:
            return full
        bare = _look_at(afloat, points, engine)
        if bare.failing:
            avoid.extend(bare.hits)
            continue
        if best is None or len(full.hits) < best[0]:
            manual = [m or x for m, x in zip(full.manual, full.blocked)]
            band = [d or x for d, x in zip(full.band, full.blocked)]
            best = len(full.hits), _Checked(points, manual, band, bare.blocked, engine, [])
        if had is not None:
            break
        avoid.extend(full.hits)
    return best and best[1]


def _joined(line: _Checked, last: _Checked, checker, by_wind: bool = False) -> _Checked:
    """``line`` and on along ``last``, which starts where it ends."""
    seam = len(line.points) - 1
    joined = _Checked(
        line.points + last.points[1:],
        line.manual + last.manual,
        line.band + last.band,
        line.blocked + last.blocked,
        line.engine + last.engine,
        [],
    )
    # Under sail another course is another speed, and the turn may be a tack.
    alike = not by_wind or (0 < seam < len(joined.engine) and all(joined.engine[seam - 1 : seam + 1]))
    if 0 < seam < len(joined.points) - 1 and alike:
        # Where they meet is seldom a place to turn.
        ends = [joined.points[seam - 1], joined.points[seam + 1]]
        past = _look_at(checker, ends, [joined.engine[seam]])
        if not past.failing and past.manual[0] <= joined.manual[seam]:
            at = slice(seam - 1, seam + 1)
            joined.points.pop(seam)
            joined.manual[at] = past.manual
            joined.band[at] = past.band
            joined.blocked[at] = past.blocked
            joined.engine[at] = past.engine
    return joined


def _patched(line: _Checked, asked, search, checker, sail: Sailing | None = None) -> _Checked:
    """``line`` with a new stretch round the one place where the charts refuse
    it, so that the whole way need not be searched again for a few metres of
    it. Unchanged when that place is not small, or the way past it is so much
    dearer that another way altogether may be better."""
    long = sum(_m(p, q) for p, q in zip(line.points, line.points[1:]))
    first, last = (_way_to_go(line.points, line.hits[i]) for i in (0, -1))
    from_m, to_m = first + PATCH_M, last - PATCH_M
    if first - last > PATCH_M or (from_m >= long and to_m <= 0):
        return line
    clear = replace(line, blocked=[False] * len(line.blocked), hits=[])
    head = _cut(clear, from_m) if from_m < long else None
    tail = _cut(clear.turned(), long - to_m).turned() if to_m > 0 else None
    ends = head.points[-1] if head else asked[0], tail.points[0] if tail else asked[1]

    after_s = sail.takes(head.points, head.engine) if sail and head else 0.0

    def stretch(avoid: list[tuple[float, float]]) -> dict | None:
        ways = search(*ends, avoid, 1, after_s=after_s).get("ways")
        return ways[0] if ways else None

    def moved(way: dict) -> float:
        return way["start_snap_m"] + way["end_snap_m"]

    avoid = list(line.hits)
    with ThreadPoolExecutor(1, "mivnav-routing-patch") as other:
        old = other.submit(stretch, [])
        way = stretch(avoid)
        before = old.result()
    for attempt in range(PATCH_ATTEMPTS):
        if attempt:
            way = stretch(avoid)
        if (
            way is None
            or before is None
            or way["worth_m"] > before["worth_m"] + PATCH_WORTH_M + PATCH_WORTH * long
            or moved(way) > moved(before) + NEARER_M
            or way["relaxed"] > before["relaxed"]
        ):
            return line
        new = _look_at(checker, way["waypoints"], way["engine"])
        if new.failing:
            avoid.extend(new.hits)
            continue
        # A cut is on the water already, so the stretch starts and ends there.
        if (head and _m(ends[0], new.points[0]) > 1.0) or (
            tail and _m(ends[1], new.points[-1]) > 1.0
        ):
            return line
        by_wind = sail is not None
        out = _joined(head, new, checker, by_wind) if head else new
        return _joined(out, tail, checker, by_wind) if tail else out
    return line


def _eased(
    line: _Checked, asked, gates, search, checker, afloat, by_wind: bool = False
) -> _Checked:
    """``line`` with a new last stretch where it stops at one of the ``gates``
    (start, end) or the full demand is refused near an end; unchanged when that
    does not make it good. ``asked``: the ends asked for."""
    # Refused spots belong to the nearer end.
    long = sum(_m(p, q) for p, q in zip(line.points, line.points[1:]))
    togo = [_way_to_go(line.points, h) for h in line.hits]
    near = [[long - m for m in togo if m > long / 2], [m for m in togo if m <= long / 2]]
    if any(m > APPROACH_M for ms in near for m in ms):
        return line
    # Every refused spot is cut off below.
    out = replace(line, blocked=[False] * len(line.blocked), hits=[])
    for end in (1, 0):
        if not near[end] and gates[end] is None:
            continue
        left = min(max(near[end]) + TAKE_OVER_M, APPROACH_M, long / 2) if near[end] else 0.0
        way = out if end else out.turned()
        way = _cut(way, left)
        last = _approach(search, checker, afloat, end, way.points[-1], asked[end])
        if last is None:
            return line
        joined = _joined(way, last, checker, by_wind)
        out = joined if end else joined.turned()
    return out


def _on_the_map(
    a, b, cfg, search, checker, afloat, timings, progress, why, live, sail=None
) -> list[MeshRoute]:
    """``checker``: for all the depth asked for; ``afloat``: for the bare
    draught, if that is less. ``why(route, refused)``: :func:`_why_not`."""
    asked = ((a.lon, a.lat), (b.lon, b.lat))
    snap_m = _snap_m(cfg)

    def explained(route: MeshRoute) -> MeshRoute:
        if not (route.start_far or route.end_far):
            return route
        reason = why(route, False)
        if reason is not None and reason.kind in SHALLOW:
            raise NoWayThere("the boat would run aground at an end", reason)
        return replace(route, no_way=reason)

    def nowhere(text: str, route: MeshRoute | None = None) -> MeshUnavailable:
        reason = why(route, True)
        none = MeshUnavailable(text) if reason is None else NoWayThere(text, reason)
        none.elsewhere = found.get("elsewhere", True)
        return none

    def checked(way: dict) -> tuple[MeshRoute, int, list]:
        """The route, how many of its legs fail, and where."""
        line = _look_at(checker, way["waypoints"], way["engine"])
        start_m, end_m = way["start_snap_m"], way["end_snap_m"]
        if line.failing and not any(gates):
            t0 = time.monotonic()
            was = line
            line = _patched(line, asked, search, checker, sail)
            timings.record("mesh_patch", t0, "no" if line is was else "done")
            # Its ends move no more than a little: measured again.
            if line is not was:
                start_m, end_m = _m(asked[0], line.points[0]), _m(asked[1], line.points[-1])
        if afloat is not None and (line.failing or any(gates)):
            t0 = time.monotonic()
            line = _eased(line, asked, gates, search, checker, afloat, sail is not None)
            if any(gates) or not line.failing:
                start_m, end_m = _m(asked[0], line.points[0]), _m(asked[1], line.points[-1])
            timings.record("mesh_approach", t0)
        route = MeshRoute(
            waypoints=line.points,
            check_manually=line.manual,
            depth_band=line.band,
            engine=line.engine,
            start_snap_m=start_m,
            end_snap_m=end_m,
            start_far=start_m > snap_m,
            end_far=end_m > snap_m,
            better=way["better"],
            worse=way["worse"],
            course=Course(way["course"], way["relaxed"], way["waypoints"], way["engine"])
            if way.get("course")
            else None,
        )
        return route, line.failing, line.hits

    def sketched(ways: list) -> None:
        if ways and not live:
            checker.read_ahead(ways[0])
        progress.ways([(w, False) for w in ways])

    gates = (None, None)
    avoid: list[tuple[float, float]] = []
    failing = extra = 0
    refused_route: MeshRoute | None = None
    dead_end = False
    legal: list[MeshRoute] = []
    for attempt in range(LIVE_ATTEMPTS if live else MAX_ATTEMPTS):
        if progress.gone():
            raise Gone
        t0 = time.monotonic()
        try:
            # Once a way has passed, nothing less is shown any more.
            sketch = None if legal else sketched
            found = search(*asked, avoid, 1 if live else MAX_WAYS, sketch)
        except ValueError as e:  # stale, foreign, damaged, …
            raise MeshUnavailable(f"the routing map cannot be used ({e})") from e
        no_route, gates = found.get("no_route"), found["gates"]
        ways = found.get("ways", [])
        detail = no_route or ", ".join(f"{len(w['waypoints']) - 1} legs" for w in ways)
        timings.record("mesh_search", t0, f"try {attempt + 1}: {detail}")
        if no_route is not None:
            if legal or failing:
                dead_end = True
                break
            if no_route == "not_connected":
                raise nowhere(
                    "no water deep enough for this boat connects the start and the "
                    f"destination, or one of them is over {_snap_m(cfg):.0f} m from such water"
                )
            raise nowhere("no way through for this boat")
        best, failing, points = checked(ways[0])
        if failing:
            if legal:
                break
            avoid.extend(points)
            refused_route = best
            continue
        routes, refused = [best], []
        shown = [(best.waypoints, True), *((w["waypoints"], False) for w in ways[1:])]
        if not legal:
            progress.ways(shown)
        for i, way in enumerate(ways[1:], 1):
            route, fails, points = checked(way)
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
        return [explained(r) for r in legal]
    text = f"{failing} leg(s) of its route cross charted danger and could not be moved clear"
    if not dead_end:
        raise MeshUnavailable(text)
    raise nowhere(text, refused_route)
