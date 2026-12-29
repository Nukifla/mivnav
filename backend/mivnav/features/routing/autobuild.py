# SPDX-License-Identifier: GPL-2.0-only
"""Idle-time automatic builds of the routing map, and its clean-up.

Chart sets update roughly weekly, each update under a new set id, and there are no
routes on charts that are not on the map. This builds what is missing when the server
is idle: no route request for ``RoutingConfig.artifact_auto_build_idle_min`` minutes,
none running, no build running. After a start with charts that are not on the map, or
when the installed charts change, it waits only :data:`AFTER_CHARTS_IDLE_S`. One build
at a time, through the same runner and memory checks as a manual one
(:mod:`.artifact_build`); ``artifact_auto_build: false`` turns it off.

A failed or refused build of a set is not retried for :data:`RETRY_AFTER_FAILURE_S`;
a cancelled one not again for that set edition while the server runs.

The scheduler starts with the server and resolves the live chart service on each
tick (``FeatureCtx.ocharts``). Without that accessor (a test's hand-built builder)
it uses the service the endpoints last handed it (:meth:`AutoBuilder.saw_service`).
"""

from __future__ import annotations

import logging
import threading
import time
import weakref
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from pathlib import Path

import chartcore

from mivnav.memory import trim_heap

from . import chart_map
from .artifact_build import MivnavBuildError, MivnavBuildRunner
from .artifact_editions import collect_stale
from .artifact_seal import ARTIFACT_LOCK
from .mivnav_artifact import UnusableChartSetId, artifact_dir, artifact_status

log = logging.getLogger(__name__)

TICK_S = 60.0
RETRY_AFTER_FAILURE_S = 6 * 3600.0
#: Idle time that is enough after a chart download or update.
AFTER_CHARTS_IDLE_S = 60.0
#: No route for this long: let go of the opened routing mesh (a few hundred
#: MB; the next route takes a moment longer).
MESH_CACHE_IDLE_S = 600.0


class RouteActivity:
    #: There was no map to answer it with: it does not hold back the build of one.
    unanswered = False


class AutoBuilder:
    def __init__(
        self,
        runner: Callable[[], MivnavBuildRunner],
        config: Callable[[], object],
        clock: Callable[[], float] = time.monotonic,
        service: Callable[[], object | None] | None = None,
        installing: Callable[[], bool] | None = None,
    ) -> None:
        self._runner = runner
        self._config = config
        #: The host's live chart-service accessor (``FeatureCtx.ocharts``).
        self._service_source = service
        #: The host's "a chart install is running" (``FeatureCtx.charts_installing``).
        self._installing = installing
        #: Set id -> sequence at the last tick (``None``: no tick yet).
        self._installed: dict[str, int] | None = None
        #: The charts changed and what that left unbuilt is not built yet.
        self._charts_changed = False
        self._clock = clock
        self._lock = threading.Lock()
        self._service: weakref.ReferenceType | None = None
        self._last_route = clock()
        self._active_routes = 0
        self._thread: threading.Thread | None = None
        self._halt = threading.Event()
        #: (set id, sequence) -> monotonic time it may be tried again
        #: (``inf``: not while this process runs).
        self._retry_at: dict[tuple[str, int], float] = {}
        self._seen_finished: float | None = None
        self.last_decision = "not started"
        #: Set id -> why the last tick that tried it did not build it.
        self.last_refusals: dict[str, str] = {}

    # -- what the endpoints tell it ------------------------------------------

    def start(self) -> None:
        """Start the scheduler thread (idempotent; not after :meth:`close`)."""
        with self._lock:
            if self._thread is None and not self._halt.is_set():
                self._thread = threading.Thread(
                    target=self._loop, name="mivnav-auto-build", daemon=True
                )
                self._thread.start()

    def saw_service(self, ocharts) -> None:
        """Remember the chart service (the fallback when there is no host
        accessor) and start the scheduler thread."""
        try:
            ref = weakref.ref(ocharts)
        except TypeError:
            return
        with self._lock:
            self._service = ref
        self.start()

    def _current_service(self):
        if self._service_source is not None:
            service = self._service_source()
            if service is not None:
                return service
        with self._lock:
            return self._service() if self._service is not None else None

    @contextmanager
    def route_activity(self, ocharts) -> Iterator[RouteActivity]:
        """Around a route request: the boat is not idle while it runs,
        nor for the idle time after, and the charts' background work waits."""
        self.saw_service(ocharts)
        activity = RouteActivity()
        with self._lock:
            self._active_routes += 1
        try:
            with ocharts.foreground():
                yield activity
        finally:
            with self._lock:
                self._active_routes -= 1
                if not activity.unanswered:
                    self._last_route = self._clock()

    def close(self) -> None:
        self._halt.set()

    def status(self) -> dict:
        cfg = self._config().routing
        now = self._clock()
        with self._lock:
            held = {
                f"{sid} (sequence {seq})": None if at == float("inf") else round(at - now)
                for (sid, seq), at in self._retry_at.items()
                if at > now
            }
            idle_s = round(now - self._last_route)
        return {
            "enabled": cfg.artifact_auto_build,
            "idle_minutes": cfg.artifact_auto_build_idle_min,
            "idle_for_s": idle_s,
            "last_decision": self.last_decision,
            "last_refusals": dict(self.last_refusals),
            "not_retried_before_s": held,
        }

    # -- the scheduler ----------------------------------------------------------

    def _loop(self) -> None:
        while not self._halt.wait(TICK_S):
            try:
                self.tick()
            except Exception:  # noqa: BLE001 — the scheduler must not die
                log.exception("mivnav auto-build: tick failed")

    def _decide(self, text: str) -> str:
        if text != self.last_decision:
            log.info("mivnav auto-build: %s", text)
        self.last_decision = text
        return text

    def tick(self) -> str:
        """One scheduling decision; returns what it did (also kept in
        :attr:`last_decision`)."""
        config = self._config()
        cfg = config.routing
        runner = self._runner()
        self._note_finished(runner)
        self._drop_idle_mesh()
        if not cfg.artifact_auto_build:
            return self._decide("off (artifact_auto_build is false)")
        try:
            ocharts = self._current_service()
        except Exception as e:  # noqa: BLE001 — the host failed to build it
            return self._decide(f"waiting: the chart service is unavailable ({e})")
        with self._lock:
            active = self._active_routes
            idle_s = self._clock() - self._last_route
        if ocharts is None:
            return self._decide("waiting: no chart service seen yet")
        if self._installing is not None and self._installing():
            return self._decide("waiting: charts are being installed")
        sets = ocharts.sets()
        installed = {sid: cs.sequence for sid, cs in sets.items()}
        before, self._installed = self._installed, installed
        if before is not None and before != installed:
            self._charts_changed = True
            return self._decide("waiting: the installed charts just changed")
        if before is None and self._outdated(ocharts, config.data_root, sets):
            self._charts_changed = True
        if runner.busy():
            return self._decide("waiting: a build is running")
        idle_needed = cfg.artifact_auto_build_idle_min * 60.0
        if self._charts_changed:
            idle_needed = min(idle_needed, AFTER_CHARTS_IDLE_S)
        if active or idle_s < idle_needed:
            return self._decide("waiting: routes were asked for recently")

        data_root: Path = config.data_root
        directory = artifact_dir(data_root)
        collect_stale(directory, installed, ARTIFACT_LOCK)
        if directory.is_dir() and ARTIFACT_LOCK.acquire(blocking=False):
            try:
                chart_map.tidy(ocharts, directory)
            finally:
                ARTIFACT_LOCK.release()

        now = self._clock()
        candidates: list[tuple[bool, str]] = []
        held = 0
        for set_id, cs in sorted(sets.items()):
            if not cs.cells:
                continue
            try:
                status = artifact_status(data_root, set_id, cs.sequence, ocharts=ocharts)
            except UnusableChartSetId:
                continue
            if status["usable"] or status["kind"] == "locked":
                continue
            if self._retry_at.get((set_id, cs.sequence), 0.0) > now:
                held += 1
                continue
            # A set that was on the map before is one routes use: build
            # those first.
            candidates.append((status["kind"] == "missing", set_id))
        if not candidates:
            self._charts_changed = False
            if held:
                return self._decide(f"idle: nothing to build ({held} held back after a failure)")
            return self._decide("idle: every installed chart set is on the map")

        refusals: dict[str, str] = {}
        kinds: dict[str, int] = {}
        for _new, set_id in sorted(candidates):
            cs = sets[set_id]
            try:
                runner.build(ocharts, set_id, auto=True)
            except MivnavBuildError as e:
                with self._lock:
                    self._retry_at[(set_id, cs.sequence)] = now + RETRY_AFTER_FAILURE_S
                refusals[set_id] = str(e)
                kind = getattr(e, "kind", "other")
                kinds[kind] = kinds.get(kind, 0) + 1
                # The one log line per refusal; the decision only counts.
                log.info("mivnav auto-build: %s", e)
                if runner.busy():
                    break
                continue
            self.last_refusals = refusals
            return self._decide(f"building {set_id}")
        self.last_refusals = refusals
        why = ", ".join(f"{n} {k}" for k, n in sorted(kinds.items()))
        return self._decide(
            f"not building: {len(refusals)} set(s) refused ({why}); see last_refusals"
        )

    @staticmethod
    def _outdated(ocharts, data_root: Path, sets: dict) -> bool:
        """Are there charts that are not on the map as they are now?"""
        for set_id, cs in sets.items():
            try:
                status = artifact_status(data_root, set_id, cs.sequence, ocharts=ocharts)
            except UnusableChartSetId:
                continue
            if not status["usable"] and status["kind"] != "locked":
                return True
        return False

    def _drop_idle_mesh(self) -> None:
        with self._lock:
            idle = not self._active_routes and self._clock() - self._last_route > MESH_CACHE_IDLE_S
        if idle and chartcore.mesh_cache_clear(home=False):
            trim_heap("idle routing mesh")

    def _note_finished(self, runner: MivnavBuildRunner) -> None:
        """Hold back a set whose auto build failed or was cancelled."""
        status = runner.status()
        if not status.get("auto") or status["state"] != "error":
            return
        if status["finished"] == self._seen_finished:
            return
        self._seen_finished = status["finished"]
        key = (status["chart_set_id"], status["chart_set_sequence"])
        cancelled = status["error"] == "cancelled"
        with self._lock:
            self._retry_at[key] = (
                float("inf") if cancelled else self._clock() + RETRY_AFTER_FAILURE_S
            )
        log.info(
            "mivnav auto-build: %s %s; not retried %s",
            status["chart_set_id"],
            "was cancelled" if cancelled else f"failed ({status['error']})",
            "while the server runs" if cancelled else f"for {RETRY_AFTER_FAILURE_S / 3600:.0f} h",
        )
