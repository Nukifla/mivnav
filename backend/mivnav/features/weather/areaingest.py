# SPDX-License-Identifier: GPL-2.0-only
"""Downloads and packs one area's ECMWF forecast (an ``area`` weather
dataset). See docs/weather/weather-areas.md.
"""

from __future__ import annotations

import os
from collections.abc import Collection
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path

import httpx
import numpy as np

from mivnav.ingest.runner import ST_BAKE, BaseJobStatus, IngestRunner
from mivnav.features.weather import areapack, currents
from mivnav.features.weather.areafetch import (
    AreaFetchError,
    DETAILS,
    Detail,
    OutGrid,
    Run,
    Traffic,
    fetch_rows,
    latest_run,
    out_grid,
    usable_extras,
)

AREA_FILE = "forecast.mvwx.gz"

BBox = tuple[float, float, float, float]


class WeatherAreaError(Exception):
    """An area download could not start, or failed."""


@dataclass
class AreaJobStatus(BaseJobStatus):
    run: str = ""
    downloaded: int = 0  # bytes on the wire, request overhead included


def _iso(t: datetime) -> str:
    return t.strftime("%Y-%m-%dT%H:%MZ")


def step_times(times: tuple[datetime, ...], count: int) -> tuple[datetime, ...] | None:
    """The valid times of a file holding ``count`` steps. The file does not
    say, and gusts and rain leave steps out: always the run's start (nothing
    came before it), and gusts at 25 km also hours 93-144. ``None`` if neither fits."""
    if count == len(times):
        return times
    after = times[1:]
    hours = [(t - times[0]).total_seconds() / 3600 for t in after]
    gap = tuple(t for t, h in zip(after, hours) if not 90 < h <= 144)
    return next((c for c in (after, gap) if len(c) == count), None)


def _align(
    values: np.ndarray, have: tuple[datetime, ...], want: tuple[datetime, ...]
) -> np.ndarray:
    """``values`` (time first) moved onto the ``want`` times; NaN where the
    source has no such time."""
    if len(have) != len(values):
        raise WeatherAreaError(f"{len(values)} time steps in the file, {len(have)} expected")
    at = {t: i for i, t in enumerate(have)}
    out = np.full((len(want), *values.shape[1:]), np.nan, np.float32)
    for i, t in enumerate(want):
        if t in at:
            out[i] = values[at[t]]
    return out


def _plain(a: np.ndarray) -> np.ndarray:
    return a[..., None]


def _bearing(a: np.ndarray) -> np.ndarray:
    r = np.radians(a)
    return np.stack([np.sin(r), np.cos(r)], -1)


def _hpa(a: np.ndarray) -> np.ndarray:
    # 9 km files are in Pa, 25 km ones in hPa.
    return _plain(a / 100 if np.nanmax(a) > 10_000 else a)


def _km(a: np.ndarray) -> np.ndarray:
    return _plain(np.minimum(a / 1000, 50.0))


_EXTRA_SOURCES = {
    "rain": ("precipitation", _plain, {"step": 0.1}),
    "visibility": ("visibility", _km, {"step": 0.2}),
    "temperature": ("temperature_2m", _plain, {"step": 0.2, "signed": True, "centre": True}),
    "pressure": ("pressure_msl", _hpa, {"step": 0.1, "signed": True, "centre": True}),
}


def _per_hour(
    values: np.ndarray, have: tuple[datetime, ...], every: tuple[datetime, ...]
) -> np.ndarray:
    """Rain is stored as the sum since the step before; steps get longer
    towards the end of a run."""
    before = dict(zip(every[1:], every))
    hours = [(t - before.get(t, t)).total_seconds() / 3600 or 1.0 for t in have]
    return values / np.array(hours, np.float32).reshape(-1, *[1] * (values.ndim - 1))


class WeatherAreaIngestRunner(IngestRunner[AreaJobStatus]):
    status_cls = AreaJobStatus
    busy_error = WeatherAreaError
    job_name = "weather area download"

    def __init__(self, dataset_dir: Path, http: httpx.Client | None = None) -> None:
        super().__init__()
        self._dir = dataset_dir
        self._http = http

    def ingest(self, bbox: BBox, detail: str, *, extras: Collection[str], base_url: str) -> None:
        self._start(
            DETAILS[detail].label,
            lambda: self._job(bbox, DETAILS[detail], extras, base_url.rstrip("/")),
        )

    def _job(self, bbox: BBox, detail: Detail, extras: Collection[str], base: str) -> None:
        if self._http is not None:
            return self._bake(self._http, bbox, detail, extras, base)
        limits = httpx.Limits(max_connections=32, max_keepalive_connections=32)
        with httpx.Client(timeout=httpx.Timeout(30.0, connect=15.0), limits=limits) as http:
            self._bake(http, bbox, detail, extras, base)

    def _bake(
        self, http: httpx.Client, bbox: BBox, detail: Detail, extras: Collection[str], base: str
    ) -> None:
        self._progress(0, 0, "looking for a new forecast")
        wind = latest_run(http, base, detail.wind)
        sea = latest_run(http, base, detail.waves) if "waves" in extras else None
        extras = usable_extras(extras, detail)
        g = out_grid(bbox, detail)
        # Everything that decides the file's content: same key, nothing to do.
        key = [detail.id, list(bbox), _iso(wind.reference), _iso(sea.reference) if sea else None,
               [e for e in extras if e != "currents"]]
        self._update(run=_iso(wind.reference), state=ST_BAKE)
        traffic = Traffic()
        self._currents(http, base, bbox, "currents" in extras, wind.times[-1], traffic)
        target = self._dir / AREA_FILE
        if (areapack.read_header(target) or {}).get("key") == key:
            self._log(f"already up to date (forecast from {_iso(wind.reference)})")
            return
        planes = self._planes(http, base, wind, sea, extras, g, traffic)
        meta = {
            "key": key,
            "model": detail.label,
            "run": _iso(wind.reference),
            "wave_run": _iso(sea.reference) if sea else None,
            "times": [int(t.timestamp()) for t in wind.times],
            "attribution": "ECMWF, via Open-Meteo (CC-BY 4.0)",
        }
        data = areapack.pack(meta, g, planes)
        self._write(target, data)
        self._log(
            f"downloaded {traffic.wire / 1e6:.2f} MB in {traffic.requests} requests, "
            f"packed to {len(data) / 1e6:.2f} MB"
        )

    def _write(self, target: Path, data: bytes) -> None:
        self._dir.mkdir(parents=True, exist_ok=True)
        tmp = target.with_name(f"{target.name}.{os.getpid()}.tmp")
        try:
            tmp.write_bytes(data)
            tmp.replace(target)
        finally:
            tmp.unlink(missing_ok=True)

    def _currents(
        self, http: httpx.Client, base: str, bbox: BBox, wanted: bool, until: datetime,
        traffic: Traffic,
    ) -> None:
        """The currents, in a file of their own. Going without them is no reason to
        go without the wind."""
        target = self._dir / currents.CURRENTS_FILE
        if not wanted:
            target.unlink(missing_ok=True)
            return
        self._progress(0, 0, "currents")
        try:
            run = latest_run(http, base, currents.MODEL)
            key = [list(bbox), _iso(run.reference), _iso(until)]
            if (areapack.read_header(target) or {}).get("key") == key:
                return
            data = currents.fetch(http, base, bbox, run, until, key, traffic, self.cancel_requested)
        except AreaFetchError as e:
            self._log(f"{e}; any from before are kept")
            return
        self._write(target, data)
        self._update(downloaded=traffic.wire)

    def _planes(
        self, http: httpx.Client, base: str, wind: Run, sea: Run | None,
        extras: tuple[str, ...], g: OutGrid, traffic: Traffic,
    ) -> list[tuple[str, np.ndarray, dict]]:
        # (output name, run, source variable, conversion, coding)
        todo = [
            ("wind_u", wind, "wind_u_component_10m", _plain, {"step": 0.25, "signed": True}),
            ("wind_v", wind, "wind_v_component_10m", _plain, {"step": 0.25, "signed": True}),
            ("gust", wind, "wind_gusts_10m", _plain, {"step": 0.25}),
        ]
        if sea is not None:
            todo += [
                ("wave_height", sea, "wave_height", _plain, {"step": 0.05}),
                ("wave_period", sea, "wave_period", _plain, {"step": 0.1}),
                ("wave_direction", sea, "wave_direction", _bearing, {"step": 1.5, "top": 360.0}),
            ]
        todo += [(e, wind, *_EXTRA_SOURCES[e]) for e in extras if e in _EXTRA_SOURCES]
        planes = []
        hints: dict[str, dict[tuple[int, int], int]] = {}
        for i, (name, run, variable, convert, coding) in enumerate(todo):
            self._progress(i, len(todo), name.replace("_", " "))
            rows = fetch_rows(
                http,
                run.url(base, variable),
                g,
                traffic=traffic,
                hints=hints.setdefault(run.model, {}),
                cancelled=self.cancel_requested,
            )
            self._update(downloaded=traffic.wire)
            values = rows.resample(g, convert)
            if convert is _bearing:
                values = np.degrees(np.arctan2(values[..., 0], values[..., 1])) % 360
            else:
                values = values[..., 0]
            times: tuple[datetime, ...] | None = run.times
            if run is wind:
                times = step_times(run.times, len(values))
                if times is None:
                    # Better none than shown at the wrong hour.
                    self._log(f"left out {name}: {len(values)} steps don't match the forecast")
                    continue
                if name == "rain":
                    values = _per_hour(values, times, wind.times)
            planes.append((name, *areapack.quantise(_align(values, times, wind.times), **coding)))
        self._progress(len(todo), len(todo))
        return planes
