# SPDX-License-Identifier: GPL-2.0-only
"""The packed forecast file one area is served as: every variable and hour in
one gzipped blob the screen loads once. Layout in docs/weather/weather-areas.md.
"""

from __future__ import annotations

import gzip
import json
import struct
from pathlib import Path

import numpy as np

from mivnav.features.weather.areafetch import OutGrid

MAGIC = b"MVWX"
VERSION = 1
NODATA = 255
_PREFIX = struct.Struct("<4sHHI")  # magic, version, reserved, header length


def quantise(
    a: np.ndarray, *, step: float, signed: bool = False, top: float | None = None,
    centre: bool = False,
) -> tuple[np.ndarray, dict]:
    """``a`` as bytes: ``value = byte * scale + offset``, 255 = no data. The
    scale grows past ``step`` only when a value would not fit, so a storm
    loses precision rather than being clipped. ``top`` marks a value that
    wraps (a bearing: 360 is stored as 0). ``centre`` measures from the
    middle of the values there are, for those far from zero (air pressure)."""
    base = 0.0
    if centre and np.isfinite(a).any():
        base = float(round((np.nanmin(a) + np.nanmax(a)) / 2))
        a = a - base
    finite = a[np.isfinite(a)]
    if top is not None:
        count = round(top / step)
        q = np.round(np.nan_to_num(a) / step) % count
        scale, offset = step, 0.0
    else:
        peak = float(np.abs(finite).max()) if finite.size else 0.0
        half = 127 if signed else 254
        scale = max(step, peak / half)
        offset = -127 * scale if signed else 0.0
        q = np.clip(np.round((np.nan_to_num(a) - offset) / scale), 0, 254)
    out = np.where(np.isfinite(a), q, NODATA).astype(np.uint8)
    return out, {"scale": scale, "offset": offset + base}


def pack(meta: dict, g: OutGrid, planes: list[tuple[str, np.ndarray, dict]]) -> bytes:
    """Gzipped file bytes. Each plane is ``(time, ny, nx)`` uint8, stored as
    the difference from the hour before (mod 256), which halves its size."""
    layout, blobs, at = [], [], 0
    for name, values, coding in planes:
        delta = values.copy()
        delta[1:] = values[1:] - values[:-1]
        layout.append({"name": name, "at": at, **coding})
        blobs.append(delta.tobytes())
        at += delta.size
    header = {
        **meta,
        "grid": {
            "west": round(g.west, 6), "south": round(g.south, 6),
            "dlon": g.dlon, "dlat": g.dlat, "nx": g.nx, "ny": g.ny,
        },
        "nodata": NODATA,
        "variables": layout,
    }
    text = json.dumps(header, separators=(",", ":")).encode()
    body = _PREFIX.pack(MAGIC, VERSION, 0, len(text)) + text + b"".join(blobs)
    return gzip.compress(body, 6, mtime=0)


def unpack(data: bytes) -> tuple[dict, dict[str, np.ndarray]]:
    """``(header, {name: float values})`` — what the screen does, in Python."""
    raw = gzip.decompress(data)
    magic, version, _, size = _PREFIX.unpack_from(raw)
    if magic != MAGIC or version != VERSION:
        raise ValueError("not a packed forecast")
    header = json.loads(raw[_PREFIX.size : _PREFIX.size + size])
    grid, nt = header["grid"], len(header["times"])
    shape = (nt, grid["ny"], grid["nx"])
    out = {}
    for v in header["variables"]:
        start = _PREFIX.size + size + v["at"]
        d = np.frombuffer(raw, np.uint8, int(np.prod(shape)), start).reshape(shape)
        q = np.cumsum(d, axis=0, dtype=np.uint8)
        out[v["name"]] = np.where(q == NODATA, np.nan, q * v["scale"] + v["offset"])
    return header, out


def read_header(path: Path) -> dict | None:
    """Just the header, without unpacking the forecast. ``None`` if there is
    no readable file."""
    try:
        with gzip.open(path) as f:
            magic, version, _, size = _PREFIX.unpack(f.read(_PREFIX.size))
            if magic != MAGIC or version != VERSION:
                return None
            return json.loads(f.read(size))
    except (OSError, EOFError, ValueError, struct.error):
        return None
