# SPDX-License-Identifier: GPL-2.0-only
"""The background job that builds one chart set's ``.mivnav`` routing
artifact, or its routing mesh, in a child process.

Which of the two follows ``RoutingConfig.engine``: only what the chosen
router reads is built. A mesh goes through everything below — child,
daemon loan, memory and disk checks, watchdog, sealing, clean-up — with
its own estimate (:class:`MeshEstimate`) and its own report numbers.

**Triggers.** ``POST /routing/mivnav/build``, and the idle-time
auto-build (:mod:`.autobuild`, ``RoutingConfig.artifact_auto_build``)
for a set with no current artifact, soon after a chart download or update.
Never part of the install itself: the scheduler waits for it to finish,
until no route has been asked for in a while and nothing else builds, and
the memory checks below can refuse it.

**The report is the point.** ``chartcore.mivnav_build_artifact`` hands
back §20's record per run — tile counts, tiles per resolution rung,
blocked/no-coverage/charted-depth cell counts — and those numbers are the
only evidence that the build saw the charts it should have (CLAUDE.md's
``#TSSLPT-OVERSCALE``: a build that ran over zero cells looks like one
that worked unless something says what it saw). Every number goes on the
polled status (:class:`JobStatus`), on the ingest job spine
(:class:`mivnav.ingest.runner.IngestRunner`).

**In a child process** (:mod:`.build_child`, ``python -I``), in bounded
memory: chartcore spills the grid to sealed scratch files beside the
artifact (~6 B per grid cell of disk) and keeps its working sets within
``memory_budget_bytes`` (64 MiB floor, 512 MiB default), so the peak is
the decoded cells plus the budget plus ~nothing per cell, not the old
~9 B per grid cell (~10 GB for DK, which OOM-killed the server on
2026-11-23). Then:

- the child sets its ``oom_score_adj`` to 1000, so a kernel or cgroup
  OOM kills the build, not the server;
- before the build, :meth:`MivnavBuildRunner.build` picks the working
  budget from what memory there is (:mod:`.memguard`: ``MemAvailable``
  and the service cgroup's headroom against ``memory.max``/
  ``memory.high``, less what the server measurably needs for a route;
  swap never counts — the service runs with ``MemorySwapMax=0``), with
  ``chartcore.mivnav_build_estimate``. It refuses only when even the
  floor budget does not fit, or the disk cannot take the scratch spill
  and the new file. After the decode the budget is chosen again from the
  memory left, and handed to the child;
- a watchdog thread kills the child when available memory falls below
  :data:`WATCHDOG_FLOOR_BYTES` while it runs;
- cancel kills the child, so it really stops;
- the child's heap goes back to the OS when it exits.

**oexserverd.** A set with o-charts-encrypted cells is decoded through
``oexserverd``. The daemon reads ONE system-wide request FIFO and starting
one reaps every other, so the child cannot start its own beside the
server's, and it cannot share the server's either (a Daemon handle needs
its own started process). Instead the server LENDS it its daemon slot for
the decode stage (:class:`_DaemonLoan`, through the host's
``OchartsService.lend_daemon()``): it stops its daemon and holds it, the
child starts its own, decodes every cell, stops it and reports
``decoded``; the server then lets go, and its next decode restarts its
daemon. While the loan lasts, a server decode of a
cell not already cached waits (bounded by :data:`DECODE_TIMEOUT_S`). Free
sets (freenauticalchart.net, plain S-57/SENC files) need no daemon and no
loan.

**A cell that will not decode fails the build** (named in the error),
never a partial artifact: the file records only ``(chart_set_id,
sequence)``, so nothing could ever tell that it covers less than the set.

**Publishing is atomic and sealed**: the child's
``chartcore.mivnav_build_artifact`` writes a temp file beside the target
and renames it, sealed under the machine key (:mod:`.artifact_seal`)
which the child gets on stdin. A killed child leaves at most its temp
file, removed here under the artifact lock. After a successful publish
the artifacts it supersedes are deleted (:mod:`.artifact_editions`).

``ocharts`` is duck-typed (``backend/.importlinter`` forbids importing
``mivnav.features.ocharts``); ``routes.py`` passes the live service.
"""

from __future__ import annotations

import collections
import json
import logging
import os
import signal
import subprocess
import sys
import threading
import time
from collections.abc import Callable, Iterator
from contextlib import ExitStack
from dataclasses import dataclass, field
from pathlib import Path

import chartcore

from mivnav.ingest.runner import ST_BAKE, ST_FETCH, BaseJobStatus, IngestRunner

from . import memguard
from .artifact_editions import collect_stale_locked, parse_artifact_name, parse_set_id
from .artifact_seal import ARTIFACT_LOCK, artifact_access
from . import chart_map
from .mivnav_artifact import ENGINE_MESH, ENGINE_MIVNAV, artifact_dir, engine_path, kept_as

log = logging.getLogger(__name__)

_CHILD = Path(__file__).with_name("build_child.py")

#: Bytes of ``.mivnav`` per grid cell on disk (plaintext; sealing adds
#: well under 1 %). An earlier artifact's size / this = its grid cells.
ARTIFACT_BYTES_PER_GRID_CELL = 5
GRID_CELLS_PER_TILE = 65_536
#: Tiles per chart cell by compilation scale (DK, measured: 2/4/8/16 m
#: rungs). ±2× — the Norwegian 1:3500 cells are far bigger.
_TILES_BY_SCALE = ((4_000, 32), (8_000, 35), (12_000, 48), (22_000, 79))
#: Decoded cells and their constraints, per byte of cell file.
DECODE_BYTES_PER_FILE_BYTE = 3
DECODE_BYTES_MIN = 128 << 20
#: The refine's constraint geometry (per-cell decode, union scratch) per
#: build thread, on top of the decoded cells. From chartcore's FNC-DE
#: measurement (322 cells, 512 MiB budget): 1.32 GB peak on 16 threads,
#: 0.95 GB on 4.
GEOMETRY_BYTES_PER_THREAD = 32 << 20

#: The working-set budget handed to chartcore: its default, and its floor
#: (``BuildBudget::DEFAULT_WORKING_BYTES`` / ``MIN_WORKING_BYTES``). Past
#: the default more cache buys no measurable speed (FNC-DE), so the
#: pre-flight never asks for more; below the floor chartcore clamps up.
BUDGET_MAX_BYTES = 512 << 20
BUDGET_MIN_BYTES = 64 << 20
#: A mesh build's peak memory: this much, and so much per byte of cell file.
#: One cell or one square at a time, so it is the densest square that counts.
#: Measured: 323 German cells, 166 MB of files, peak 412 MB; 81 Dutch ones,
#: 677 MB, 1142 MB.
MESH_PEAK_BYTES_PER_FILE_BYTE = 1.5
MESH_PEAK_BYTES_MIN = 300 << 20
#: What is kept of the cells, held from their decoding on.
MESH_KEPT_BYTES_PER_FILE_BYTE = 0.12
#: The set's kept charts and its squares on disk.
MESH_DISK_BYTES_PER_FILE_BYTE = 2
#: Free disk a build leaves on the artifact's filesystem, beyond its
#: scratch spill and the new artifact.
DISK_MARGIN_BYTES = 256 << 20


#: The watchdog kills the build when available memory falls below this.
WATCHDOG_FLOOR_BYTES = 600 << 20
WATCHDOG_INTERVAL_S = 0.5
#: Longest the decode stage may hold the server's oexserverd stopped.
DECODE_TIMEOUT_S = 1800.0


class MivnavBuildError(Exception):
    """A build could not be started or did not finish: no such chart set,
    an ambiguous request with several installed, one already running, not
    enough memory or disk, or a failed child. ``kind`` sorts refusals for
    the auto-build's summary: ``"memory"``, ``"disk"`` or ``"other"``."""

    def __init__(self, message: str, kind: str = "other") -> None:
        super().__init__(message)
        self.kind = kind


#: Process-wide, held for the whole of :meth:`MivnavBuildRunner._build`.
#: The runner lives on the routing runtime, which a ``POST /config/reload``
#: re-mints mid-build; a fresh runner would report idle and start a second
#: build writing the same temp file. The same lock keeps the sealer and
#: the stale-artifact clean-up away from a file a build is replacing.
_PROCESS_BUILD_LOCK = ARTIFACT_LOCK


@dataclass(frozen=True)
class BuildEstimate:
    """What a build will need, before it starts: the region's grid size
    and the memory that does not depend on it (the decoded cells, and the
    refine's geometry per build thread). Peak memory and disk follow from
    these and the working-set budget (``chartcore.mivnav_build_estimate``)."""

    grid_cells: int
    decode_bytes: int
    geometry_bytes: int
    basis: str

    @property
    def fixed_bytes(self) -> int:
        return self.decode_bytes + self.geometry_bytes

    def describe(self) -> str:
        return f"~{self.grid_cells / 1e6:,.0f} M grid cells, from {self.basis}"

    def plan(
        self, snap: memguard.MemorySnapshot, reserve: int, *, decoded_resident: bool = False
    ) -> MemoryPlan:
        return plan_memory(self, snap, reserve, decoded_resident=decoded_resident)

    def projection(self, budget: int | None, *, decoded_resident: bool = False) -> dict:
        """``chartcore.mivnav_build_estimate`` at ``budget``. With
        ``decoded_resident`` the decoded cells are already held (after the
        decode stage) and so already out of the available memory."""
        fixed = self.geometry_bytes if decoded_resident else self.fixed_bytes
        return dict(chartcore.mivnav_build_estimate(self.grid_cells, budget, fixed))

    @property
    def disk_bytes(self) -> int:
        """Scratch spill plus the new artifact, beside the artifact."""
        p = chartcore.mivnav_build_estimate(self.grid_cells)
        return int(p["spill_bytes"]) + int(p["artifact_bytes"])


@dataclass(frozen=True)
class MeshEstimate:
    """What a mesh build will need, from the size of the set's cell files.
    It has no working-set budget to trade: it fits or it does not."""

    file_bytes: int
    #: Mesh builds have no grid; kept for the shared status fields.
    grid_cells: int = 0

    @property
    def decode_bytes(self) -> int:
        return int(self.file_bytes * MESH_KEPT_BYTES_PER_FILE_BYTE)

    @property
    def peak_bytes(self) -> int:
        return MESH_PEAK_BYTES_MIN + int(self.file_bytes * MESH_PEAK_BYTES_PER_FILE_BYTE)

    @property
    def disk_bytes(self) -> int:
        return self.file_bytes * MESH_DISK_BYTES_PER_FILE_BYTE

    @property
    def basis(self) -> str:
        return f"{_mb(self.file_bytes)} of chart files"

    def describe(self) -> str:
        return f"routing mesh, from {self.basis}"

    def plan(
        self, snap: memguard.MemorySnapshot, reserve: int, *, decoded_resident: bool = False
    ) -> MemoryPlan:
        """The decoded cells are dropped before the peak, so once they are
        resident only the difference is still to come."""
        need = self.peak_bytes - (self.decode_bytes if decoded_resident else 0)
        room = None if snap.available is None else snap.available - reserve
        if room is None or need <= room:
            return MemoryPlan(0, need, reserve)
        return MemoryPlan(
            None,
            need,
            reserve,
            f"its estimated peak of {_mb(need)} does not fit: {snap.describe()}, minus "
            f"{_mb(reserve)} kept for the server, leaves {_mb(max(room, 0))}",
        )


@dataclass(frozen=True)
class MemoryPlan:
    """The working-set budget a build gets, or why it gets none."""

    #: Bytes for ``memory_budget_bytes`` (0: a mesh build, which takes
    #: none); ``None``: refused.
    budget: int | None
    #: Projected peak at ``budget`` (at the floor budget when refused).
    peak_bytes: int
    reserve: int
    refusal: str | None = None


def _mb(n: int) -> str:
    return f"{n / 2**20:,.0f} MB"


def build_threads() -> int:
    """Threads chartcore's pool will use in the child (rayon: the
    ``RAYON_NUM_THREADS`` it inherits, else the CPUs it may run on)."""
    env = os.environ.get("RAYON_NUM_THREADS", "")
    if env.isdigit() and int(env) > 0:
        return int(env)
    try:
        return max(1, len(os.sched_getaffinity(0)))
    except (AttributeError, OSError):
        return max(1, os.cpu_count() or 1)


def _file_bytes(cs) -> int:
    total = 0
    for cell in cs.cells:
        try:
            total += cell.path.stat().st_size
        except OSError:
            pass
    return total


def estimate_build(cs, data_root: Path, mode: str, threads: int | None = None) -> BuildEstimate:
    """What a build of ``cs`` needs, from what is known without decoding.

    The grid size comes from an earlier artifact of the same family and
    CATZOC mode when there is one (its size / 5 B per cell; the mode
    changes the grid by orders of magnitude, so another mode's file says
    nothing), else from the cells' compilation scales. The decoded cells
    are projected from their file sizes."""
    decode = max(DECODE_BYTES_MIN, _file_bytes(cs) * DECODE_BYTES_PER_FILE_BYTE)
    geometry = (threads or build_threads()) * GEOMETRY_BYTES_PER_THREAD

    family = parse_set_id(cs.id)
    best: tuple[int, str] | None = None
    directory = artifact_dir(data_root)
    try:
        names = os.listdir(directory)
    except OSError:
        names = []
    for name in names:
        art = parse_artifact_name(name)
        if art is None or art[1] != mode:
            continue
        other = parse_set_id(art[0])
        if art[0] != cs.id and (family is None or other is None or other[0] != family[0]):
            continue
        try:
            size = (directory / name).stat().st_size
        except OSError:
            continue
        if best is None or size > best[0]:
            best = (size, art[0])
    if best is not None:
        return BuildEstimate(
            max(1, best[0] // ARTIFACT_BYTES_PER_GRID_CELL),
            decode,
            geometry,
            f"{best[1]}'s artifact ({_mb(best[0])})",
        )
    tiles = 0
    for cell in cs.cells:
        for max_scale, per_cell in _TILES_BY_SCALE:
            if cell.scale <= max_scale:
                tiles += per_cell
                break
    tiles = max(tiles, 1)
    return BuildEstimate(
        tiles * GRID_CELLS_PER_TILE, decode, geometry, f"~{tiles} tiles from the cells' scales"
    )


def plan_memory(
    estimate: BuildEstimate,
    snap: memguard.MemorySnapshot,
    reserve: int,
    *,
    decoded_resident: bool = False,
) -> MemoryPlan:
    """The largest working-set budget (up to :data:`BUDGET_MAX_BYTES`)
    whose projected peak fits what memory there is less ``reserve`` — or
    a refusal, when even chartcore's floor budget does not fit."""
    if snap.available is None:
        peak = estimate.projection(BUDGET_MAX_BYTES, decoded_resident=decoded_resident)
        return MemoryPlan(BUDGET_MAX_BYTES, int(peak["peak_bytes"]), reserve)
    floor = estimate.projection(BUDGET_MIN_BYTES, decoded_resident=decoded_resident)
    room = snap.available - reserve
    # Everything but the budget does not change with it.
    base = int(floor["peak_bytes"]) - int(floor["working_bytes"])
    budget = min(BUDGET_MAX_BYTES, room - base) & ~((1 << 20) - 1)
    if budget < BUDGET_MIN_BYTES:
        return MemoryPlan(
            None,
            int(floor["peak_bytes"]),
            reserve,
            f"even with the smallest working budget ({_mb(BUDGET_MIN_BYTES)}) its estimated "
            f"peak of {_mb(int(floor['peak_bytes']))} does not fit: {snap.describe()}, minus "
            f"{_mb(reserve)} kept for the server, leaves {_mb(max(room, 0))}",
        )
    peak = estimate.projection(budget, decoded_resident=decoded_resident)
    return MemoryPlan(budget, int(peak["peak_bytes"]), reserve)


def disk_refusal(directory: Path, estimate: BuildEstimate | MeshEstimate) -> tuple[int | None, str | None]:
    """``(free bytes, why not)`` for the scratch spill and the new
    artifact on ``directory``'s filesystem."""
    free = memguard.disk_free(directory)
    need = estimate.disk_bytes + DISK_MARGIN_BYTES
    if free is None or free >= need:
        return free, None
    return free, (
        f"it needs ~{_mb(need)} of disk beside the artifact (scratch spill and the new file) "
        f"and {directory} has {_mb(free)} free"
    )


@dataclass(frozen=True)
class _Preflight:
    """What :meth:`MivnavBuildRunner.build` checked before starting."""

    estimate: BuildEstimate | MeshEstimate
    snap: memguard.MemorySnapshot
    plan: MemoryPlan
    disk_free: int | None


class _DaemonLoan:
    """The server's oexserverd, stopped and held for a build child's
    decode stage through the host's ``OchartsService.lend_daemon()`` —
    see the module docstring."""

    def __init__(self, ocharts) -> None:
        self._ocharts = ocharts
        self._stack: ExitStack | None = ExitStack()

    def acquire(self, timeout: float = 60.0):
        """Lend the daemon; returns what the child starts its own with
        (``exe``, ``work_dir``)."""
        lend = getattr(self._ocharts, "lend_daemon", None)
        if not callable(lend) or self._stack is None:
            raise MivnavBuildError(
                "this chart service cannot lend its oexserverd to a build process"
            )
        try:
            lent = self._stack.enter_context(lend(timeout=timeout))
        except RuntimeError as e:  # the host's DaemonUnavailable
            raise MivnavBuildError(str(e)) from e
        log.info("mivnav build: lent the oexserverd slot to the build process")
        return lent

    def release(self) -> None:
        if self._stack is not None:
            stack, self._stack = self._stack, None
            stack.close()
            log.info("mivnav build: oexserverd slot back with the server")


class _Watchdog(threading.Thread):
    """Kills the build child when memory gets tight, or when the decode
    stage holds the server's daemon too long. Records the child's peak
    RSS."""

    def __init__(self, runner: MivnavBuildRunner, child: subprocess.Popen) -> None:
        super().__init__(name="mivnav-build-watchdog", daemon=True)
        self._runner = runner
        self._child = child
        self._halt = threading.Event()
        self.reason: str | None = None
        self.peak_rss = 0
        self.decode_deadline: float | None = None

    def stop(self) -> None:
        self._halt.set()

    def run(self) -> None:
        while not self._halt.wait(WATCHDOG_INTERVAL_S):
            if self._child.poll() is not None:
                return
            rss = memguard.process_rss(self._child.pid) or 0
            self.peak_rss = max(self.peak_rss, rss)
            snap = self._runner.memory()
            available = snap.available
            if available is not None and available < WATCHDOG_FLOOR_BYTES:
                self.reason = (
                    f"stopped: memory ({snap.describe()} fell below the "
                    f"{_mb(WATCHDOG_FLOOR_BYTES)} floor; the build held {_mb(rss)})"
                )
            elif self.decode_deadline is not None and time.monotonic() > self.decode_deadline:
                self.reason = (
                    f"stopped: the decode took longer than {DECODE_TIMEOUT_S:.0f} s "
                    "while holding the server's oexserverd"
                )
            if self.reason is not None:
                log.warning("mivnav build: %s", self.reason)
                _kill(self._child)
                return


def _kill(child: subprocess.Popen) -> None:
    if child.poll() is not None:
        return
    try:
        os.killpg(child.pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        try:
            child.kill()
        except ProcessLookupError:
            pass


def _exit_text(code: int | None) -> str:
    if code is None:
        return "still running"
    if code < 0:
        try:
            name = signal.Signals(-code).name
        except ValueError:
            name = f"signal {-code}"
        if code == -signal.SIGKILL:
            return f"was killed ({name}; likely the kernel's or the service cgroup's OOM killer)"
        return f"was killed ({name})"
    return f"exited with status {code}"


@dataclass
class JobStatus(BaseJobStatus):
    """What a ``.mivnav`` build reports, on top of
    :class:`~mivnav.ingest.runner.BaseJobStatus`'s generic
    ``state``/``detail``/``error``/progress/``log`` fields.

    Every ``chartcore.MivnavBuildReport`` number appears here verbatim
    rather than summarised — see this module's docstring for why the
    report IS the point of the endpoint. All default to 0/empty, so a
    status polled before (or during) the first build is well-formed
    rather than absent."""

    #: Which router the file is for: ``"mivnav"`` (the graph) or ``"mesh"``.
    engine: str = ENGINE_MIVNAV
    #: Which chart set this build is for, and at what ``sequence`` — the
    #: identity written into the artifact's own header, so a reader can
    #: tell what a later ``staleness()`` complaint is comparing against.
    chart_set_id: str = ""
    chart_set_sequence: int = 0
    #: The CATZOC allowance policy the artifact was built under (§6's one
    #: legitimate build-time knob), and where it was published. The mode
    #: is part of the file NAME — see :mod:`.mivnav_artifact`.
    catzoc_allowance_mode: str = ""
    path: str = ""
    bytes: int = 0
    #: Sealed with this machine's key (:mod:`.artifact_seal`) — always for
    #: a set with o-charts-encrypted cells; plaintext only for a free set
    #: while the key cannot be had.
    sealed: bool = False

    #: Chart cells the build actually decoded and saw. The first number
    #: to read: zero-ish against a set that has hundreds is the "the
    #: build saw nothing" symptom this whole report exists to expose.
    cell_count: int = 0
    #: Cells that would not decode. Always 0 on a ``done`` build — a
    #: single unreadable cell FAILS the job rather than publishing a
    #: partial region (see :meth:`MivnavBuildRunner._build`); this field
    #: exists so a failed job says how many, alongside which.
    skipped_cells: int = 0
    #: §20's record per run, verbatim from ``BuildReport``.
    tile_count: int = 0
    vector_required_tiles: int = 0
    total_cells: int = 0
    blocked_cells: int = 0
    no_coverage_cells: int = 0
    charted_depth_cells: int = 0
    #: Tiles at each rung, and the rung sizes in metres at the same index
    #: (so a reader need not hardcode the resolution ladder to label it).
    tiles_per_rung: list[int] = field(default_factory=list)
    resolution_ladder_m: list[float] = field(default_factory=list)
    #: Precomputed topology actually written: bands (every rung of
    #: ``BAND_LADDER_M``), and portals/shortcuts summed over all of them.
    bands: int = 0
    portals: int = 0
    shortcuts: int = 0
    #: A mesh build's own record; 0 for a graph.
    triangles: int = 0
    marks: int = 0
    dropped_edges: int = 0
    #: Wall clock, seconds, of the ``chartcore.mivnav_build_artifact``
    #: call alone (not the decode stage before it) — the number that says
    #: whether this is viable on the boat's Pi at all.
    build_seconds: float = 0.0
    #: Wall clock, seconds, of the decode stage (every cell, in the build
    #: process) that runs BEFORE the build — split out so a slow national
    #: run can be attributed to decode vs. build.
    decode_seconds: float = 0.0

    #: Started by the idle-time auto-build rather than a request.
    auto: bool = False
    #: Projected peak memory (bytes) and what it was projected from; the
    #: memory there was at the pre-flight check (``MemAvailable`` or the
    #: cgroup's headroom, whichever is smaller).
    estimated_peak_bytes: int = 0
    estimate_basis: str = ""
    estimated_grid_cells: int = 0
    memory_available_bytes: int = 0
    #: The working-set budget handed to chartcore (chosen from the memory
    #: there is, again after the decode), and what was kept for the server.
    memory_budget_bytes: int = 0
    server_reserve_bytes: int = 0
    #: What the decoded cells hold, as the child measured them.
    decoded_bytes: int = 0
    #: Scratch spill + new artifact, and the disk free at the pre-flight.
    estimated_disk_bytes: int = 0
    disk_free_bytes: int = 0
    #: The build child, and the most it held resident.
    child_pid: int = 0
    child_peak_rss_bytes: int = 0
    #: Artifacts deleted after the publish because this one replaced them.
    superseded: list[str] = field(default_factory=list)


class MivnavBuildRunner(IngestRunner[JobStatus]):
    """One background ``.mivnav`` build at a time, in a child process;
    status is poll-able.

    ``data_root`` and the CATZOC mode are read LIVE at the start of each
    build, so a ``PATCH /config`` takes effect on the next build without
    re-minting the runner. ``memory`` returns the current
    :class:`~.memguard.MemorySnapshot` (replaced in tests)."""

    status_cls = JobStatus
    busy_error = MivnavBuildError
    job_name = "mivnav artifact build"

    def __init__(
        self,
        data_root: Callable[[], Path],
        catzoc_allowance_mode: Callable[[], str],
        memory: Callable[[], memguard.MemorySnapshot] = memguard.snapshot,
        reserve: Callable[[], int] = memguard.SERVER_RESERVE.bytes,
        engine: Callable[[], str] = lambda: ENGINE_MIVNAV,
    ) -> None:
        super().__init__()
        self._data_root = data_root
        self._catzoc_allowance_mode = catzoc_allowance_mode
        self._engine = engine
        self.memory = memory
        #: What a build leaves for the server (:class:`.memguard.ServerReserve`).
        self.reserve = reserve
        self._child: subprocess.Popen | None = None
        self._child_lock = threading.Lock()
        self._decoding = False

    def decoding(self) -> bool:
        """Is a build in its decode stage — the only stage that still
        uses the chart service it was started with?"""
        return self.busy() and self._decoding

    def build(self, ocharts, chart_set_id: str | None = None, *, auto: bool = False) -> None:
        """Start a background build for ``chart_set_id``. Returns
        immediately; poll :meth:`~mivnav.ingest.runner.IngestRunner.
        status`.

        ``chart_set_id=None`` is allowed only when exactly ONE chart set
        is installed. The set, its ``sequence``, ``data_root``, the CATZOC
        mode and the key are resolved HERE, synchronously, and so is the
        memory pre-flight: an unknown set, a refusal to build unsealed, or
        a build that would not fit is an immediate error (a 409), not a
        background failure to poll for."""
        sets = ocharts.sets()
        if chart_set_id is None:
            if len(sets) != 1:
                raise MivnavBuildError(
                    f"{len(sets)} chart sets are installed — name the one to build "
                    f"(chart_set_id), there is no safe default"
                )
            chart_set_id = next(iter(sets))
        cs = sets.get(chart_set_id)
        if cs is None:
            raise MivnavBuildError(f"no installed chart set {chart_set_id!r}")
        if not cs.cells:
            raise MivnavBuildError(
                f"chart set {chart_set_id!r} has no readable cells to build from"
            )

        data_root = self._data_root()
        mode = self._catzoc_allowance_mode()
        # Raises UnusableChartSetId for an id that must never be joined
        # onto a path.
        engine = self._engine()
        path = engine_path(data_root, chart_set_id, engine, mode)
        key, refused = artifact_access(ocharts, chart_set_id, artifact_dir(data_root))
        if refused is not None:
            raise MivnavBuildError(f"refusing to build an unsealed artifact: {refused}")

        estimate: BuildEstimate | MeshEstimate
        if engine == ENGINE_MESH:
            estimate = MeshEstimate(_file_bytes(cs))
        else:
            estimate = estimate_build(cs, data_root, mode)
        # An opened mesh is a few hundred MB the build may need; the next
        # route opens it again.
        chartcore.mesh_cache_clear()
        snap = self.memory()
        plan = estimate.plan(snap, self.reserve())
        if plan.refusal is not None:
            raise MivnavBuildError(
                f"not building {chart_set_id}: {plan.refusal} ({estimate.describe()})",
                kind="memory",
            )
        free, refusal = disk_refusal(path.parent, estimate)
        if refusal is not None:
            raise MivnavBuildError(f"not building {chart_set_id}: {refusal}", kind="disk")
        pre = _Preflight(estimate, snap, plan, free)

        self._start(
            f"{chart_set_id} ({len(cs.cells)} cells, "
            + ("mesh)" if engine == ENGINE_MESH else f"CATZOC {mode})"),
            lambda: self._build(ocharts, cs, path, mode, key, pre, auto, engine),
        )

    def _interrupt(self) -> None:
        """Cancel: kill the child — the build really stops."""
        with self._child_lock:
            child = self._child
        if child is not None:
            _kill(child)

    def _build(self, ocharts, cs, path, mode, key, pre, auto, engine) -> None:
        # A short wait: the sealer's clean-up holds the lock for moments
        # (sealing an old file holds it for minutes, and then this refuses).
        if not _PROCESS_BUILD_LOCK.acquire(timeout=30.0):
            raise MivnavBuildError(
                "another mivnav artifact build (or the sealing or clean-up of "
                "artifacts) is already running in this process — wait for it"
            )
        try:
            self._build_locked(ocharts, cs, path, mode, key, pre, auto, engine)
        finally:
            _PROCESS_BUILD_LOCK.release()

    def _spawn(self) -> subprocess.Popen:
        return subprocess.Popen(
            [sys.executable, "-I", str(_CHILD)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            bufsize=1,
            start_new_session=True,
            close_fds=True,
        )

    def _build_locked(
        self,
        ocharts,
        cs,
        path: Path,
        catzoc_allowance_mode: str,
        key: bytes | None,
        pre: _Preflight,
        auto: bool,
        engine: str,
    ) -> None:
        estimate, snap, plan = pre.estimate, pre.snap, pre.plan
        self._update(
            state=ST_FETCH,
            engine=engine,
            chart_set_id=cs.id,
            chart_set_sequence=cs.sequence,
            catzoc_allowance_mode=catzoc_allowance_mode,
            path=str(path),
            sealed=key is not None,
            auto=auto,
            estimated_peak_bytes=plan.peak_bytes,
            estimate_basis=estimate.basis,
            estimated_grid_cells=estimate.grid_cells,
            memory_available_bytes=snap.available or 0,
            memory_budget_bytes=plan.budget or 0,
            server_reserve_bytes=plan.reserve,
            estimated_disk_bytes=estimate.disk_bytes,
            disk_free_bytes=pre.disk_free or 0,
        )
        self._log(
            f"estimated peak {_mb(plan.peak_bytes)}"
            + (f" with a {_mb(plan.budget)} working budget" if plan.budget else "")
            + f" ({estimate.describe()}); "
            f"{snap.describe()}; {_mb(plan.reserve)} kept for the server"
        )
        needs_daemon = any(
            chartcore.chart_kind(str(c.path)) in ("oesu", "oesenc") for c in cs.cells
        )
        job: dict = {
            "engine": engine,
            "set_id": cs.id,
            "sequence": cs.sequence,
            "mode": catzoc_allowance_mode,
            "out_path": str(path),
            "key_hex": key.hex() if key is not None else None,
            "cells": [
                {
                    "path": str(c.path),
                    "key": c.key,
                    "name": c.path.name,
                    "kept_as": kept_as(c.path),
                }
                for c in cs.cells
            ],
            "daemon_exe": None,
            "work_dir": None,
            "s52_path": ocharts.s52_source,
        }
        if engine == ENGINE_MESH:
            job["squares"] = self._squares(ocharts, cs, path, key)

        stderr_tail: collections.deque[str] = collections.deque(maxlen=20)
        loan = _DaemonLoan(ocharts) if needs_daemon else None
        child: subprocess.Popen | None = None
        watchdog: _Watchdog | None = None
        self._decoding = True
        try:
            if loan is not None:
                lent = loan.acquire()
                job["daemon_exe"] = str(lent.exe)
                job["work_dir"] = str(Path(lent.work_dir) / "mivnav-build")
            if self.cancel_requested():
                raise MivnavBuildError("cancelled")
            child = self._spawn()
            with self._child_lock:
                self._child = child
            self._update(child_pid=child.pid)
            threading.Thread(
                target=_drain_stderr, args=(child, stderr_tail), name="mivnav-build-stderr",
                daemon=True,
            ).start()
            watchdog = _Watchdog(self, child)
            watchdog.decode_deadline = time.monotonic() + DECODE_TIMEOUT_S
            watchdog.start()
            self._log(
                f"decoding {len(cs.cells)} cells of chart set {cs.id} "
                f"(build process {child.pid})"
            )
            assert child.stdin is not None
            child.stdin.write(json.dumps(job) + "\n")
            child.stdin.flush()

            report = self._run_child(child, cs, pre, watchdog, loan)

            child.wait()
            watchdog.stop()
            self._update(child_peak_rss_bytes=watchdog.peak_rss)
            if watchdog.reason is not None:
                raise MivnavBuildError(watchdog.reason)
            if self.cancel_requested():
                raise MivnavBuildError("cancelled")
            if child.returncode != 0 or report is None:
                tail = "; ".join(stderr_tail)
                raise MivnavBuildError(
                    f"the build process {_exit_text(child.returncode)}"
                    + (f": {tail}" if tail else "")
                )
        finally:
            self._decoding = False
            if child is not None:
                _kill(child)
                try:
                    child.wait(timeout=30)
                except subprocess.TimeoutExpired:
                    pass
                _close_pipes(child)
                with self._child_lock:
                    self._child = None
            # Only once the child (and with it, by its parent-death signal,
            # its oexserverd) is gone may the server start its own again.
            if loan is not None:
                loan.release()
            if watchdog is not None:
                watchdog.stop()
                self._update(child_peak_rss_bytes=watchdog.peak_rss)
            _remove_temp_files(path)
            chartcore.mesh_cache_clear()

        self._publish_report(cs, report)
        try:
            installed = {sid: s.sequence for sid, s in ocharts.sets().items()}
            superseded = collect_stale_locked(
                path.parent, installed, key, catzoc_allowance_mode
            )
            superseded += chart_map.tidy(ocharts, path.parent)
        except Exception:  # noqa: BLE001 — clean-up must not fail a good build
            log.warning("mivnav build: clean-up after publish failed", exc_info=True)
            superseded = []
        if superseded:
            self._update(superseded=superseded)
            self._log(f"deleted superseded: {', '.join(superseded)}")

    def _squares(self, ocharts, cs, path: Path, key: bytes | None) -> list[dict]:
        """The squares of the map to build after this set's charts are kept:
        those it reaches into that are not what they should then be."""
        data_root = self._data_root()
        kept = [
            other
            for other in ocharts.sets().values()
            if other.id != cs.id and chart_map.is_kept(other, data_root, key)
        ]
        squares = chart_map.wanted([*kept, cs], path.parent, only=cs.id)
        return [
            {
                "square": w.square,
                "file": _wire(w.file),
                "charts": [(_wire(file), names) for file, names in w.charts],
            }
            for _, w in sorted(squares.items())
            if not chart_map.is_built(w, key)
        ]

    def _run_child(self, child, cs, pre, watchdog, loan) -> dict | None:
        """Read the child's events until it exits; returns its report."""
        assert child.stdout is not None and child.stdin is not None
        report = None
        for ev in _events(child):
            kind = ev.get("ev")
            if kind == "progress":
                if self.cancel_requested():
                    continue
                self._progress(int(ev["done"]), int(ev["total"]), task=ev.get("task", ""))
                if ev.get("note"):
                    self._log(ev["note"])
            elif kind == "log":
                self._log(ev.get("msg", ""))
            elif kind == "decoded":
                self._decoding = False
                watchdog.decode_deadline = None
                if loan is not None:
                    loan.release()
                failed = list(ev.get("failed", []))
                seconds = float(ev.get("seconds", 0.0))
                self._update(
                    cell_count=int(ev["cells"]),
                    skipped_cells=len(failed),
                    decode_seconds=seconds,
                )
                self._log(
                    f"decoded {ev['cells']} cells in {seconds:.1f}s"
                    + (f" ({len(failed)} would not decode)" if failed else "")
                )
                for name in failed[:10]:
                    self._log(f"cell {name} would not decode")
                if failed:
                    shown = ", ".join(failed[:10]) + (" ..." if len(failed) > 10 else "")
                    raise MivnavBuildError(
                        f"{len(failed)} of {len(cs.cells)} cells in chart set {cs.id!r} would "
                        f"not decode ({shown}) — refusing to publish an artifact covering only "
                        "part of the region, since nothing downstream could ever tell that it does"
                    )
                if not ev["cells"]:
                    raise MivnavBuildError(
                        f"chart set {cs.id!r} decoded no cells at all — nothing to build from"
                    )
            elif kind == "estimate":
                self._go_or_refuse(child, cs, pre, ev.get("decoded_bytes"))
            elif kind == "report":
                report = ev
            elif kind == "error":
                raise MivnavBuildError(ev.get("msg", "the build process failed"))
        return report

    def _go_or_refuse(self, child, cs, pre: _Preflight, decoded_bytes) -> None:
        """After the decode: the decoded cells are resident (and so
        already out of the available memory), so what must still fit is
        the build itself. The budget is chosen again from the memory there
        is now, and handed to the child with ``go``."""
        estimate = pre.estimate
        snap = self.memory()
        plan = estimate.plan(snap, self.reserve(), decoded_resident=True)
        if plan.refusal is not None:
            raise MivnavBuildError(
                f"not building {cs.id} after decoding: {plan.refusal} ({estimate.describe()})",
                kind="memory",
            )
        decoded = int(decoded_bytes) if decoded_bytes is not None else estimate.decode_bytes
        self._update(
            state=ST_BAKE,
            memory_budget_bytes=plan.budget,
            estimated_peak_bytes=plan.peak_bytes + decoded,
            decoded_bytes=decoded,
        )
        self._progress(0, 0, task="starting build")
        self._log(
            "building"
            + (f" with a {_mb(plan.budget)} working budget" if plan.budget else "")
            + f": {_mb(plan.peak_bytes)} more "
            f"expected over {_mb(decoded)} of decoded cells; {snap.describe()}"
        )
        try:
            child.stdin.write(f"go {plan.budget}\n")
            child.stdin.flush()
        except BrokenPipeError:
            pass  # the child is gone; its exit is reported by the caller

    def _publish_report(self, cs, report: dict) -> None:
        status = self.status()
        if status["engine"] == ENGINE_MESH:
            self._publish_mesh_report(cs, report, status)
            return
        self._update(
            bytes=report["bytes"],
            tile_count=report["tile_count"],
            vector_required_tiles=report["vector_required_tiles"],
            total_cells=report["total_cells"],
            blocked_cells=report["blocked_cells"],
            no_coverage_cells=report["no_coverage_cells"],
            charted_depth_cells=report["charted_depth_cells"],
            tiles_per_rung=list(report["tiles_per_rung"]),
            resolution_ladder_m=list(report["resolution_ladder_m"]),
            bands=report["bands"],
            portals=report["portals"],
            shortcuts=report["shortcuts"],
            build_seconds=report["seconds"],
        )
        rungs = ", ".join(
            f"{n}@{m:g}m"
            for n, m in zip(report["tiles_per_rung"], report["resolution_ladder_m"])
            if n
        )
        self._log(
            f"built {report['tile_count']} tiles ({rungs}) / {report['total_cells']} cells "
            f"({report['blocked_cells']} blocked, {report['no_coverage_cells']} no-coverage), "
            f"{report['bands']} bands / {report['portals']} portals / "
            f"{report['shortcuts']} shortcuts, {report['bytes']} bytes in "
            f"{report['seconds']:.1f}s (decode {status['decode_seconds']:.1f}s), "
            f"build process peak {_mb(status['child_peak_rss_bytes'])}"
        )
        # On the server's console too — a status blob nobody polls is not
        # evidence.
        log.info(
            "mivnav build %s: %d cells -> %d tiles, %d blocked, %d no-coverage, "
            "%d charted-depth, %d bands, %d portals, %d shortcuts, %d bytes, "
            "decode %.1fs + build %.1fs, peak RSS %s (estimated %s)",
            cs.id,
            status["cell_count"],
            report["tile_count"],
            report["blocked_cells"],
            report["no_coverage_cells"],
            report["charted_depth_cells"],
            report["bands"],
            report["portals"],
            report["shortcuts"],
            report["bytes"],
            status["decode_seconds"],
            report["seconds"],
            _mb(status["child_peak_rss_bytes"]),
            _mb(status["estimated_peak_bytes"]),
        )


    def _publish_mesh_report(self, cs, report: dict, status: dict) -> None:
        self._update(
            bytes=report["bytes"],
            triangles=report["triangles"],
            marks=report["marks"],
            dropped_edges=report["dropped_edges"],
            build_seconds=report["seconds"],
        )
        text = (
            f"{report['squares']} squares, {report['polygons']} chart outlines -> "
            f"{report['triangles']} triangles, "
            f"{report['marks']} marks, {report['dropped_edges']} edges dropped, "
            f"{report['bytes']} bytes, decode {status['decode_seconds']:.1f}s + build "
            f"{report['seconds']:.1f}s, peak {_mb(status['child_peak_rss_bytes'])} "
            f"(estimated {_mb(status['estimated_peak_bytes'])})"
        )
        self._log(text)
        log.info("mesh build %s: %d cells, %s", cs.id, status["cell_count"], text)


def _wire(file: chart_map.File) -> list:
    path, set_id, sequence = file
    return [str(path), set_id, sequence]


def _events(child: subprocess.Popen) -> Iterator[dict]:
    assert child.stdout is not None
    for line in child.stdout:
        line = line.strip()
        if not line:
            continue
        try:
            ev = json.loads(line)
        except ValueError:
            log.info("mivnav build process: %s", line)
            continue
        if isinstance(ev, dict):
            yield ev


def _close_pipes(child: subprocess.Popen) -> None:
    for pipe in (child.stdin, child.stdout):
        if pipe is None:
            continue
        try:
            pipe.close()
        except (BrokenPipeError, OSError, ValueError):
            pass


def _drain_stderr(child: subprocess.Popen, tail: collections.deque) -> None:
    assert child.stderr is not None
    for line in child.stderr:
        line = line.rstrip()
        if line:
            tail.append(line)
            log.info("mivnav build process: %s", line)


def _remove_temp_files(path: Path) -> None:
    """A killed child's temp file (``.<name>.tmp.<pid>``) — under the
    artifact lock, so no build is writing one."""
    try:
        names = os.listdir(path.parent)
    except OSError:
        return
    prefix = f".{path.name}.tmp."
    for name in names:
        if name.startswith(prefix):
            try:
                (path.parent / name).unlink()
                log.info("mivnav build: removed temp file %s", name)
            except OSError:
                pass
