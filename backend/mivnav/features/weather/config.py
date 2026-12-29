# SPDX-License-Identifier: GPL-2.0-only
"""The ``weather`` section of ``config.json``, and which datasets are forecast
areas. A leaf: ``config/model.py`` imports it."""

from __future__ import annotations

from typing import Any

from mivnav.config.base import Frozen


class WeatherConfig(Frozen):
    #: Open-Meteo's public bucket, or a copy of it.
    upstream_tiles_url: str = "https://openmeteo.s3.amazonaws.com"


def area_datasets(config: Any) -> list[Any]:
    """Every enabled forecast area. A dataset left from the old weather view
    has no box, and is not one."""
    return [
        ds
        for ds in config.datasets
        if ds.provider == "weather" and ds.enabled and (ds.params or {}).get("bbox")
    ]
