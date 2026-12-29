# SPDX-License-Identifier: GPL-2.0-only
"""The background job that keeps one chart set's charts for the router and builds the
squares of the routing map they reach into (:mod:`.chart_map`), in a child process.

Started by ``POST /routing/mivnav/build`` or by the idle-time auto-build
(:mod:`.autobuild`), never as part of a chart install. Every number of the
build report goes on the polled status (:class:`JobStatus`): they are the only
evidence that the build saw the charts it should have.

:meth:`MivnavBuildRunner.build` refuses when the memory there is
(:mod:`.memguard`) or the disk will not do. A watchdog kills the child
(:mod:`.build_child`) when memory runs low; cancel kills it too.

An encrypted set is decoded through ``oexserverd``, of which only one can run
system-wide, so the server lends the child its daemon slot for the decode stage
(:class:`_DaemonLoan`). A cell that will not decode fails the build: the file
records only ``(chart_set_id, sequence)``, so nothing could tell that it covers less
than the set. Publishing is atomic and sealed (:mod:`.artifact_seal`); afterwards
the artifacts it supersedes are deleted (:mod:`.artifact_editions`).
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
from .artifact_editions import collect_stale_locked
from .artifact_seal import ARTIFACT_LOCK, artifact_access
from . import chart_map
from .mesh_plan import let_go
from .mivnav_artifact import artifact_dir, kept_as, mesh_path

log = logging.getLogger(__name__)

_CHILD = Path(__file__).with_name("build_child.py")

#: A build's peak memory: this much, and so much per byte of cell file.
#: One cell or one square at a time, so it is the densest square that counts.
#: Measured: 323 German cells, 166 MB of files, peak 412 MB; 81 Dutch ones,
#: 677 MB, 1142 MB.
MESH_PEAK_BYTES_PER_FILE_BYTE = 1.5
MESH_PEAK_BYTES_MIN = 300 << 20
#: What is kept of the cells, held from their decoding on.
MESH_KEPT_BYTES_PER_FILE_BYTE = 0.12
#: The set's kept charts and its squares on disk.
MESH_DISK_BYTES_PER_FILE_BYTE = 2
#: Free disk a build leaves on the artifact's filesystem, beyond the new files.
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
    """What a build will need, from the size of the set's cell files."""

    file_bytes: int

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

    def plan(
        self, snap: memguard.MemorySnapshot, reserve: int, *, decoded_resident: bool = False
    ) -> MemoryPlan:
        """The decoded cells are dropped before the peak, so once they are
        resident only the difference is still to come."""
        need = self.peak_bytes - (self.decode_bytes if decoded_resident else 0)
        room = None if snap.available is None else snap.available - reserve
        if room is None or need <= room:
            return MemoryPlan(need, reserve)
        return MemoryPlan(
            need,
            reserve,
            f"its estimated peak of {_mb(need)} does not fit: {snap.describe()}, minus "
            f"{_mb(reserve)} kept for the server, leaves {_mb(max(room, 0))}",
        )


@dataclass(frozen=True)
class MemoryPlan:
    """Does a build fit the memory there is, and if not, why."""

    peak_bytes: int
    reserve: int
    refusal: str | None = None


def _mb(n: int) -> str:
    return f"{n / 2**20:,.0f} MB"


def _file_bytes(cs) -> int:
    total = 0
    for cell in cs.cells:
        try:
            total += cell.path.stat().st_size
        except OSError:
            pass
    return total


def disk_refusal(directory: Path, estimate: BuildEstimate) -> tuple[int | None, str | None]:
    """``(free bytes, why not)`` for the new files on ``directory``'s
    filesystem."""
    free = memguard.disk_free(directory)
    need = estimate.disk_bytes + DISK_MARGIN_BYTES
    if free is None or free >= need:
        return free, None
    return free, (
        f"it needs ~{_mb(need)} of disk and {directory} has {_mb(free)} free"
    )


@dataclass(frozen=True)
class _Preflight:
    """What :meth:`MivnavBuildRunner.build` checked before starting."""

    estimate: BuildEstimate
    snap: memguard.MemorySnapshot
    plan: MemoryPlan
    disk_free: int | None


class _DaemonLoan:
    """The server's oexserverd, stopped and held for a build child's decode stage
    through the host's ``OchartsService.lend_daemon()``.
    """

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
    """What a build reports, on top of
    :class:`~mivnav.ingest.runner.BaseJobStatus`'s generic fields. All default to
    0/empty.
    """

    #: Which chart set this build is for, and at what ``sequence`` — the
    #: identity written into the artifact's own header, so a reader can
    #: tell what a later ``staleness()`` complaint is comparing against.
    chart_set_id: str = ""
    chart_set_sequence: int = 0
    #: Where the set's kept charts were published.
    path: str = ""
    bytes: int = 0
    #: Sealed with this machine's key (:mod:`.artifact_seal`) — always for
    #: a set with o-charts-encrypted cells; plaintext only for a free set
    #: while the key cannot be had.
    sealed: bool = False

    #: Chart cells the build decoded and saw. Near zero for a set that has hundreds
    #: means the build saw nothing.
    cell_count: int = 0
    #: Cells that would not decode. Always 0 on a ``done`` build: one unreadable
    #: cell fails the job.
    skipped_cells: int = 0
    #: What was made of the squares built.
    triangles: int = 0
    marks: int = 0
    dropped_edges: int = 0
    #: Wall clock, seconds, of the build after the decode stage.
    build_seconds: float = 0.0
    #: Wall clock, seconds, of the decode stage that runs before the build.
    decode_seconds: float = 0.0

    #: Started by the idle-time auto-build rather than a request.
    auto: bool = False
    #: Projected peak memory (bytes) and what it was projected from; the
    #: memory there was at the pre-flight check (``MemAvailable`` or the
    #: cgroup's headroom, whichever is smaller).
    estimated_peak_bytes: int = 0
    estimate_basis: str = ""
    memory_available_bytes: int = 0
    #: What was kept for the server.
    server_reserve_bytes: int = 0
    #: What the decoded cells hold, as the child measured them.
    decoded_bytes: int = 0
    #: The new files, and the disk free at the pre-flight.
    estimated_disk_bytes: int = 0
    disk_free_bytes: int = 0
    #: The build child, and the most it held resident.
    child_pid: int = 0
    child_peak_rss_bytes: int = 0
    #: Files deleted after the publish because nothing uses them any more.
    superseded: list[str] = field(default_factory=list)


class MivnavBuildRunner(IngestRunner[JobStatus]):
    """One background ``.mivnav`` build at a time, in a child process;
    status is poll-able.

    ``data_root`` is read live at the start of each build, so a ``PATCH /config``
    takes effect on the next build without re-minting the runner.
    ``memory`` returns the current :class:`~.memguard.MemorySnapshot` (replaced in
    tests).
    """

    status_cls = JobStatus
    busy_error = MivnavBuildError
    job_name = "mivnav artifact build"

    def __init__(
        self,
        data_root: Callable[[], Path],
        memory: Callable[[], memguard.MemorySnapshot] = memguard.snapshot,
        reserve: Callable[[], int] = memguard.SERVER_RESERVE.bytes,
    ) -> None:
        super().__init__()
        self._data_root = data_root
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
        """Start a background build for ``chart_set_id``. Returns immediately; poll
        :meth:`~mivnav.ingest.runner.IngestRunner.status`.

        ``chart_set_id=None`` is allowed only when exactly one chart set is
        installed. The set, the key and the memory pre-flight are resolved
        here, synchronously, so an unknown set or a build that would not
        fit is an immediate error (a 409), not a background failure.
        """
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
        # Raises UnusableChartSetId for an id that must never be joined
        # onto a path.
        path = mesh_path(data_root, chart_set_id)
        key, refused = artifact_access(ocharts, chart_set_id, artifact_dir(data_root))
        if refused is not None:
            raise MivnavBuildError(f"refusing to build an unsealed artifact: {refused}")

        estimate = BuildEstimate(_file_bytes(cs))
        # An opened mesh is a few hundred MB the build may need; the next
        # route opens it again.
        let_go()
        snap = self.memory()
        plan = estimate.plan(snap, self.reserve())
        if plan.refusal is not None:
            raise MivnavBuildError(
                f"not building {chart_set_id}: {plan.refusal} (from {estimate.basis})",
                kind="memory",
            )
        free, refusal = disk_refusal(path.parent, estimate)
        if refusal is not None:
            raise MivnavBuildError(f"not building {chart_set_id}: {refusal}", kind="disk")
        pre = _Preflight(estimate, snap, plan, free)

        self._start(
            f"{chart_set_id} ({len(cs.cells)} cells)",
            lambda: self._build(ocharts, cs, path, key, pre, auto),
        )

    def _interrupt(self) -> None:
        """Cancel: kill the child — the build really stops."""
        with self._child_lock:
            child = self._child
        if child is not None:
            _kill(child)

    def _build(self, ocharts, cs, path, key, pre, auto) -> None:
        # A short wait: the sealer's clean-up holds the lock for moments
        # (sealing an old file holds it for minutes, and then this refuses).
        if not _PROCESS_BUILD_LOCK.acquire(timeout=30.0):
            raise MivnavBuildError(
                "another mivnav artifact build (or the sealing or clean-up of "
                "artifacts) is already running in this process — wait for it"
            )
        try:
            self._build_locked(ocharts, cs, path, key, pre, auto)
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
        key: bytes | None,
        pre: _Preflight,
        auto: bool,
    ) -> None:
        estimate, snap, plan = pre.estimate, pre.snap, pre.plan
        self._update(
            state=ST_FETCH,
            chart_set_id=cs.id,
            chart_set_sequence=cs.sequence,
            path=str(path),
            sealed=key is not None,
            auto=auto,
            estimated_peak_bytes=plan.peak_bytes,
            estimate_basis=estimate.basis,
            memory_available_bytes=snap.available or 0,
            server_reserve_bytes=plan.reserve,
            estimated_disk_bytes=estimate.disk_bytes,
            disk_free_bytes=pre.disk_free or 0,
        )
        self._log(
            f"estimated peak {_mb(plan.peak_bytes)} (from {estimate.basis}); "
            f"{snap.describe()}; {_mb(plan.reserve)} kept for the server"
        )
        needs_daemon = any(
            chartcore.chart_kind(str(c.path)) in ("oesu", "oesenc") for c in cs.cells
        )
        job: dict = {
            "set_id": cs.id,
            "sequence": cs.sequence,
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
            "squares": self._squares(ocharts, cs, path, key),
        }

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
            let_go()

        self._publish_report(cs, report)
        try:
            installed = {sid: s.sequence for sid, s in ocharts.sets().items()}
            superseded = collect_stale_locked(path.parent, installed)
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
        the build itself. ``go`` tells the child to start it."""
        estimate = pre.estimate
        snap = self.memory()
        plan = estimate.plan(snap, self.reserve(), decoded_resident=True)
        if plan.refusal is not None:
            raise MivnavBuildError(
                f"not building {cs.id} after decoding: {plan.refusal} (from {estimate.basis})",
                kind="memory",
            )
        decoded = int(decoded_bytes) if decoded_bytes is not None else estimate.decode_bytes
        self._update(
            state=ST_BAKE,
            estimated_peak_bytes=plan.peak_bytes + decoded,
            decoded_bytes=decoded,
        )
        self._progress(0, 0, task="starting build")
        self._log(
            f"building: {_mb(plan.peak_bytes)} more "
            f"expected over {_mb(decoded)} of decoded cells; {snap.describe()}"
        )
        try:
            child.stdin.write("go\n")
            child.stdin.flush()
        except BrokenPipeError:
            pass  # the child is gone; its exit is reported by the caller

    def _publish_report(self, cs, report: dict) -> None:
        status = self.status()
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
        log.info("mivnav build %s: %d cells, %s", cs.id, status["cell_count"], text)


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
