# SPDX-License-Identifier: GPL-2.0-only
"""The downloaded forecasts as the router takes them."""

from __future__ import annotations

import logging
import threading
import zlib
from dataclasses import dataclass, replace
from datetime import datetime
from pathlib import Path
from typing import Any

from mivnav.config.base import dataset_dir
from mivnav.features.weather import areapack
from mivnav.features.weather.areaingest import AREA_FILE
from mivnav.features.weather.config import area_datasets
from mivnav.features.weather.currents import CURRENTS_FILE

log = logging.getLogger(__name__)


@dataclass(frozen=True)
class Current:
    """How the surface moves, m/s; on a grid of its own, laid out as :class:`Wind`."""

    west: float
    south: float
    dlon: float
    dlat: float
    nx: int
    ny: int
    times: tuple[float, ...]
    u: bytes
    v: bytes


@dataclass(frozen=True)
class Wind:
    """A wind forecast on a grid of degrees, its first point in the south-west."""

    west: float
    south: float
    dlon: float
    dlat: float
    nx: int
    ny: int
    #: Unix seconds, rising.
    times: tuple[float, ...]
    #: Towards east and north, m/s: little-endian float32 by time, row (south
    #: first) and column; NaN where there is none.
    u: bytes
    v: bytes
    #: Changes whenever the content does.
    key: str
    #: When the forecast was made, Unix seconds.
    made: float | None = None
    #: Laid out as ``u``: gusts m/s, waves' height m, period s and the degrees they come
    #: from.
    gust: bytes | None = None
    wave: bytes | None = None
    wave_s: bytes | None = None
    wave_from: bytes | None = None
    #: Air °C, only to be shown.
    temp: bytes | None = None
    current: Current | None = None

    def covers(self, lon: float, lat: float) -> bool:
        across = (lon - self.west) % 360.0
        up = lat - self.south
        return across <= (self.nx - 1) * self.dlon and 0 <= up <= (self.ny - 1) * self.dlat


_lock = threading.Lock()
#: Per file, as of when it was read.
_kept: dict[Path, tuple[tuple[int, ...], Wind | None]] = {}


def _made(run: Any) -> float | None:
    try:
        return datetime.fromisoformat(str(run).replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


def _read(path: Path, key: str) -> Wind | None:
    header, planes = areapack.unpack(path.read_bytes())
    if "wind_u" not in planes or "wind_v" not in planes:
        return None
    grid = header["grid"]

    def shown(name: str) -> bytes | None:
        return planes[name].astype("<f4").tobytes() if name in planes else None

    u, v = (planes[name].astype("<f4").tobytes() for name in ("wind_u", "wind_v"))
    return Wind(
        **{k: grid[k] for k in ("west", "south", "dlon", "dlat", "nx", "ny")},
        times=tuple(float(t) for t in header["times"]),
        u=u,
        v=v,
        key=key,
        made=_made(header.get("run")),
        gust=shown("gust"),
        wave=shown("wave_height"),
        wave_s=shown("wave_period"),
        wave_from=shown("wave_direction"),
        temp=shown("temperature"),
    )


def _current(path: Path) -> Current | None:
    try:
        header, planes = areapack.unpack(path.read_bytes())
        grid = header["grid"]
        return Current(
            **{k: grid[k] for k in ("west", "south", "dlon", "dlat", "nx", "ny")},
            times=tuple(float(t) for t in header["times"]),
            u=planes["u"].astype("<f4").tobytes(),
            v=planes["v"].astype("<f4").tobytes(),
        )
    except FileNotFoundError:
        return None
    except (OSError, EOFError, ValueError, KeyError, zlib.error) as e:
        log.warning("currents %s cannot be read: %s", path, e)
        return None


def _state(path: Path) -> tuple[int, int]:
    stat = path.stat()
    return stat.st_mtime_ns, stat.st_size


def winds(config: Any) -> list[Wind]:
    """The forecasts there are now. Asked for every route: files are read again
    only when they change, and one that cannot be read is left out."""
    out, seen = [], {}
    with _lock:
        for ds in area_datasets(config):
            path = dataset_dir(config.data_root, "weather", ds.id) / AREA_FILE
            flows = path.with_name(CURRENTS_FILE)
            try:
                now = (*_state(path), *(_state(flows) if flows.exists() else ()))
                had = _kept.get(path)
                if had is None or had[0] != now:
                    wind = _read(path, f"{ds.id} {now}")
                    had = now, wind and replace(wind, current=_current(flows))
            except FileNotFoundError:
                continue  # not downloaded yet
            except (OSError, EOFError, ValueError, KeyError, zlib.error) as e:
                log.warning("forecast area %s cannot be read: %s", ds.id, e)
                continue
            seen[path] = had
            if had[1] is not None:
                out.append(had[1])
        _kept.clear()
        _kept.update(seen)
    return out
