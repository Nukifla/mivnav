# SPDX-License-Identifier: GPL-2.0-only
"""The ``themes`` feature's ``/providers`` descriptor (``kind="static-asset"``).
:class:`.ThemeStore` rescans on every request.
"""

from __future__ import annotations

from mivnav.config.model import Config
from mivnav.feature import DataProvider, Refresh
from mivnav.features.themes.runtime import ThemesRuntime
from mivnav.features.themes.store import user_theme_dir


def themes_data_provider(config: Config, runtime: ThemesRuntime) -> DataProvider:
    del config  # no config slice — themes owns no config fields

    def stats() -> dict:
        snapshot = runtime.store().snapshot()
        return {
            "themes": len(snapshot.themes),
            "ids": list(snapshot.ids),
            # Shown so a user can check where an edited theme should go.
            "user_dir": str(user_theme_dir()),
        }

    return DataProvider(
        id="themes",
        label="Themes",
        kind="static-asset",
        cache=None,
        refresh=Refresh("sequence-rescan"),
        prefetch=None,
        config_slice=None,
        stats=stats,
    )
