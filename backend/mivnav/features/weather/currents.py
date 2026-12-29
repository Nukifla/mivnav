# SPDX-License-Identifier: GPL-2.0-only
"""Forecast of the surface current for one area, tides included: Copernicus Marine's
worldwide model (1/12 degree, by the hour), from the same files as the wind. Only the
router reads it. See docs/weather/weather-areas.md.
"""

from __future__ import annotations

import math
from collections.abc import Callable
from datetime import datetime

import httpx
import numpy as np

from mivnav.features.weather import areapack
from mivnav.features.weather.areafetch import AreaFetchError, OutGrid, Run, Traffic, fetch_rows

CURRENTS_FILE = "currents.mvwx.gz"
MODEL = "meteofrance_currents"
ATTRIBUTION = "Copernicus Marine Service, via Open-Meteo (CC-BY 4.0)"
_STEP = 1 / 12
#: Bytes on the wire: a point of water, and a request for a row of them, of either
#: component (measured 2026-12-29).
_POINT, _ROW = 120, 600

Box = tuple[float, float, float, float]


def grid_of(bbox: Box) -> OutGrid:
    """The model's own points round a box."""
    west, south, east, north = bbox
    if east < west:
        east += 360
    west, south = math.floor(west / _STEP) * _STEP, max(math.floor(south / _STEP) * _STEP, -80.0)
    nx, ny = (math.ceil((b - a) / _STEP - 1e-6) + 1 for a, b in ((west, east), (south, north)))
    return OutGrid(west, south, _STEP, _STEP, max(nx, 2), max(ny, 2))


def estimate_bytes(bbox: Box) -> int:
    g = grid_of(bbox)
    return 2 * g.ny * (g.nx * _POINT + _ROW)


def _into_the_shore(a: np.ndarray) -> np.ndarray:
    """``(time, row, column)`` with the points on land next to water given its
    current, so it does not die away towards a coast; 0 inland."""
    for _ in range(2):
        padded = np.pad(a, ((0, 0), (1, 1), (1, 1)), constant_values=np.nan)
        total, known = np.zeros(a.shape, np.float32), np.zeros(a.shape, np.float32)
        for dy in (0, 1, 2):
            for dx in (0, 1, 2):
                near = padded[:, dy : dy + a.shape[1], dx : dx + a.shape[2]]
                known += np.isfinite(near)
                total += np.nan_to_num(near)
        beside = np.where(known > 0, total / np.maximum(known, 1), np.nan)
        a = np.where(np.isfinite(a), a, beside)
    return np.nan_to_num(a)


def fetch(
    http: httpx.Client, base: str, bbox: Box, run: Run, until: datetime, key: list,
    traffic: Traffic, cancelled: Callable[[], bool] = lambda: False,
) -> bytes:
    """The packed currents (:mod:`.areapack`) round a box, from the run's start on."""
    if bbox[3] <= -80:
        raise AreaFetchError("currents: not known so far south")
    g = grid_of(bbox)
    some = [i for i, t in enumerate(run.times) if run.reference <= t <= until]
    if len(some) < 2:
        raise AreaFetchError("currents: the forecast is too old")
    planes, hints = [], {}
    for name in ("u", "v"):
        rows = fetch_rows(
            http, run.url(base, f"ocean_{name}_current"), g,
            traffic=traffic, hints=hints, cancelled=cancelled,
        )
        values = rows.resample(g, lambda a: a[..., None])[..., 0]
        if len(values) != len(run.times):
            raise AreaFetchError(f"currents: {len(values)} steps, {len(run.times)} expected")
        kept = _into_the_shore(values[some[0] : some[-1] + 1])
        planes.append((name, *areapack.quantise(kept, step=0.02, signed=True)))
    meta = {
        "key": key, "model": "Copernicus Marine", "run": f"{run.reference:%Y-%m-%dT%H:%MZ}",
        "times": [int(run.times[i].timestamp()) for i in some], "attribution": ATTRIBUTION,
    }
    return areapack.pack(meta, g, planes)
