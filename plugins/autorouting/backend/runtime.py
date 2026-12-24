# SPDX-License-Identifier: GPL-2.0-only
"""The ``routing`` feature's runtime — the ``.mivnav`` artifact build
runner and its idle-time scheduler (:mod:`mivnav_plugin_autorouting.autobuild`),
started with the server (:func:`start_routing`).

Every route this feature SERVES is still computed statelessly from its
request body (see ``routes.py``): no store, no service, no config slice
to key a :class:`~mivnav.config.derived.Derived` on. What this runtime
now owns is the one long-lived thing the feature has: the background
build runner for the precomputed ``.mivnav`` artifact
(:mod:`mivnav_plugin_autorouting.artifact_build`).

**Why the runner is NOT a ``Derived``**, unlike POI's store: a
:class:`~mivnav.config.derived.Derived` is rebuilt whenever the config
slice it was keyed on changes, and this object owns a running background
thread — dropping it mid-build would orphan a job whose status nobody
could poll any more. It is a plain per-process singleton instead, and it
reads ``data_root``/``plugins.autorouting`` LIVE at the start of each build (the two
callables passed to its constructor), which is what makes a ``PATCH
/config`` take effect on the next build with no restart and no
re-minting. That is deliberately the opposite trade from
:class:`mivnav.features.poi.runtime.PoiRuntime`'s ingest runner, which
must be re-minted when its store identity moves; this runner holds no
store to go stale.
"""

from __future__ import annotations

import threading

from mivnav_plugin_autorouting.artifact_build import MivnavBuildRunner
from mivnav_plugin_autorouting.autobuild import AutoBuilder
from mivnav_plugin_autorouting.config import autorouting_config
from mivnav_plugin_autorouting.ready import ReadyMaker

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
        """The ``.mivnav`` build runner — one per process, created on
        first use. See the module docstring for why this is not keyed on
        a config slice."""
        with self._build_lock:
            if self._build is None:
                self._build = MivnavBuildRunner(
                    data_root=lambda: self._config.get().data_root,
                    catzoc_allowance_mode=(
                        lambda: autorouting_config(self._config.get()).artifact_catzoc_allowance_mode
                    ),
                    engine=lambda: autorouting_config(self._config.get()).engine,
                )
            return self._build

    def build_busy(self) -> bool:
        """Is a ``.mivnav`` build running right now? Read by
        :func:`routing_guard` — deliberately does NOT create a runner
        that does not exist yet (a boat that has never built anything is
        not busy, and a config guard must not have side effects)."""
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
    """Veto a config PATCH that would disrupt a running ``.mivnav``
    build — the same hook, and the same shape, as
    :func:`mivnav.features.ocharts.runtime.ocharts_guard`.

    A build decodes its chart set through the ``OchartsService`` it was
    handed (and, for an o-charts set, holds that service's oexserverd
    stopped while its child decodes). That service is a ``Derived`` keyed
    on the ocharts config slice and ``data_root``, so a patch touching
    either builds a replacement and CLOSES the one in use. After the
    decode the child process needs nothing from the server, so only the
    decode stage vetoes — an hour-long auto-build must not lock the chart
    settings. Only patches that would rebuild the service are vetoed."""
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
