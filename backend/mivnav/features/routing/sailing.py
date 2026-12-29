# SPDX-License-Identifier: GPL-2.0-only
"""Routes by the wind forecast: which forecast, the boat's speed in it, and when
the boat is where. The search itself is ``chartcore/src/routing/mesh``.

The forecasts are the downloaded weather areas (``mivnav.features.weather``).
"""

from __future__ import annotations

import base64
import threading
from dataclasses import dataclass
from typing import Any

import chartcore
import numpy as np

from mivnav.features.weather import winds as forecasts

from .config import RoutingConfig
from .geo import Point
from .polar import STANDARD

#: How many hours more an hour in rough water (0.1 g; `chartcore::routing::mesh::sea`)
#: counts. Up to twice that in worse.
COMFORT = {"fast": 0.0, "balanced": 0.5, "comfortable": 1.5}

#: In a packed field: not known here.
NOTHING = -32768


class NoForecast(Exception):
    """Nothing to route by; the text says why."""


@dataclass(frozen=True)
class Most:
    """The most of everything on a leg, or on a way."""

    wind_kn: float
    #: 0: not known.
    gust_kn: float
    #: More than the boat is to have, of either.
    too_windy: bool
    wave_m: float
    too_high: bool
    #: Seconds in rough water.
    rough_s: float

    def also(self, other: Most | None) -> Most:
        if other is None:
            return self
        return Most(
            max(self.wind_kn, other.wind_kn), max(self.gust_kn, other.gust_kn),
            self.too_windy or other.too_windy, max(self.wave_m, other.wave_m),
            self.too_high or other.too_high, self.rough_s + other.rough_s,
        )


@dataclass(frozen=True)
class SailedLeg:
    seconds: float
    engine: bool
    #: Half way along it: knots, and degrees off the bow, starboard above zero.
    #: ``None``: no forecast there and then.
    wind: tuple[float, float] | None
    #: ``None``: no forecast.
    most: Most | None


@dataclass(frozen=True)
class Sailing:
    """The wind from one departure on."""

    weather: Any
    #: Unix seconds.
    depart: float
    #: When the forecast was made.
    made: float | None
    #: From when till when it goes.
    since: float
    until: float
    #: Whether these are in the forecast.
    waves: bool = False
    currents: bool = False

    def after(self, seconds: float) -> Any:
        """The ``chartcore.MeshWeather`` of a boat leaving so much later."""
        return self.weather.leaving(self.depart + seconds)

    def legs(self, line: list[tuple[float, float]], engine: list[bool]) -> list[SailedLeg]:
        """``line``: ``(lon, lat)``."""
        out, before = [], 0.0
        for (until, wind, most), on in zip(self.weather.along(line, engine), engine):
            out.append(SailedLeg(until - before, on, wind, most and Most(*most)))
            before = until
        return out

    def takes(self, line: list[tuple[float, float]], engine: list[bool]) -> float:
        return sum(leg.seconds for leg in self.legs(line, engine))


_lock = threading.Lock()
#: Of the last route, with what it was made from.
_last: tuple[Any, Any] | None = None


def _best_for(config: Any, points: tuple[Point, ...]) -> forecasts.Wind:
    """The forecast that covers most of these, the finest and newest of those."""
    winds = forecasts.winds(config)
    if not winds:
        raise NoForecast("there is no wind forecast on this server")

    def fits(w: forecasts.Wind) -> tuple:
        ends = [w.covers(p.lon, p.lat) for p in points]
        return sum(ends), -w.dlon * w.dlat, w.made or 0.0

    wind = max(winds, key=fits)
    if not fits(wind)[0]:
        raise NoForecast("no wind forecast covers this trip")
    return wind


def _sea(wind: forecasts.Wind) -> list[bytes] | None:
    """Gusts and waves as the router takes them; empty where there are none."""
    waves = (wind.wave, wind.wave_s, wind.wave_from)
    if None in waves:
        waves = (b"", b"", b"")
    return [wind.gust or b"", *waves] if wind.gust or waves[0] else None


def sailing(
    config: Any, cfg: RoutingConfig, a: Point, b: Point, depart: float, plan_kn: float
) -> Sailing:
    """The wind for a trip, or :class:`NoForecast`. ``plan_kn``: the speed where
    the forecast ends."""
    wind = _best_for(config, (a, b))
    if not wind.times[0] <= depart < wind.times[-1]:
        raise NoForecast("the wind forecast does not reach this departure")
    current = wind.current
    global _last
    of = (wind.key, plan_kn, *(v for k, v in cfg.model_dump().items() if k.startswith("sail_")))
    polar = cfg.sail_polar or STANDARD
    speeds = [[v * cfg.sail_speed_pct / 100.0 for v in row] for row in polar.speeds_kn]
    with _lock:
        if _last is None or _last[0] != of:
            _last = of, chartcore.MeshWeather(
                west=wind.west,
                south=wind.south,
                dlon=wind.dlon,
                dlat=wind.dlat,
                nx=wind.nx,
                ny=wind.ny,
                times=list(wind.times),
                u=wind.u,
                v=wind.v,
                polar=(polar.winds_kn, polar.angles, speeds),
                depart=depart,
                plan_kn=plan_kn,
                motor_kn=cfg.sail_engine_kn,
                motor_below_kn=cfg.sail_engine_below_kn,
                tack_s=cfg.sail_tack_s,
                start_s=cfg.sail_engine_start_min * 60.0,
                engine_hour=cfg.sail_engine_hour,
                most_kn=cfg.sail_most_wind_kn or float("inf"),
                most_beating_kn=cfg.sail_most_wind_beating_kn or float("inf"),
                sea=_sea(wind),
                current=current and (
                    (current.west, current.south), (current.dlon, current.dlat),
                    (current.nx, current.ny), list(current.times), current.u, current.v,
                ),
                comfort=COMFORT[cfg.sail_comfort],
                most_gust_kn=cfg.sail_most_gust_kn or float("inf"),
                most_wave_m=cfg.sail_most_wave_m or float("inf"),
            )
        weather = _last[1]
    return Sailing(
        weather.leaving(depart), depart, wind.made, wind.times[0], wind.times[-1],
        waves=wind.wave is not None, currents=current is not None,
    )


#: No more than so many points a side go out: a coarser grid beyond that.
_MOST_POINTS = 80


def forecast(config: Any, west: float, south: float, east: float, north: float) -> dict:
    """The forecast for a box, to be shown: ``routes.ForecastGrid``'s fields. Or
    :class:`NoForecast`."""
    middle = Point((south + north) / 2.0, (west + east) / 2.0)
    corners = [Point(lat, lon) for lat in (south, north) for lon in (west, east)]
    wind = _best_for(config, (middle, *corners))
    left = (west - wind.west) % 360.0
    if left > (wind.nx - 1) * wind.dlon:  # it begins west of the forecast
        left -= 360.0
    # One point more all round, for what lies between two.
    x0 = max(int(left // wind.dlon) - 1, 0)
    x1 = min(int((left + east - west) // wind.dlon) + 3, wind.nx)
    y0 = max(int((south - wind.south) // wind.dlat) - 1, 0)
    y1 = min(int((north - wind.south) // wind.dlat) + 3, wind.ny)
    if x1 - x0 < 2 or y1 - y0 < 2:
        raise NoForecast("no wind forecast covers this area")
    sx = -(-(x1 - x0) // _MOST_POINTS)
    sy = -(-(y1 - y0) // _MOST_POINTS)

    def packed(field: bytes | None) -> str | None:
        if field is None:
            return None
        cube = np.frombuffer(field, "<f4").reshape(len(wind.times), wind.ny, wind.nx)
        cube = cube[:, y0:y1:sy, x0:x1:sx] * 10.0
        whole = np.where(np.isnan(cube), NOTHING, np.round(np.nan_to_num(cube)))
        return base64.b64encode(whole.astype("<i2").tobytes()).decode()

    return {
        "made_s": wind.made,
        "west": wind.west + x0 * wind.dlon,
        "south": wind.south + y0 * wind.dlat,
        "dlon": wind.dlon * sx,
        "dlat": wind.dlat * sy,
        "nx": len(range(x0, x1, sx)),
        "ny": len(range(y0, y1, sy)),
        "times": list(wind.times),
        "u": packed(wind.u),
        "v": packed(wind.v),
        "gust": packed(wind.gust),
        "wave": packed(wind.wave),
        "temp": packed(wind.temp),
    }
