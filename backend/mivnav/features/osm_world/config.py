# SPDX-License-Identifier: GPL-2.0-only
"""The ``osm_world`` feature's config slice: ingest-bake tunables for the pre-baked
basemap, ``data_root/osm_world``, and the live tile fallback.
"""

from __future__ import annotations

import os
from pathlib import Path

from pydantic import Field, model_validator

from mivnav.config.base import Frozen

# Public, unauthenticated. Builds publish as <host>/<YYYYMMDD>.pmtiles;
# osm_world.ingest.resolve_build_url finds the newest one at run time.
DEFAULT_BUILD_HOST = "https://build.protomaps.com"

# Resolved via $PATH. Only used by a bake, not for serving.
DEFAULT_PMTILES_BINARY = "pmtiles"

# Matches Protomaps' documented retention (past week of daily builds).
DEFAULT_BUILD_LOOKBACK_DAYS = 7

# Size of a whole-planet extract by max zoom: z6 45 MB, z8 550 MB, z10 3.7 GB, z12
# 17 GB. z8 already has the main roads and every town.
DEFAULT_OSM_WORLD_MIN_ZOOM = 0
DEFAULT_OSM_WORLD_MAX_ZOOM = 8

# Separate from DEFAULT_OSM_WORLD_MAX_ZOOM: a region-scoped bake can afford more
# zoom than the whole planet (a Denmark-sized box at z12 is ~92 MB).
DEFAULT_OSM_WORLD_REGION_MAX_ZOOM = 12


def default_osm_world_live_cache_dir() -> Path:
    """XDG cache dir for the live tile fallback. Outside ``data_root``: a
    fetch-through cache, not a dataset a bake writes into.
    """
    cache_home = Path(os.environ.get("XDG_CACHE_HOME", Path.home() / ".cache"))
    return cache_home / "mivnav" / "osm_world-live"


# Vector tiles are only KB each, so this holds many viewed areas.
DEFAULT_OSM_WORLD_LIVE_CACHE_BUDGET = 512 * 1024 * 1024

# The daily Protomaps build itself tops out at z15. A per-dataset override may only
# lower this.
DEFAULT_OSM_WORLD_LIVE_MAX_ZOOM = 15

# How many tiles of a set may be scanned for place names; the scan zoom is the
# deepest that fits. 16384 is a whole world at z7: ~80 s on a PC and ~35 000 places.
# Each zoom deeper takes ~4x as long; 0 turns place indexing off.
DEFAULT_OSM_WORLD_PLACE_INDEX_TILE_BUDGET = 16384

# Daily build rotates once a day, so anything shorter buys nothing. A failed
# re-check still serves stale cached bytes rather than a hole (OsmWorldLiveCache.tile).
DEFAULT_OSM_WORLD_LIVE_REFRESH_S = 24 * 60 * 60

#: The basemap a brand-new install starts with (``first_start_datasets``): the live
#: whole-world cache, so the map works online at once, and an "All charts" bake, which
#: downloads by itself once charts are installed, so it works offline too. Everywhere
#: else, a coarse map of the whole world is downloaded at first start.
DEFAULT_LIVE_DATASET_ID = "osm-world-live"
DEFAULT_OVERVIEW_DATASET_ID = "osm-world-overview"
DEFAULT_BAKE_DATASET_ID = "osm-world-all-charts"


#: How often a scheduled basemap is downloaded again (~92 MB for Denmark). A new
#: chart area doesn't wait for it (``IngestSpec.baked_boxes``).
DEFAULT_BAKE_TTL_S = 30 * 24 * 60 * 60.0
#: After a failed download.
BAKE_RETRY_S = 10 * 60.0

#: ~45 MB: every coastline and the big towns.
OVERVIEW_MAX_ZOOM = 6
OVERVIEW_TTL_S = 180 * 24 * 60 * 60.0


def default_osm_world_datasets() -> tuple[dict, ...]:
    """The first-start basemap datasets, as ``DatasetConfig`` documents."""
    common = {"provider": "osm_world", "implementation": None, "enabled": True}
    return (
        {**common, "id": DEFAULT_LIVE_DATASET_ID, "name": "OSM world basemap - Live, whole world",
         "region_id": None, "mode": "live-cache", "schedule": "manual", "ttl_s": None, "params": {}},
        {**common, "id": DEFAULT_OVERVIEW_DATASET_ID,
         "name": "OSM world basemap - Whole world, coarse", "region_id": None, "mode": "bake",
         "schedule": "ttl", "ttl_s": OVERVIEW_TTL_S, "params": {"max_zoom": OVERVIEW_MAX_ZOOM}},
        {**common, "id": DEFAULT_BAKE_DATASET_ID, "name": "OSM world basemap - All charts",
         "region_id": "@all-charts", "mode": "bake", "schedule": "ttl",
         "ttl_s": DEFAULT_BAKE_TTL_S, "params": {}},
    )


class OsmWorldConfig(Frozen):
    """The ``osm_world`` feature module's config slice: boat-wide zoom defaults for
    the ingest bake, plus the live-cache tile fallback. Per-dataset
    ``OsmWorldDatasetParams`` override these.
    """

    build_host: str = Field(default=DEFAULT_BUILD_HOST, min_length=1)
    build_lookback_days: int = Field(default=DEFAULT_BUILD_LOOKBACK_DAYS, ge=1, le=31)
    pmtiles_binary: str = Field(default=DEFAULT_PMTILES_BINARY, min_length=1)
    min_zoom: int = Field(default=DEFAULT_OSM_WORLD_MIN_ZOOM, ge=0, le=15)
    max_zoom: int = Field(default=DEFAULT_OSM_WORLD_MAX_ZOOM, ge=0, le=15)
    region_max_zoom: int = Field(default=DEFAULT_OSM_WORLD_REGION_MAX_ZOOM, ge=0, le=15)
    live_cache_dir: Path = Field(default_factory=default_osm_world_live_cache_dir)
    live_cache_budget_bytes: int = Field(default=DEFAULT_OSM_WORLD_LIVE_CACHE_BUDGET, ge=0)
    live_max_zoom: int = Field(default=DEFAULT_OSM_WORLD_LIVE_MAX_ZOOM, ge=0, le=15)
    live_refresh_s: int = Field(default=DEFAULT_OSM_WORLD_LIVE_REFRESH_S, ge=1)
    place_index_tile_budget: int = Field(
        default=DEFAULT_OSM_WORLD_PLACE_INDEX_TILE_BUDGET, ge=0
    )

    @model_validator(mode="after")
    def _zoom_ordered(self) -> "OsmWorldConfig":
        if self.min_zoom > self.max_zoom:
            raise ValueError("need min_zoom <= max_zoom")
        return self
