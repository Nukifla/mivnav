# SPDX-License-Identifier: GPL-2.0-only
"""The periodic dataset scheduler: an in-process loop, started alongside the app,
that dispatches due datasets through the same path ``POST /datasets/{id}/ingest``
uses.

It also tracks its own dispatch attempts: a failing bake leaves no new file, so the
mtime on disk alone would make it retry on every tick.
"""

from __future__ import annotations

import logging
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import TYPE_CHECKING

from pydantic import ValidationError

from mivnav.config.base import dataset_dir
from mivnav.config.dataset_layout import dataset_disk_stats
from mivnav.config.model import ALL_CHARTS_REGION_ID
from mivnav.data.provider import (
    DatasetProviderNotBakeable,
    NoChartsInstalled,
    UnknownDatasetProvider,
    UnknownDatasetRegion,
    dataset_due,
    trigger_dataset_ingest,
)
from mivnav.data.regions import Box, covers

if TYPE_CHECKING:
    from mivnav.api.deps import Runtime
    from mivnav.config.model import Config, DatasetConfig
    from mivnav.feature import IngestSpec

log = logging.getLogger(__name__)

#: Not a config field: there is nothing here to tune.
POLL_INTERVAL_S = 60.0

#: The first sweep: soon, so a new boat gets its world map at once, but not during startup.
FIRST_WAIT_S = 5.0

#: Generous headroom, not a measured worst case — a tick only starts a
#: runner's background thread, it doesn't block for the bake.
_STOP_TIMEOUT = 10.0


class DatasetScheduler:
    """Owns one background thread that wakes every ``POLL_INTERVAL_S`` and
    checks every declared dataset for due-ness, dispatching each one that is.

    Construct with the process :class:`~mivnav.api.deps.Runtime`; call
    :meth:`start` at application startup and :meth:`stop` at shutdown (see
    the FastAPI lifespan in :mod:`mivnav.api.app`) — the same contract
    :class:`~mivnav.features.route.watcher.NavWatcher` already has.
    """

    def __init__(
        self, runtime: "Runtime", *, interval_s: float = POLL_INTERVAL_S
    ) -> None:
        self._runtime = runtime
        self._interval_s = interval_s
        self._thread: threading.Thread | None = None
        self._stop_event = threading.Event()
        #: dataset id -> monotonic time of last dispatch attempt. Never cleared on
        #: removal.
        self._last_attempt: dict[str, float] = {}
        #: dataset id -> the chart boxes seen on the last sweep / last sent to bake.
        self._seen_boxes: dict[str, tuple[Box, ...]] = {}
        self._tried_boxes: dict[str, tuple[Box, ...]] = {}

    # -- lifecycle -----------------------------------------------------------

    def start(self) -> None:
        """Start the background thread. Idempotent; safe to call once."""
        if self._thread is not None:
            return
        self._stop_event.clear()
        self._thread = threading.Thread(
            target=self._run, name="dataset-scheduler", daemon=True
        )
        self._thread.start()

    def stop(self) -> None:
        """Stop the background thread. Idempotent."""
        thread = self._thread
        if thread is None:
            return
        self._stop_event.set()
        thread.join(timeout=_STOP_TIMEOUT)
        if thread.is_alive():
            log.warning("the dataset scheduler did not stop within %ss", _STOP_TIMEOUT)
        self._thread = None

    def _run(self) -> None:
        # Wait first, then tick, so startup is not slowed by a sweep.
        wait = min(FIRST_WAIT_S, self._interval_s)
        while not self._stop_event.wait(wait):
            self.tick()
            wait = self._interval_s

    # -- the sweep -------------------------------------------------------

    def tick(self) -> None:
        """Check every declared dataset once and dispatch each one that is
        due. Public (not just an internal ``_tick``) so a test can drive a
        sweep directly rather than waiting out a real ``POLL_INTERVAL_S``."""
        config = self._runtime.config.get()
        for dataset in config.datasets:
            try:
                self._maybe_dispatch(config, dataset)
            except Exception:  # noqa: BLE001 — one dataset's fault must not kill the sweep
                log.exception(
                    "dataset scheduler failed checking dataset %r", dataset.id
                )

    def _maybe_dispatch(self, config: "Config", dataset: "DatasetConfig") -> None:
        if not dataset_due(dataset, None, now=datetime.now(timezone.utc)):
            return  # never scheduled: spare the disk
        registry = self._runtime.provider_registry()
        provider = next((p for p in registry if p.id == dataset.provider), None)
        spec = provider.ingest if provider is not None else None
        directory = dataset_dir(config.data_root, dataset.provider, dataset.id)
        _, last_bake_at = dataset_disk_stats(directory)
        new_boxes = self._uncovered_charts(dataset, spec, directory)
        if new_boxes is not None and self._seen_boxes.get(dataset.id) != new_boxes:
            # Charts are often installed several at a time: wait until a whole
            # sweep has passed without another one.
            self._seen_boxes[dataset.id] = new_boxes
            return
        if new_boxes is None and not dataset_due(
            dataset, last_bake_at, now=datetime.now(timezone.utc)
        ):
            return

        if config.network.save_data and not (spec is not None and spec.essential):
            return  # stays due: baked once "Save data" is off, or by hand

        # At most one attempt per ttl_s (or the source's shorter retry_s), except for
        # charts no attempt has included yet.
        floor = dataset.ttl_s or 0
        if spec is not None and spec.retry_s is not None:
            floor = min(floor, spec.retry_s)
        last_attempt = self._last_attempt.get(dataset.id)
        now_monotonic = time.monotonic()
        untried = new_boxes is not None and self._tried_boxes.get(dataset.id) != new_boxes
        if not untried and last_attempt is not None and (now_monotonic - last_attempt) < floor:
            return

        runner = self._runtime.dataset_runner(dataset.id)
        if runner is None:
            return  # no generic bake path (o-charts) or an unregistered provider

        if runner.busy():
            return  # already running; don't pile another trigger on top

        self._last_attempt[dataset.id] = now_monotonic
        if new_boxes is not None:
            self._tried_boxes[dataset.id] = new_boxes
        try:
            regions = self._runtime.dataset_regions(dataset)
            trigger_dataset_ingest(registry, regions, dataset, runner)
        except NoChartsInstalled:
            # Not an attempt: bake soon after the first chart is installed
            # instead of a whole ttl_s later.
            self._last_attempt.pop(dataset.id, None)
            log.debug("dataset %r waits for a chart to be installed", dataset.id)
            return
        except (
            UnknownDatasetProvider,
            DatasetProviderNotBakeable,
            UnknownDatasetRegion,
            ValidationError,
            ValueError,
            runner.busy_error,
        ):
            log.warning(
                "scheduled bake for dataset %r could not start", dataset.id, exc_info=True
            )
            return
        log.info(
            "dataset scheduler started a bake for %r (schedule=%r, ttl_s=%r, "
            "last_bake_at=%r)",
            dataset.id, dataset.schedule, dataset.ttl_s, last_bake_at,
        )

    def _uncovered_charts(
        self, dataset: "DatasetConfig", spec: "IngestSpec | None", directory: Path
    ) -> tuple[Box, ...] | None:
        """The boxes of all installed charts, if some lie outside what an "All
        charts" ``dataset`` last baked; ``None`` when nothing is missing."""
        if dataset.region_id != ALL_CHARTS_REGION_ID or spec is None or spec.baked_boxes is None:
            return None
        region = self._runtime.all_charts_region()
        baked = spec.baked_boxes(directory)
        if region is None or baked is None:
            return None
        boxes = tuple(b.as_tuple() for b in region.bboxes)
        return None if covers(baked, boxes) else boxes
