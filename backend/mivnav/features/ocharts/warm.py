# SPDX-License-Identifier: GPL-2.0-only
"""Background warming of the overview cells: precomputes the small set of
coarse, shared cells so a viewport's decodes are already done when it asks,
without competing with a live request for the daemon. After the cell sweep
the same thread pre-renders ``/tiles/all`` into the disk tile cache, once per
disk version, on a few low-priority worker threads, each yielding after every
render behind a longer idle grace. See
docs/architecture/ocharts-warm.md for the measured decode-cost rationale.
"""

from __future__ import annotations

import logging
import math
import os
import threading
import time
from collections.abc import Callable
from typing import TYPE_CHECKING

import chartcore


if TYPE_CHECKING:  # only the types cycle
    from .service import OchartsService
    from .sets import CellInfo, OchartsSet

log = logging.getLogger(__name__)

# The coarsest zoom worth warming for — see docs/architecture/ocharts-warm.md.
OVERVIEW_ZOOM = 10

# How far out of its native band a cell must reach to be worth *warming*.
# Deliberately TIGHTER than and decoupled from the serving reach
# (:data:`~.service.DEFAULT_OVER_ZOOM`) — see docs/architecture/ocharts-warm.md.
WARM_DETAIL_HEADROOM = 4

# No warm decode starts within this long of a tile request. Past the gap
# between one viewport's tiles or two pan frames, so an interacting user
# holds the warmer off continuously, but it resumes as soon as they stop.
IDLE_GRACE = 1.0

# Between sweeps. A sweep is `len(plan)` dict lookups, so this only bounds
# how soon a newly installed set gets warmed.
SWEEP_INTERVAL = 60.0

# Extra quiet before the *first* decode: identifying a national set on cold
# start is a header read per cell through the daemon (391, ~1.3s) before
# anything marks itself "in flight" — see docs/architecture/ocharts-warm.md.
STARTUP_GRACE = 5.0

# Pre-rendering starts at this zoom (nobody browses charts coarser than
# the whole of Denmark; the journal shows z3 requested once in 3 days).
PRETILE_MIN_ZOOM = 4

# Planning (and carrying tiles over to a new disk version) runs in Python, and
# planning once held the GIL for 63-85% of samples while requests stalled for
# 8-15 s (py-spy, 2026-10-31). So both work in slices and rest between them.
# Planning asks each cell only about the tiles in its own extent, so it is no
# longer tiles x cells (2 h 07 min on the Pi with 1,279 cells, 2026-11-01).
PLAN_SLICE_S = 0.01
PLAN_REST_S = 0.01

# Between sweeps the thread looks this often for a changed disk version (a
# chart install or update), so carry-over starts within seconds rather than
# after a whole SWEEP_INTERVAL of rendering into an empty directory.
VERSION_POLL_S = 5.0

# Quiet required before each pre-render — see "Pre-rendering tiles".
PRETILE_IDLE_GRACE = 10.0

# From this zoom the pre-render runs `pretile_workers()` tiles at once, one
# thread each. Coarser tiles are few but composite up to 128 cells, so they
# go one at a time, each spread over `ocharts.parallelism` threads: several at
# once would queue in the render gate ahead of a user's request.
PRETILE_PARALLEL_FROM_ZOOM = 8

# Tiles a worker takes from the plan at a time.
PRETILE_BATCH = 16

# How often a running pre-render looks for a changed disk version.
PRETILE_VERSION_CHECK_S = 1.0

# Worker threads run at this niceness, so SignalK and user requests win the
# CPU whenever they want it.
PRETILE_NICE = 10


def pretile_workers() -> int:
    """All cores but one (3 on the boat's Pi): the spare one keeps the
    event loop and SignalK responsive. At most 8, as memory goes with it."""
    return min(max(1, (os.cpu_count() or 1) - 1), 8)


class CellWarmer:
    """The service's background cell-warming thread. See the module docs."""

    def __init__(
        self,
        service: OchartsService,
        overview_zoom: int = OVERVIEW_ZOOM,
        idle_grace: float = IDLE_GRACE,
        sweep_interval: float = SWEEP_INTERVAL,
        startup_grace: float = STARTUP_GRACE,
    ) -> None:
        self._service = service
        self.overview_zoom = overview_zoom
        self.idle_grace = idle_grace
        self.sweep_interval = sweep_interval
        self.startup_grace = startup_grace
        self._thread: threading.Thread | None = None
        self._stop = threading.Event()
        # "now" not "never": the service is built lazily by the first tile
        # request, so construction *is* activity and the first grace is owed.
        self._last_request = time.monotonic()
        self._in_flight = 0
        # Guards only the pair above; never held across a decode, so a
        # request path can never wait on the warmer's work.
        self._busy_lock = threading.Lock()
        self.state = "not started"
        self.pretile: dict = {"state": "not started", "total": 0, "done": 0, "rendered": 0, "failed": 0}
        self._pretile_plan: tuple[str, list[tuple[int, int, int]]] | None = None
        self._pruned_version: str | None = None
        self.warmed = 0
        self.failed = 0
        self.sweeps = 0

    def start(self) -> None:
        if self._thread is not None:
            return
        self.state = "starting"
        self._thread = threading.Thread(target=self._run, name="ocharts-warm", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        """Ask the thread to finish and wait for it (idempotent). Joining
        first keeps teardown from racing a decode against
        ``OchartsService.close`` killing its own oexserverd."""
        self._stop.set()
        thread, self._thread = self._thread, None
        if thread is not None:
            thread.join(timeout=30.0)
        self.state = "stopped"

    def note_request(self) -> None:
        """A tile request, or a route, has started. Pair with :meth:`note_done`."""
        with self._busy_lock:
            self._in_flight += 1

    def note_done(self) -> None:
        """A tile request has finished; the idle grace runs from here."""
        with self._busy_lock:
            self._in_flight -= 1
            self._last_request = time.monotonic()

    def _idle_for(self, grace: float | None = None) -> float:
        """Seconds until warming is allowed; > 0 means wait that long. Needs
        both the in-flight counter and the timestamp — a timestamp alone
        would let the warmer take the daemon mid-request on a slow tile."""
        grace = self.idle_grace if grace is None else grace
        with self._busy_lock:
            if self._in_flight > 0:
                # positive whatever the grace: in flight always means wait
                return max(grace, 0.05)
            return self._last_request + grace - time.monotonic()

    def status(self) -> dict:
        return {
            "state": self.state,
            "warmed": self.warmed,
            "failed": self.failed,
            "sweeps": self.sweeps,
            "overview_zoom": self.overview_zoom,
            "pretile": dict(self.pretile),
        }

    def _run(self) -> None:
        if self._stop.wait(self.startup_grace):
            return
        while not self._stop.is_set():
            # Oversized ends the overview warming for good, but not the
            # pre-render: that writes tiles to disk and needs no cells held.
            if self.state != "oversized":
                try:
                    self._sweep()
                except Exception:  # noqa: BLE001 — a warm failure must never kill the thread
                    log.exception("o-charts cell warming sweep failed")
                    self.state = "error"
            try:
                self._pretile_sweep()
            except Exception:  # noqa: BLE001 — same isolation as the cell sweep
                log.exception("o-charts tile pre-render sweep failed")
                self.pretile["state"] = "error"
            self.sweeps += 1
            if self._rest_between_sweeps():
                return
        self.state = "stopped"

    def _rest_between_sweeps(self) -> bool:
        """Wait out the sweep interval, ending early if the disk version
        moves. True when asked to stop."""
        deadline = time.monotonic() + self.sweep_interval
        version = getattr(self._service, "disk_version", None)
        disk = getattr(self._service, "disk_tiles", None)
        locked = disk is not None and getattr(disk, "configured", False) and not disk.enabled
        while (remaining := deadline - time.monotonic()) > 0:
            if self._stop.wait(min(remaining, VERSION_POLL_S)):
                return True
            if locked and disk.enabled:
                return False  # the licence check just opened the store
            if version is not None and self._pruned_version is not None:
                try:
                    if version() != self._pruned_version:
                        return False
                except Exception:  # noqa: BLE001 — the next sweep reports it
                    return False
        return False

    def _rest(self, deadline: list[float]) -> bool:
        """Rest once the current slice has run out, and for as long as
        someone waits for a request; True when stopping.
        ``deadline`` is a one-element box so callers share the slice."""
        if time.monotonic() < deadline[0]:
            return False
        # Blocks without the GIL, and a shutdown needn't wait for the work.
        if self._stop.wait(PLAN_REST_S) or not self._await_idle(0):
            return True
        deadline[0] = time.monotonic() + PLAN_SLICE_S
        return False

    def _sweep(self) -> None:
        plan = self._plan()
        if not plan:
            self.state = "nothing to warm"
            return
        warmed_now = []
        for cs, cell in plan:
            key = self._service.cell_key(cs, cell)
            if self._service.cells.touch(key):
                continue  # already held; touching it is what keeps it held
            if not self._await_idle():
                return  # stopping
            if self._warm(cs, cell):
                warmed_now.append(key)
        # Did the plan evict itself while laying itself down? Then warming
        # it is a treadmill rather than a win — see the module docs.
        if any(not self._service.cells.touch(k) for k in warmed_now):
            self.state = "oversized"
            log.warning(
                "o-charts warming stopped: the %d overview cells of the installed sets "
                "evicted each other before the sweep finished, so they do not fit "
                "ocharts.cell_budget_bytes (%d bytes) and warming them would only churn. "
                "Raise the budget to warm them; serving is unaffected.",
                len(plan),
                self._service.cells.budget,
            )
            return
        self.state = "warm"

    def _plan(self) -> list[tuple[OchartsSet, CellInfo]]:
        """Every installed set's overview cells, coarsest first — the order
        a viewport is certain to want them in, and the order that makes a
        partial (interrupted) sweep still useful."""
        plan: list[tuple[OchartsSet, CellInfo]] = []
        for cs in self._service.sets().values():
            for cell in cs.cells:
                if cell.max_zoom - WARM_DETAIL_HEADROOM <= self.overview_zoom:
                    plan.append((cs, cell))
        plan.sort(key=lambda j: (j[1].max_zoom, j[1].name))
        return plan

    # -- tile pre-rendering ------------------------------------------------

    def _pretile_tiles(self) -> list[tuple[int, int, int]]:
        """Every z/x/y in the pre-render range that some installed cell
        charts (coverage, not just extent — see ``_charting_cells``),
        coarsest zoom first.

        Real cells go to ``chartcore.charted_tiles``: one call without the
        GIL, simplifying each cell's coverage once per zoom rather than per
        tile — on the Pi, planning to z12 took over 30 min here in Python.
        :meth:`_pretile_tiles_py` is the reference it matches tile for tile,
        and still plans for coverages that are not chartcore's (tests)."""
        cells = [c for cs in self._service.sets().values() for c in cs.cells]
        max_zoom = self._service.pretile_max_zoom
        if all(c.coverage is None or isinstance(c.coverage, chartcore.Coverage) for c in cells):
            return chartcore.charted_tiles(
                [(tuple(c.extent), c.coverage) for c in cells], PRETILE_MIN_ZOOM, max_zoom
            )
        return self._pretile_tiles_py(cells, max_zoom)

    def _pretile_tiles_py(self, cells: list, max_zoom: int) -> list[tuple[int, int, int]]:
        """The Python planner. Each cell is asked only about the tiles in its
        own extent, and a tile some cell already claimed is not asked again:
        the same tiles as testing every candidate against every cell, at a
        small fraction of the calls. Holds the GIL, hence the slices."""
        from .service import _intersects, tile_bounds_deg  # deferred: service imports this module

        out: list[tuple[int, int, int]] = []
        deadline = [time.monotonic() + PLAN_SLICE_S]
        for z in range(PRETILE_MIN_ZOOM, max_zoom + 1):
            n = 1 << z
            charted: set[tuple[int, int]] = set()
            for c in cells:
                w, s, e, nn = c.extent
                x0, y0 = _lonlat_tile(w, nn, n)
                x1, y1 = _lonlat_tile(e, s, n)
                for x in range(x0, x1 + 1):
                    for y in range(y0, y1 + 1):
                        if (x, y) in charted:
                            continue
                        if c.coverage is None:
                            if _intersects(c.extent, tile_bounds_deg(z, x, y)):
                                charted.add((x, y))
                        elif c.coverage.tile_state(z, x, y) != "none":
                            charted.add((x, y))
                        if self._rest(deadline):
                            return out
            out.extend((z, x, y) for x, y in sorted(charted))
        return out

    def _switch_version(self, version: str) -> None:
        """First sight of a disk version: carry still-valid tiles over from
        the superseded ones and record its manifest. Those stay as sources
        until this version is complete. See .disk_tiles's "Carry-over"."""
        svc = self._service
        disk = svc.disk_tiles
        manifest_of = getattr(svc, "disk_manifest", None)
        manifest = disk.read_manifest(version)
        if manifest_of is not None and (manifest is None or not manifest.get("complete", True)):
            # Decodes every cell file not seen before, to learn what it holds.
            self.pretile["state"] = "comparing charts"
            started = time.monotonic()
            current, manifest = manifest_of(
                stop=lambda: self._stop.is_set() or svc.disk_version() != version
            )
            if self._stop.is_set() or current != version or svc.disk_version() != version:
                return  # stopping, or moved again under us; the next sweep starts over
            compared = time.monotonic()
            self.pretile["state"] = "carrying over"
            deadline = [compared + PLAN_SLICE_S]
            source, moved = disk.carry_over(version, manifest, lambda: self._rest(deadline))
            if self._stop.is_set():
                return  # the old directories are still there; next start resumes
            if source is not None:
                log.info(
                    "o-charts pre-render: kept %d tiles from %s (comparing cells took %.0f s, moving %.0f s)",
                    moved, source, compared - started, time.monotonic() - compared,
                )
            disk.write_manifest(version, manifest)
        deadline = [time.monotonic() + PLAN_SLICE_S]
        disk.prune(version, retain=True, pause=lambda: self._rest(deadline))
        self._pruned_version = version

    def _pretile_sweep(self) -> None:
        svc = self._service
        disk = getattr(svc, "disk_tiles", None)
        if getattr(svc, "pretile_max_zoom", None) is None or disk is None or not disk.configured:
            self.pretile["state"] = "disabled"
            return
        if not disk.enabled:
            # Locked until the licence check opens it (see .licence); the
            # next sweep tries again.
            self.pretile["state"] = "waiting for the licence check"
            return
        version = svc.disk_version()
        if self._pruned_version != version:
            self._switch_version(version)
            if self._pruned_version != version:
                return
        if self._pretile_plan is None or self._pretile_plan[0] != version:
            self.pretile.update(state="planning", total=0, done=0, rendered=0, failed=0)
            self.pretile.pop("finished_at", None)
            started = time.monotonic()
            deadline = [time.monotonic() + PLAN_SLICE_S]
            tiles = _near_each_other(self._pretile_tiles(), lambda: self._rest(deadline))
            if self._stop.is_set():
                return
            self._pretile_plan = (version, tiles)
            planned_s = round(time.monotonic() - started, 1)
            self.pretile.update(total=len(tiles), planned_s=planned_s, started_at=time.time())
            log.info(
                "o-charts pre-render: %d tiles z%d-z%d to check for disk version %s (planned in %.0f s)",
                len(tiles), PRETILE_MIN_ZOOM, svc.pretile_max_zoom, version, planned_s,
            )
        if self.pretile["state"] == "complete":
            return  # this version is done; only a new one walks the plan again
        tiles = self._pretile_plan[1]
        self.pretile["done"] = 0
        split = next(
            (i for i, t in enumerate(tiles) if t[0] >= PRETILE_PARALLEL_FROM_ZOOM), len(tiles)
        )
        try:
            for part, workers in ((tiles[:split], 1), (tiles[split:], pretile_workers())):
                run = _PretileRun(self, version, part)
                if not run.go(workers):
                    return  # stopping, or charts/settings changed: next sweep replans
                # A render that timed out waiting for memory (beside the other
                # workers, or a user's burst) is not broken: once more, alone.
                if run.timed_out and not _PretileRun(self, version, run.timed_out, last=True).go(1):
                    return
        finally:
            release = getattr(svc, "release_prepared", None)
            if release is not None and self.pretile["rendered"]:
                release()
        self.pretile.update(state="complete", finished_at=time.time())
        deadline = [time.monotonic() + PLAN_SLICE_S]
        # the superseded versions have nothing left to give
        disk.prune(version, pause=lambda: self._rest(deadline))
        took = self.pretile["finished_at"] - self.pretile.get("started_at", self.pretile["finished_at"])
        log.info(
            "o-charts pre-render complete: %d tiles, %d rendered, %d failed, in %.1f h",
            len(tiles), self.pretile["rendered"], self.pretile["failed"], took / 3600,
        )

    def _await_idle(self, grace: float | None = None) -> bool:
        """Block until nothing is in flight and the grace has passed, or
        return False if asked to stop. Re-asks every pass, so a request
        arriving while waiting extends the wait rather than being overtaken."""
        while not self._stop.is_set():
            remaining = self._idle_for(grace)
            if remaining <= 0:
                return True
            if grace is None:
                self.state = "waiting for idle"
            if self._stop.wait(remaining):
                return False
        return False

    def _warm(self, cs: OchartsSet, cell: CellInfo) -> bool:
        self.state = f"warming {cell.name}"
        started = time.monotonic()
        try:
            self._service.load_cell(cs, cell)
        except Exception as e:  # noqa: BLE001 — per-cell isolation, like the header scan
            # The LRU memoizes the failure, so this cell is not retried
            # per sweep; a daemon restart un-memoizes it (clear_errors).
            self.failed += 1
            log.warning("warming %s failed: %s", cell.name, e)
            return False
        self.warmed += 1
        log.debug(
            "warmed %s (1:%d) in %.0f ms", cell.name, cell.scale, (time.monotonic() - started) * 1000
        )
        return True


class _PretileRun:
    """One pass over part of the plan by a number of worker threads."""

    def __init__(
        self,
        warmer: CellWarmer,
        version: str,
        tiles: list[tuple[int, int, int]],
        last: bool = False,
    ) -> None:
        self._w = warmer
        self._version = version
        self._tiles = tiles
        self._last = last  # a retry: a timeout now counts as a failure
        self._lock = threading.Lock()  # guards everything below and the counters
        self._next = 0
        self._checked = time.monotonic()
        self._abort = False
        self._crash: BaseException | None = None
        self.timed_out: list[tuple[int, int, int]] = []

    def go(self, workers: int) -> bool:
        """Render them all. False when interrupted."""
        if workers <= 1 or len(self._tiles) <= 1:
            self._work()
        else:
            threads = [
                threading.Thread(
                    target=self._work, args=(True,), name=f"ocharts-pretile-{i}", daemon=True
                )
                for i in range(workers)
            ]
            for t in threads:
                t.start()
            for t in threads:
                t.join()
        if self._crash is not None:
            raise self._crash
        return not self._abort

    def _take(self) -> list[tuple[int, int, int]]:
        """The next few tiles; empty when done or interrupted."""
        with self._lock:
            if self._w._stop.is_set():
                self._abort = True
            now = time.monotonic()
            if not self._abort and now - self._checked >= PRETILE_VERSION_CHECK_S:
                self._checked = now
                self._abort = self._w._service.disk_version() != self._version
            if self._abort:
                return []
            batch = self._tiles[self._next : self._next + PRETILE_BATCH]
            self._next += len(batch)
            return batch

    def _work(self, own_thread: bool = False) -> None:
        if own_thread:
            try:  # Linux: a thread id here sets only that thread's niceness
                os.setpriority(os.PRIO_PROCESS, threading.get_native_id(), PRETILE_NICE)
            except (OSError, AttributeError):
                pass
        try:
            # Looking for a million tiles that are there already costs the
            # interpreter too, so that also waits for a running request.
            while self._w._await_idle(0) and (batch := self._take()):
                for tile in batch:
                    if self._abort or not self._one(*tile):
                        return
        except BaseException as e:  # noqa: BLE001 — re-raised by go()
            with self._lock:
                self._crash = self._crash or e
                self._abort = True

    def _one(self, z: int, x: int, y: int) -> bool:
        w = self._w
        outcome = None
        if not w._service.disk_tiles.has(self._version, z, x, y):
            if not w._await_idle(PRETILE_IDLE_GRACE):
                self._abort = True
                return False
            w.pretile["state"] = f"rendering z{z}/{x}/{y}"
            try:
                # pretile, not tile_all: that one marks a *user* request in
                # flight, which would hold the workers off themselves.
                # Straight to the disk store, never kept in RAM (see
                # OchartsService.pretile), but still single-flight: a user
                # asking for the same tile joins this render.
                w._service.pretile(z, x, y)
                outcome = "rendered"
            except TimeoutError as e:
                if not self._last:
                    with self._lock:
                        self.timed_out.append((z, x, y))
                    return True
                outcome = "failed"
                log.warning("pre-render z%d/%d/%d failed: %s", z, x, y, e)
            except Exception as e:  # noqa: BLE001 — one bad tile must not stop the sweep
                outcome = "failed"
                log.warning("pre-render z%d/%d/%d failed: %s", z, x, y, e)
        with self._lock:
            if outcome is not None:
                w.pretile[outcome] += 1
            w.pretile["done"] += 1
        return True


def _near_each_other(
    tiles: list[tuple[int, int, int]], pause: Callable[[], bool] = lambda: False
) -> list[tuple[int, int, int]]:
    """The plan reordered, zoom by zoom, along a Z-order curve: successive
    tiles are neighbours and share their decoded cells. Column by column, the
    boat's plan runs from the Netherlands to Norway and back for every column,
    and the cell cache evicts what the next one needs.

    By blocks of 32 x 32 tiles: sorting a million at once held up every request
    for seconds on the Pi. ``pause`` is called between pieces of work, and ends
    it when it returns true."""
    blocks: dict[tuple[int, int], list[tuple[int, int, int]]] = {}
    for i, (z, x, y) in enumerate(tiles):
        if i % 256 == 0 and pause():
            return []
        blocks.setdefault((z, _spread(x >> 5) | _spread(y >> 5) << 1), []).append((z, x, y))
    out: list[tuple[int, int, int]] = []
    for at in sorted(blocks):
        if pause():
            return []
        out += sorted(blocks[at], key=lambda t: _spread(t[1]) | _spread(t[2]) << 1)
    return out


def _spread(v: int) -> int:
    """The low 16 bits of ``v`` with a zero between each two."""
    v = (v | v << 8) & 0x00FF00FF
    v = (v | v << 4) & 0x0F0F0F0F
    v = (v | v << 2) & 0x33333333
    return (v | v << 1) & 0x55555555


def _lonlat_tile(lon: float, lat: float, n: int) -> tuple[int, int]:
    """Web-mercator tile containing lon/lat at ``n = 2**z`` tiles per axis,
    clamped to the grid."""
    lat = max(min(lat, 85.0511), -85.0511)
    x = int((lon + 180.0) / 360.0 * n)
    r = math.radians(lat)
    y = int((1.0 - math.log(math.tan(r) + 1.0 / math.cos(r)) / math.pi) / 2.0 * n)
    return min(max(x, 0), n - 1), min(max(y, 0), n - 1)
