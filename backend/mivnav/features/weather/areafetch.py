# SPDX-License-Identifier: GPL-2.0-only
"""Reads one small area of an ECMWF run out of Open-Meteo's public
``data_run/`` files with as few bytes and round trips as possible.
See docs/weather/weather-areas.md.
"""

from __future__ import annotations

import math
import threading
from collections.abc import Callable, Collection
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from datetime import datetime, timezone

import httpx
import numpy as np
from omfiles import OmFileReader

#: One request's fixed cost on the wire (request + response headers, measured).
REQUEST_OVERHEAD = 740
_INDEX_BLOCK = 4096
_WORKERS = 24
_TRIES = 3


class AreaFetchError(RuntimeError):
    pass


class Cancelled(RuntimeError):
    pass


@dataclass(frozen=True)
class Detail:
    """One ECMWF resolution: its wind and wave models, and the output spacing."""

    id: str
    label: str
    wind: str
    waves: str
    #: Output grid step in degrees of latitude.
    step: float
    #: Points per file chunk along a row, and time steps, in the long (15-day)
    #: runs of 00 and 12 UTC. 06 and 18 UTC stop at 6 days and are smaller.
    chunk: int
    steps: int


#: What can be added to the wind and gusts an area always has, as (planes in
#: the file, download size as a share of one wind component's, measured
#: 2026-12-28). ``visibility`` exists at 9 km only.
EXTRAS: dict[str, tuple[int, float]] = {
    "waves": (3, 1.6),
    "rain": (1, 0.65),
    "visibility": (1, 1.6),
    "temperature": (1, 0.95),
    "pressure": (1, 0.65),
    # In a file of its own (:mod:`.currents`).
    "currents": (0, 0.0),
}


def usable_extras(extras: Collection[str], detail: Detail) -> tuple[str, ...]:
    """The wanted extras this resolution has, in :data:`EXTRAS` order."""
    return tuple(e for e in EXTRAS if e in extras and (e != "visibility" or detail.id == "9km"))


DETAILS: dict[str, Detail] = {
    "9km": Detail("9km", "ECMWF 9 km", "ecmwf_ifs", "ecmwf_wam", 0.07, 7, 145),
    "25km": Detail("25km", "ECMWF 25 km", "ecmwf_ifs025", "ecmwf_wam025", 0.25, 12, 85),
}


# -- grids: every ECMWF grid here is rows of constant latitude ----------------


@dataclass(frozen=True)
class RowGrid:
    """Rows of equally spaced points. ``flat`` files store all rows end to end
    in one dimension (the reduced-Gaussian 9 km grid)."""

    flat: bool
    rows: int
    lat0: float
    dlat: float
    lon0: float
    #: Points in a row, where they all have as many.
    across: int = 1440

    def row_of(self, lat):
        return (lat - self.lat0) / self.dlat

    def nx(self, y: int) -> int:
        if not self.flat:
            return self.across
        return 20 + 4 * min(y, self.rows - 1 - y)

    def offset(self, y: int) -> int:
        """Index of row ``y``'s first point in a flat file."""
        half = self.rows // 2
        if y <= half:
            return 2 * y * y + 18 * y
        r = self.rows - y
        return 4 * half * (half + 9) - (2 * r * r + 18 * r)


_O1280_DLAT = 180 / (2 * 1280 + 0.5)
#: Same latitudes as grid.py's GaussianGrid; row 0 is the northernmost.
O1280 = RowGrid(True, 2560, _O1280_DLAT * 1279.5, -_O1280_DLAT, 0.0)
REGULAR_025 = RowGrid(False, 721, -90.0, 0.25, -180.0)
#: Currents.
REGULAR_12TH = RowGrid(False, 2041, -80.0, 1 / 12, -180.0, 4320)


def grid_for_shape(shape: tuple[int, ...]) -> RowGrid:
    if shape[:2] == (1, 6599680):
        return O1280
    if shape[:2] == (721, 1440):
        return REGULAR_025
    if shape[:2] == (2041, 4320):
        return REGULAR_12TH
    raise AreaFetchError(f"unexpected forecast grid {shape[:2]}")


@dataclass(frozen=True)
class OutGrid:
    """The regular lat/lon grid a packed area uses. Row 0 is the SOUTH edge."""

    west: float
    south: float
    dlon: float
    dlat: float
    nx: int
    ny: int

    @property
    def lats(self) -> np.ndarray:
        return self.south + np.arange(self.ny) * self.dlat

    @property
    def lons(self) -> np.ndarray:
        return self.west + np.arange(self.nx) * self.dlon


def out_grid(bbox: tuple[float, float, float, float], detail: Detail) -> OutGrid:
    """The output grid covering ``(west, south, east, north)``; ``west > east``
    means the box crosses the date line."""
    west, south, east, north = bbox
    if east < west:
        east += 360
    if detail.id == "25km":
        dlat = dlon = 0.25  # the model's own points: nothing is resampled
        west, south = math.floor(west / dlon) * dlon, math.floor(south / dlat) * dlat
    else:
        dlat = detail.step
        widest = min(abs(south), abs(north)) if south * north > 0 else 0.0
        dlon = round(dlat / max(math.cos(math.radians(widest)), 0.1), 4)
    nx = math.ceil((east - west) / dlon - 1e-9) + 1
    ny = math.ceil((north - south) / dlat - 1e-9) + 1
    ny = min(ny, int((90 - south) / dlat) + 1)
    return OutGrid(west, south, dlon, dlat, max(nx, 2), max(ny, 2))


def _row_span(g: OutGrid, grid: RowGrid) -> range:
    a, b = grid.row_of(g.south), grid.row_of(g.lats[-1])
    lo, hi = math.floor(min(a, b) + 1e-6), math.ceil(max(a, b) - 1e-6)
    return range(max(lo, 0), min(hi, grid.rows - 1) + 1)


def _col_span(g: OutGrid, grid: RowGrid, y: int) -> tuple[int, int]:
    """Unwrapped first/last column (inclusive) row ``y`` needs."""
    n = grid.nx(y)
    lo = math.floor((g.west - grid.lon0) * n / 360 + 1e-6)
    hi = math.ceil((g.lons[-1] - grid.lon0) * n / 360 - 1e-6)
    return lo, min(max(hi, lo + 1), lo + n - 1)


def _segments(lo: int, hi: int, n: int) -> list[tuple[int, int]]:
    """``lo..hi`` inclusive, wrapped into ``[0, n)`` half-open pieces."""
    out, x = [], lo
    while x <= hi:
        start = x % n
        take = min(hi - x + 1, n - start)
        out.append((start, start + take))
        x += take
    return out


def estimate_bytes(
    bbox: tuple[float, float, float, float], detail: Detail, *, extras: Collection[str] = ()
) -> int:
    """Roughly what one download costs on the wire, without any network."""
    g = out_grid(bbox, detail)
    grid = O1280 if detail.id == "9km" else REGULAR_025
    rows = _row_span(g, grid)
    mid = rows[len(rows) // 2]
    lo, hi = _col_span(g, grid, mid)
    chunks = (hi - lo) / detail.chunk + 1.5
    wind = len(rows) * (chunks * 750 * 1.08 + REQUEST_OVERHEAD)
    more = sum(EXTRAS[e][1] for e in usable_extras(extras, detail))
    return int(wind * (3 + more)) + 40_000


# -- the byte source ----------------------------------------------------------


class RunFile:
    """The fsspec-shaped reader ``omfiles`` pulls one remote file through.

    ``omfiles`` asks for one ~700-byte chunk per call and waits for each. A
    row's chunks lie side by side, so the first one fetches the whole row's
    worth; the index entries of neighbouring rows share one block too. How
    long a row is only shows once it is read, so it is guessed: from the same
    row of the variable before (``hints``), else from the rows read so far.
    """

    def __init__(
        self, http: httpx.Client, url: str, hints: dict[tuple[int, int], int] | None = None
    ) -> None:
        self._http, self.url = http, url
        self._hints = {} if hints is None else hints
        self._row = threading.local()
        self._lock = threading.Lock()
        self._small: dict[tuple[int, int], bytes] = {}
        self._block_locks: dict[int, threading.Lock] = {}
        self._mean = 500.0  # bytes per chunk
        self._size: int | None = None
        self.requests = 0
        self.payload = 0

    def begin_row(self, key: tuple[int, int], chunks: int) -> None:
        r = self._row
        r.active, r.key, r.chunks, r.index, r.buf = True, key, chunks, None, (0, b"")
        r.first = r.last = None

    def end_row(self) -> None:
        r = self._row
        r.active = False
        if r.first is not None:
            self._hints[r.key] = r.last - r.first
            with self._lock:
                self._mean += 0.2 * ((r.last - r.first) / r.chunks - self._mean)

    def size(self, path: str) -> int:  # noqa: ARG002 — one file per instance
        with self._lock:
            if self._size is None:
                r = self._send("HEAD", {})
                self._size = int(r.headers["content-length"])
            return self._size

    def _send(self, method: str, headers: dict[str, str]) -> httpx.Response:
        error: object = None
        for _ in range(_TRIES):
            try:
                r = self._http.request(method, self.url, headers=headers)
            except httpx.HTTPError as e:
                error = e
                continue
            if r.status_code in (200, 206):
                self.requests += 1
                return r
            error = f"HTTP {r.status_code}"
            if r.status_code < 500:
                break
        raise AreaFetchError(f"{self.url}: {error}")

    def _get(self, start: int, end: int) -> bytes:
        r = self._send("GET", {"Range": f"bytes={start}-{end - 1}"})
        if r.status_code != 206:
            raise AreaFetchError(f"{self.url}: the server ignored the byte range")
        with self._lock:
            self.payload += len(r.content)
        return r.content

    def _index(self, start: int, end: int) -> bytes:
        size = self.size("")
        out = b""
        for block in range(start // _INDEX_BLOCK, (end - 1) // _INDEX_BLOCK + 1):
            at = block * _INDEX_BLOCK
            with self._lock:
                gate = self._block_locks.setdefault(block, threading.Lock())
            with gate:
                key = (at, min(at + _INDEX_BLOCK, size))
                if key not in self._small:
                    self._small[key] = self._get(*key)
                out += self._small[key]
        skip = start % _INDEX_BLOCK
        return out[skip : skip + end - start]

    def cat_file(self, path: str, start: int | None = None, end: int | None = None) -> bytes:  # noqa: ARG002
        size = self.size("")
        start, end = start or 0, size if end is None else end
        row = self._row
        if not getattr(row, "active", False):  # file metadata
            return self._index(start, end)
        # A row reads its index first; the index lies after all the data.
        if row.index is None or start >= row.index:
            if row.index is None:
                row.index = start
            return self._index(start, end)
        if row.first is None:
            row.first = start
        row.last = end
        at, buf = row.buf
        if not (at <= start and end <= at + len(buf)):
            guess = self._hints.get(row.key, self._mean * row.chunks) * 1.08
            want = max(int(row.first + guess), end, start + 512)
            at, buf = start, self._get(start, min(want, row.index, size))
            row.buf = (at, buf)
        return buf[start - at : end - at]


# -- fetching -----------------------------------------------------------------


@dataclass(frozen=True)
class Run:
    model: str
    reference: datetime
    times: tuple[datetime, ...]

    def url(self, base: str, variable: str) -> str:
        return f"{base}/data_run/{self.model}/{self.reference:%Y/%m/%d/%H%MZ}/{variable}.om"


def _parse(t: str) -> datetime:
    return datetime.fromisoformat(t.replace("Z", "+00:00")).astimezone(timezone.utc)


def latest_run(http: httpx.Client, base: str, model: str) -> Run:
    try:
        r = http.get(f"{base}/data_run/{model}/latest.json")
        r.raise_for_status()
        d = r.json()
        return Run(model, _parse(d["reference_time"]), tuple(_parse(t) for t in d["valid_times"]))
    except (httpx.HTTPError, KeyError, ValueError) as e:
        raise AreaFetchError(f"no forecast list for {model}: {e}") from e


@dataclass
class Traffic:
    requests: int = 0
    payload: int = 0

    @property
    def wire(self) -> int:
        return self.payload + self.requests * REQUEST_OVERHEAD


@dataclass
class AreaRows:
    """One variable's native rows covering an area, ready to resample."""

    grid: RowGrid
    first: int
    cols: list[int]  # unwrapped first column per row
    rows: list[np.ndarray]  # (points, time) per row

    def resample(self, g: OutGrid, convert: Callable[[np.ndarray], np.ndarray]) -> np.ndarray:
        """Bilinear onto ``g`` as ``(time, ny, nx, k)``. ``convert`` maps raw
        values to the ``k`` components to blend (a bearing becomes a vector).
        Missing corners (land, for waves) drop out of the average."""
        rows = [convert(r) for r in self.rows]
        nt, k = rows[0].shape[1:]
        out = np.empty((nt, g.ny, g.nx, k), np.float32)
        lons, last = g.lons, self.first + len(rows) - 1
        for j, lat in enumerate(g.lats):
            y = float(np.clip(self.grid.row_of(lat), self.first, last))
            y0 = min(int(y + 1e-6), last)
            fy = max(y - y0, 0.0)
            total = np.zeros((g.nx, nt, k), np.float32)
            weight = np.zeros((g.nx, nt, 1), np.float32)
            for row, wy in ((y0, 1 - fy), (min(y0 + 1, last), fy)):
                if wy <= 1e-6:
                    continue
                values = rows[row - self.first]
                x = (lons - self.grid.lon0) * self.grid.nx(row) / 360 - self.cols[row - self.first]
                x = np.clip(x, 0, len(values) - 1)
                x0 = np.minimum((x + 1e-6).astype(int), len(values) - 1)
                fx = np.maximum(x - x0, 0.0)
                for col, wx in ((x0, 1 - fx), (np.minimum(x0 + 1, len(values) - 1), fx)):
                    v = values[col]
                    w = (wx * wy)[:, None, None] * np.isfinite(v).all(-1, keepdims=True)
                    total += np.nan_to_num(v) * w
                    weight += w
            with np.errstate(invalid="ignore", divide="ignore"):
                out[:, j] = np.where(weight > 0.5, total / weight, np.nan).transpose(1, 0, 2)
        return out


def fetch_rows(
    http: httpx.Client,
    url: str,
    g: OutGrid,
    *,
    traffic: Traffic,
    hints: dict[tuple[int, int], int] | None = None,
    cancelled: Callable[[], bool] = lambda: False,
) -> AreaRows:
    """Download one variable's rows covering ``g``, all time steps. Pass the
    same ``hints`` for variables of one model (see :class:`RunFile`)."""
    source = RunFile(http, url, hints)
    head = OmFileReader.from_fsspec(source, "f")
    shape, chunk = head.shape, head.chunks[1]
    grid = grid_for_shape(shape)
    ys = _row_span(g, grid)
    readers = threading.local()

    def read(y: int) -> tuple[int, np.ndarray]:
        if cancelled():
            raise Cancelled("cancelled")
        reader = getattr(readers, "r", None)
        if reader is None:
            reader = readers.r = OmFileReader.from_fsspec(source, "f")
        lo, hi = _col_span(g, grid, y)
        base = grid.offset(y) if grid.flat else 0
        parts = []
        for a, b in _segments(lo, hi, grid.nx(y)):
            a, b = a + base, b + base
            source.begin_row((y, a), (b - 1) // chunk - a // chunk + 1)
            row = 0 if grid.flat else y
            piece = np.asarray(reader[row : row + 1, a:b, 0 : shape[2]], np.float32)
            source.end_row()
            parts.append(piece.reshape(b - a, shape[2]))
        return lo, np.concatenate(parts)

    try:
        with ThreadPoolExecutor(_WORKERS) as pool:
            got = list(pool.map(read, ys))
    finally:
        traffic.requests += source.requests
        traffic.payload += source.payload
    return AreaRows(grid, ys[0], [lo for lo, _ in got], [r for _, r in got])
