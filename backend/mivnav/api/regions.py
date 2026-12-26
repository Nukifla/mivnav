# SPDX-License-Identifier: GPL-2.0-only
"""``GET /regions`` — every region a dataset can pick: the built-in "All
charts" first, then ``Config.regions``. Read-only; the stored ones are edited
through ``PATCH /config``."""

from __future__ import annotations

from fastapi import APIRouter, Depends

from mivnav.api.deps import Runtime, get_runtime
from mivnav.config.model import ALL_CHARTS_REGION_ID
from mivnav.data.regions import ALL_CHARTS_REGION_NAME

router = APIRouter(prefix="/regions")

__all__ = ["router"]


@router.get("")
def list_regions(runtime: Runtime = Depends(get_runtime)) -> dict:
    """Every region a dataset can pick. ``builtin`` marks "All charts", which is
    always listed, with no ``bboxes`` while no chart is installed.
    """
    charts = runtime.all_charts_region()
    builtin = {
        "id": ALL_CHARTS_REGION_ID,
        "name": ALL_CHARTS_REGION_NAME,
        "country": None,
        "bboxes": [b.model_dump() for b in charts.bboxes] if charts is not None else [],
        "builtin": True,
    }
    stored = [
        {**r.model_dump(include={"id", "name", "country", "bboxes"}), "builtin": False}
        for r in runtime.config.get().regions
    ]
    return {"regions": [builtin, *stored]}
