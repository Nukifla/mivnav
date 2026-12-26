# SPDX-License-Identifier: GPL-2.0-only
"""The ``routing`` feature's runtime: the ``.mivnav`` build runner
(:mod:`mivnav.features.routing.artifact_build`) and its idle-time scheduler
(:mod:`mivnav.features.routing.autobuild`), started with the server
(:func:`start_routing`). Routes themselves are computed statelessly from the request
body (``routes.py``).

The runner is a plain per-process singleton, not a
:class:`~mivnav.config.derived.Derived`: rebuilding it on a config change would
orphan a running build. It reads ``data_root``/``routing`` live at the start of each
build instead.
"""

from __future__ import annotations

import threading

from mivnav.features.routing.artifact_build import MivnavBuildRunner
from mivnav.features.routing.autobuild import AutoBuilder
from mivnav.features.routing.ready import ReadyMaker

from mivnav.config.model import Config
from mivnav.feature import FeatureCtx


class RoutingRuntime:
    def __init__(self, ctx: FeatureCtx) -> None:
        self._config = ctx.config
        self._build: MivnavBuildRunner | None = None
        self._build_lock = threading.Lock()
        self.autobuild = AutoBuilder(
            self.artifact_build_runner,
            self._config.get,
            service=ctx.ocharts,
            installing=ctx.charts_installing,
        )
        #: The map kept ready for this boat.
        self.ready = ReadyMaker(
            self._config.get,
            service=ctx.ocharts or (lambda: None),
            signalk=ctx.signalk,
            wait=lambda: (
                self.build_busy()
                or (ctx.charts_installing is not None and ctx.charts_installing())
            ),
        )

    def artifact_build_runner(self) -> MivnavBuildRunner:
        """The ``.mivnav`` build runner: one per process, created on first use."""
        with self._build_lock:
            if self._build is None:
                self._build = MivnavBuildRunner(
                    data_root=lambda: self._config.get().data_root,
                    catzoc_allowance_mode=(
                        lambda: self._config.get().routing.artifact_catzoc_allowance_mode
                    ),
                    engine=lambda: self._config.get().routing.engine,
                )
            return self._build

    def build_busy(self) -> bool:
        """Is a ``.mivnav`` build running right now? Read by :func:`routing_guard`,
        so it must not create a runner as a side effect.
        """
        with self._build_lock:
            return self._build is not None and self._build.busy()

    def build_decoding(self) -> bool:
        """Is a build still decoding through the chart service it was
        started with? After that its child process needs nothing from the
        server."""
        with self._build_lock:
            return self._build is not None and self._build.decoding()

    def close(self) -> None:
        """Stop the auto-build scheduler and cancel a running build (its
        child process is killed), then drop the reference. Not joined:
        this must return promptly. Publishing is atomic and a process-wide
        lock keeps a successor runtime's fresh runner from racing this
        one's tail."""
        self.autobuild.close()
        self.ready.close()
        with self._build_lock:
            build, self._build = self._build, None
        if build is not None:
            build.cancel()


def routing_guard(runtime: RoutingRuntime, current: Config, candidate: Config) -> str | None:
    """Veto a config PATCH that would disrupt a running ``.mivnav`` build, like
    :func:`mivnav.features.ocharts.runtime.ocharts_guard`.

    A build decodes its chart set through the ``OchartsService`` it was handed; a
    patch touching the ocharts config slice or ``data_root`` closes that one. After
    the decode the child needs nothing from the server, so only the decode stage
    vetoes.
    """
    if candidate.ocharts == current.ocharts and candidate.data_root == current.data_root:
        return None
    if runtime.build_decoding():
        return (
            "a mivnav routing-artifact build is decoding its charts; chart configuration "
            "cannot change until it finishes (POST /routing/mivnav/build/cancel "
            "to stop it)"
        )
    return None


def build_routing_runtime(ctx: FeatureCtx) -> RoutingRuntime:
    return RoutingRuntime(ctx)


def start_routing(runtime: RoutingRuntime) -> None:
    """The feature's ``startup`` hook: run the auto-build scheduler from
    server start, not from the first routing request, and get the map ready
    for this boat."""
    runtime.autobuild.start()
    runtime.ready.start()
