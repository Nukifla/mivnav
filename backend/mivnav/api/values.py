# SPDX-License-Identifier: GPL-2.0-only
"""``GET /values/history`` — the last hour of the dashboard's values, in 10 s
steps, for the trend lines. A screen asks once when it connects and appends
from ``/signalk/stream`` after that. See :mod:`mivnav.signalk.history`."""

from __future__ import annotations

from typing import Annotated, Any

from fastapi import APIRouter, Depends, Query
from pydantic import BaseModel

from mivnav.api.deps import Runtime, get_runtime
from mivnav.signalk.history import MAX_MINUTES

router = APIRouter(prefix="/values")


class HistorySeries(BaseModel):
    """One value per step, oldest first; ``null`` = nothing was reported in
    that step. Every list is ``minutes * 60 / step_s`` long."""

    #: Speed over ground, m/s.
    sog: list[float | None]
    #: The depth the depth tile leads with, m.
    depth: list[float | None]
    #: True wind speed, m/s.
    tws: list[float | None]
    #: Apparent wind speed, m/s.
    aws: list[float | None]
    #: True heading, DEGREES 0–360 like the stream's ``headingDeg``.
    hdg: list[float | None]
    #: Distance from the anchor, m; only for the anchor that is down now.
    anchor: list[float | None]


class ValuesHistory(BaseModel):
    step_s: int
    #: When the last step ended, ISO 8601 UTC.
    to: str
    series: HistorySeries


@router.get("/history", response_model=ValuesHistory)
def get_history(
    minutes: Annotated[int, Query(ge=1, le=MAX_MINUTES)] = MAX_MINUTES,
    runtime: Runtime = Depends(get_runtime),
) -> dict[str, Any]:
    return runtime.recorder.history(minutes)
