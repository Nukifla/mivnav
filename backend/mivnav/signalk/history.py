# SPDX-License-Identifier: GPL-2.0-only
"""The last hour of a few own-ship values, for the dashboard's trend lines.

RAM only: a fixed ring of 10 s steps, lost on a restart by design (no writes
to the Pi's card per sample). A step holds what was REPORTED during it and
nothing else, so a dead sensor is ``None`` from the first silent step — the
same 10 s that :data:`mivnav.signalk.model.STALE_AFTER` calls stale — and a
last value is never carried forward.

Steps run on the monotonic clock: a Pi without a clock chip jumps by months
when it first gets the time, and that must not tear the hour apart.
"""

from __future__ import annotations

import math
from collections import deque
from collections.abc import Callable, Sequence
from statistics import fmean, median

STEP_S = 10
MAX_MINUTES = 60
_MAX_STEPS = MAX_MINUTES * 60 // STEP_S


def circular_mean(degrees: Sequence[float]) -> float:
    """The mean direction, 0 ≤ x < 360: 350° and 10° make 0°, not 180°.
    Directions that cancel out have no mean; the latest one stands in."""
    x = fmean(math.cos(math.radians(d)) for d in degrees)
    y = fmean(math.sin(math.radians(d)) for d in degrees)
    if math.hypot(x, y) < 1e-6:
        return degrees[-1] % 360.0
    return math.degrees(math.atan2(y, x)) % 360.0


def round_direction(deg: float) -> float:
    """One decimal, still below 360 after the rounding."""
    return round(deg, 1) % 360.0


#: Series → how a step's reports become its one value. Depth takes the
#: median: a sounder throws single wild readings (see mivnav.shallow.watch).
_REDUCE: dict[str, Callable[[Sequence[float]], float]] = {
    "sog": lambda v: round(fmean(v), 2),
    "depth": lambda v: round(median(v), 2),
    "tws": lambda v: round(fmean(v), 2),
    "aws": lambda v: round(fmean(v), 2),
    "hdg": lambda v: round_direction(circular_mean(v)),
    "anchor": lambda v: round(fmean(v), 1),
}
SERIES = tuple(_REDUCE)


class History:
    """Not thread-safe by itself: :class:`~mivnav.signalk.recorder.Recorder`
    owns the lock. ``mono`` is a monotonic clock, in seconds."""

    def __init__(self) -> None:
        self._done: dict[str, deque[float | None]] = {
            name: deque(maxlen=_MAX_STEPS) for name in SERIES
        }
        self._open: dict[str, list[float]] = {name: [] for name in SERIES}
        self._step: int | None = None

    def add(self, name: str, value: float, mono: float) -> None:
        self._roll(mono)
        self._open[name].append(value)

    def forget(self, name: str) -> None:
        """Blank one series (the anchor's, when the anchor changes)."""
        done = self._done[name]
        self._done[name] = deque([None] * len(done), maxlen=_MAX_STEPS)
        self._open[name].clear()

    def clear(self) -> None:
        for name in SERIES:
            self._done[name].clear()
            self._open[name].clear()

    def read(self, minutes: int, mono: float) -> tuple[dict[str, list[float | None]], float]:
        """``(series, end)``: the finished steps, oldest first, always
        ``minutes * 60 / STEP_S`` long; ``end`` is when the last one ended."""
        self._roll(mono)
        assert self._step is not None
        want = min(_MAX_STEPS, max(1, minutes * 60 // STEP_S))
        out = {}
        for name, done in self._done.items():
            tail = list(done)[-want:]
            out[name] = [None] * (want - len(tail)) + tail
        return out, float(self._step * STEP_S)

    def _roll(self, mono: float) -> None:
        step = int(mono // STEP_S)
        if self._step is None:
            self._step = step
        if step <= self._step:
            return
        silent = min(step - self._step - 1, _MAX_STEPS)
        for name, reduce in _REDUCE.items():
            values = self._open[name]
            self._done[name].append(reduce(values) if values else None)
            values.clear()
            self._done[name].extend([None] * silent)
        self._step = step
