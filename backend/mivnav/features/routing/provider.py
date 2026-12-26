# SPDX-License-Identifier: GPL-2.0-only
"""The ``routing`` feature's ``/providers`` descriptor. A compute API with nothing
of its own to cache or bake, so ``cache=None``, ``ingest=None``, and ``stats``
reports capability rather than dataset size.
"""

from __future__ import annotations

from mivnav.features.routing.runtime import RoutingRuntime

from mivnav.config.model import Config
from mivnav.feature import DataProvider, Refresh


def routing_data_provider(config: Config, runtime: RoutingRuntime) -> DataProvider:
    del config, runtime  # nothing to read

    def stats() -> dict:
        return {"engine": "mivnav"}

    return DataProvider(
        id="routing",
        kind="live-stream",
        cache=None,
        refresh=Refresh("live"),
        prefetch=None,
        config_slice=None,
        label="Routing",
        stats=stats,
    )
