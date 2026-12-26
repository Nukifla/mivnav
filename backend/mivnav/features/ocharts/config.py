# SPDX-License-Identifier: GPL-2.0-only
"""The ``ocharts`` feature's config slice."""

from __future__ import annotations

import os
from pathlib import Path

from pydantic import Field

from mivnav.config.base import Frozen
from mivnav.features.ocharts.admission import DEFAULT_RENDER_BUDGET
from mivnav.features.ocharts.disk_tiles import DEFAULT_TILE_DISK_BUDGET
from mivnav.features.ocharts.service import (
    CHART_DETAIL_ANCHOR_MAX,
    CHART_DETAIL_ANCHOR_MIN,
    CHART_DETAIL_MAX,
    CHART_DETAIL_MIN,
    CHART_DETAIL_SPREAD_MAX,
    CHART_DETAIL_SPREAD_MIN,
    DEFAULT_CELL_BUDGET,
    DEFAULT_CHART_DETAIL,
    DEFAULT_CHART_DETAIL_ANCHOR,
    DEFAULT_CHART_DETAIL_SPREAD,
    DEFAULT_DETAIL_GAP,
    DEFAULT_HAZARD_BUDGET,
    DEFAULT_MAX_CELLS_PER_TILE,
    DEFAULT_OVER_ZOOM,
    DEFAULT_OVERVIEW_DETAIL_CUTOFF,
    DEFAULT_PARALLELISM,
    DEFAULT_PRETILE_MAX_ZOOM,
    DEFAULT_TILE_BUDGET,
    DEFAULT_UNDER_ZOOM,
    DEFAULT_WARM_OVERVIEW,
    PARALLELISM_MAX,
)
from mivnav.rescan import DEFAULT_RESCAN_INTERVAL


def default_daemon_dir() -> Path:
    cache_home = Path(os.environ.get("XDG_CACHE_HOME", Path.home() / ".cache"))
    return cache_home / "mivnav" / "oexserverd"


def default_tile_disk_dir() -> Path:
    cache_home = Path(os.environ.get("XDG_CACHE_HOME", Path.home() / ".cache"))
    return cache_home / "mivnav" / "tiles"


def default_work_dir() -> Path:
    runtime = os.environ.get("XDG_RUNTIME_DIR")
    base = Path(runtime) if runtime else Path(f"/tmp/mivnav-{os.getuid()}")
    return base / "mivnav-oex"


class OchartsConfig(Frozen):
    """Tunables of the on-demand o-charts service; almost all of it feeds
    ``OchartsService`` directly. The chart-sets directory is not one of them: it is
    ``data_root/ocharts``, so ``ocharts.runtime.build_ocharts_service`` keys on
    ``(data_root, OchartsConfig)``.
    """

    daemon_dir: Path = Field(default_factory=default_daemon_dir)
    work_dir: Path = Field(default_factory=default_work_dir)
    # None = auto-detect chartcore's `ingest --fetch-s52` cache.
    s52_path: Path | None = None
    # o-charts holds three RAM byte-LRUs (decoded cells, encoded tiles,
    # `/routing/verify`'s HazardIndexes); the descriptor sums them for its combined
    # RAM budget.
    cell_budget_bytes: int = Field(default=DEFAULT_CELL_BUDGET, ge=0)
    tile_budget_bytes: int = Field(default=DEFAULT_TILE_BUDGET, ge=0)
    hazard_budget_bytes: int = Field(default=DEFAULT_HAZARD_BUDGET, ge=0)
    # Not a cache: the admission budget for cold tile renders running at once, in
    # estimated peak RAM (see mivnav.features.ocharts.admission). A render heavier
    # than this still runs, alone. Lower it to trade low-zoom latency under
    # concurrency for a smaller worst-case RSS, on top of cell_budget_bytes +
    # tile_budget_bytes.
    render_budget_bytes: int = Field(default=DEFAULT_RENDER_BUDGET, ge=1)
    # Persistent disk cache of rendered /tiles/all tiles, so restarts don't
    # re-render (see mivnav.features.ocharts.disk_tiles). A byte budget like the RAM
    # ones; 0 disables it.
    tile_disk_dir: Path = Field(default_factory=default_tile_disk_dir)
    tile_disk_budget_bytes: int = Field(default=DEFAULT_TILE_DISK_BUDGET, ge=0)
    # Pre-render every charted /tiles/all tile down to this zoom into the disk
    # cache, in idle time (mivnav.features.ocharts.warm). null disables it; it
    # also needs `prefetch` on and a non-zero disk budget.
    pretile_max_zoom: int | None = Field(default=DEFAULT_PRETILE_MAX_ZOOM, ge=4, le=16)
    # About once a day, install newer editions of the sets already installed here,
    # replacing the old ones (see mivnav.features.ocharts.updates): the o-charts
    # shop's (needs the login; never assigns a licence slot) and
    # freenauticalchart.net's. Never installs a chart that is not installed.
    auto_update: bool = True
    # 0 rescans the chart dirs on every access. See OchartsStore.
    rescan_interval_s: float = Field(default=DEFAULT_RESCAN_INTERVAL, ge=0)
    # Decode overview cells in the background while idle, so a cold overview
    # viewport isn't N serialized 400ms decodes deep. See ocharts.warm.
    prefetch: bool = DEFAULT_WARM_OVERVIEW
    # Chart-detail cell-selection knobs, in zooms relative to the requested one:
    # over_zoom = how much finer a cell may be, under_zoom = how much coarser before
    # it only fills gaps, detail_gap = how much coarser an area's cell may be before
    # a finer one is pulled in, overview_detail_cutoff = the finest that fill may
    # reach.
    over_zoom: int = Field(default=DEFAULT_OVER_ZOOM, ge=0)
    under_zoom: int = Field(default=DEFAULT_UNDER_ZOOM, ge=0)
    detail_gap: int = Field(default=DEFAULT_DETAIL_GAP, ge=0)
    overview_detail_cutoff: int = Field(default=DEFAULT_OVERVIEW_DETAIL_CUTOFF, ge=0)
    max_cells_per_tile: int = Field(default=DEFAULT_MAX_CELLS_PER_TILE, ge=1)
    # SCAMIN gate multiplier B, boat-wide: the server drops SCAMIN-hidden features
    # off the shared tile, so a per-device value can't be honoured.
    chart_detail: float = Field(
        default=DEFAULT_CHART_DETAIL, ge=CHART_DETAIL_MIN, le=CHART_DETAIL_MAX
    )
    # SCAMIN turn-on spread `k` and anchor scale `A`, composing with chart_detail:
    # scamin' = A * (scamin / A) ** k. k=1 is a no-op.
    chart_detail_spread: float = Field(
        default=DEFAULT_CHART_DETAIL_SPREAD,
        ge=CHART_DETAIL_SPREAD_MIN,
        le=CHART_DETAIL_SPREAD_MAX,
    )
    chart_detail_anchor: float = Field(
        default=DEFAULT_CHART_DETAIL_ANCHOR,
        ge=CHART_DETAIL_ANCHOR_MIN,
        le=CHART_DETAIL_ANCHOR_MAX,
    )
    # Threads of chartcore's shared cut pool a single tile request may use; output
    # is byte-identical for any value.
    parallelism: int = Field(default=DEFAULT_PARALLELISM, ge=1, le=PARALLELISM_MAX)
