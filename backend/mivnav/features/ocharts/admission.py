# SPDX-License-Identifier: GPL-2.0-only
"""Memory admission for tile renders.

A cold low-zoom ``/tiles/all`` tile can load 128 cells, some hundred MB on disk, and
peaks at about 3x that in RSS (~2 GB): the render holds every decoded cell, every
per-cell cut and the merge at once. A map client asks for a whole viewport of tiles
in parallel, so a few such renders together would exhaust a Raspberry Pi's memory.

So every cold render asks this gate for its estimated peak before it loads a cell
(``chartcore.serve_tile[_union]``'s ``admit`` hook, called right after selection)
and waits until the in-flight total fits the budget. The weight is the cells'
on-disk bytes x :data:`PEAK_PER_FILE_BYTE`, known without decoding.

- An oversized render is clamped to the budget, so it still runs, alone.
- Strict arrival order, so light tiles cannot starve a heavy one.
- Past ``timeout`` the waiter raises ``TimeoutError``, which the tile cache never
  memoizes (see ``cache.py``) and the route maps to a retryable 503.
"""

from __future__ import annotations

import logging
import threading
import time
from collections import deque

log = logging.getLogger(__name__)

#: Peak RSS per byte of on-disk cell loaded by one render, measured on real data
#: (2.1 GB for ~700 MB of cells, 0.69 GB for 183 MB).
PEAK_PER_FILE_BYTE = 3

#: Default budget for concurrently rendering tiles, in estimated peak bytes. Sized
#: for an 8 GB Raspberry Pi: one worst-case low-zoom tile (~2.1 GB) runs alone,
#: while ordinary tiles (single-digit MB of cells) run by the hundred.
DEFAULT_RENDER_BUDGET = 1536 * 1024 * 1024

DEFAULT_ADMIT_TIMEOUT = 60.0

#: A render at least this heavy returns its heap to the OS afterwards (see
#: :func:`mivnav.memory.trim_heap`): without ``malloc_trim(0)`` glibc keeps 1-2 GB
#: of RSS after a heavy render.
TRIM_AFTER_BYTES = 256 * 1024 * 1024


class RenderGate:
    """Weighted FIFO semaphore over estimated render peak bytes."""

    def __init__(self, capacity: int, timeout: float = DEFAULT_ADMIT_TIMEOUT) -> None:
        self.capacity = max(1, capacity)
        self.timeout = timeout
        self._cond = threading.Condition()
        self._in_use = 0
        self._queue: deque[object] = deque()
        # counters, for /ocharts/status and tests
        self.admitted = 0
        self.waited = 0
        self.timeouts = 0
        self.peak_in_use = 0

    def acquire(self, weight: int) -> int:
        """Block until `weight` fits, and charge it. Returns the charge actually taken
        (clamped to capacity) — pass that to :meth:`release`. Raises
        ``TimeoutError`` after ``self.timeout`` seconds of waiting.
        """
        w = min(max(0, weight), self.capacity)
        ticket = object()
        with self._cond:
            self._queue.append(ticket)
            deadline = None
            try:
                while not (self._queue[0] is ticket and self._in_use + w <= self.capacity):
                    if deadline is None:
                        deadline = time.monotonic() + self.timeout
                        self.waited += 1
                    left = deadline - time.monotonic()
                    if left <= 0:
                        self.timeouts += 1
                        raise TimeoutError(
                            f"render admission: waited {self.timeout:.0f}s for "
                            f"{w >> 20} MB of a {self.capacity >> 20} MB budget "
                            f"({self._in_use >> 20} MB in flight)"
                        )
                    self._cond.wait(left)
            finally:
                self._queue.remove(ticket)
                # The head may have changed (we were it, or we left the line):
                # whoever is next must re-check.
                self._cond.notify_all()
            self._in_use += w
            self.admitted += 1
            self.peak_in_use = max(self.peak_in_use, self._in_use)
            return w

    def release(self, charge: int) -> None:
        with self._cond:
            self._in_use -= charge
            self._cond.notify_all()

    def stats(self) -> dict:
        with self._cond:
            return {
                "capacity": self.capacity,
                "in_use": self._in_use,
                "queued": len(self._queue),
                "peak_in_use": self.peak_in_use,
                "admitted": self.admitted,
                "waited": self.waited,
                "timeouts": self.timeouts,
            }


class Admission:
    """One render attempt's handle on the gate: the ``admit`` callable handed
    to chartcore, plus the ``release`` its caller runs in ``finally``.

    chartcore calls ``admit`` at most once per serve call; the caller owns
    release so no exit path (a cell failing to load, a cut error, a
    timeout) can leak a charge.
    """

    __slots__ = ("_gate", "_weigh", "charge")

    def __init__(self, gate: RenderGate, weigh) -> None:
        self._gate = gate
        self._weigh = weigh
        self.charge = 0

    def __call__(self, indices: list[int]) -> None:
        self.charge = self._gate.acquire(self._weigh(indices))

    def release(self) -> int:
        charge, self.charge = self.charge, 0
        if charge:
            self._gate.release(charge)
        return charge
