# SPDX-License-Identifier: GPL-2.0-only
"""Generic background bake jobs (kernel).

The job/status spine (pending/running/done/error, one job at a time, background
daemon thread) every bakeable feature's ingest runner subclasses.
:class:`mivnav.features.ocharts.install.Installer` keeps its own: installing a chart
set has different stages.
"""

from mivnav.ingest.runner import (
    ST_DONE,
    ST_ERROR,
    ST_FETCH,
    ST_IDLE,
    BaseJobStatus,
    BBox,
    IngestRunner,
)

__all__ = [
    "ST_DONE",
    "ST_ERROR",
    "ST_FETCH",
    "ST_IDLE",
    "BBox",
    "BaseJobStatus",
    "IngestRunner",
]
