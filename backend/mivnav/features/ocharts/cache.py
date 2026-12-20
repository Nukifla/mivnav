# SPDX-License-Identifier: GPL-2.0-only
"""RAM-only caches for the on-demand o-charts path.

Port of ochartsng's ChartCache/TileCache design (provider/src/ChartCache.cpp,
TileCache.cpp): one generic byte-budgeted LRU with single-flight loading and
error memoization serves both the decoded-cell cache and the encoded-tile
cache. Nothing here ever touches the filesystem. See
docs/architecture/ocharts-single-flight-cache.md — in particular why a
``TimeoutError`` from ``get()`` is NEVER memoized (#lsyvyxww): it caused a
real 503-storm incident when it was.
"""

from __future__ import annotations

import threading
from collections import OrderedDict
from collections.abc import Callable, Hashable
from typing import Generic, TypeVar

V = TypeVar("V")

_WAIT_TIMEOUT = 30.0  # like the reference's waiter timeout, scaled for slow decodes


class _Entry(Generic[V]):
    """One key's slot. ``done`` marks it resolved (value or error); ``event``
    exists only while someone is waiting on an in-flight load.

    No per-entry ``threading.Event``: one costs ~1.1 KB (a Condition, its
    lock and a waiter deque) and the tile cache holds up to ~1M entries, so
    on the boat it was ~1 GB of bookkeeping the byte budget never saw.
    Waiters create the event lazily, under the cache lock; the loader sets
    and drops it when it resolves the entry.
    """

    __slots__ = ("done", "event", "value", "size", "error")

    def __init__(self) -> None:
        self.done = False
        self.event: threading.Event | None = None
        self.value: V | None = None
        self.size = 0
        self.error: BaseException | None = None


class SingleFlightLRU(Generic[V]):
    """Byte-budgeted LRU with single-flight loads and error memoization."""

    def __init__(
        self, budget_bytes: int, wait_timeout: float = _WAIT_TIMEOUT, entry_overhead: int = 0
    ) -> None:
        self.budget = budget_bytes
        # Per-instance so tests can shrink it (avoid a real ~30s sleep) and
        # cell/tile caches can use different budgets.
        self._wait_timeout = wait_timeout
        # Bytes charged per resolved entry on top of its value's size: the
        # key, the dict slot and the _Entry itself. Without it a cache of
        # many small values (tiles, ~1 KB) overshoots its budget ~2x.
        self.entry_overhead = entry_overhead
        self._lock = threading.Lock()
        self._entries: OrderedDict[Hashable, _Entry[V]] = OrderedDict()
        # Kept in step incrementally so eviction/stats are O(1); invariant
        # and mirrored frontend counter documented in
        # docs/architecture/ocharts-single-flight-cache.md.
        self._bytes = 0
        # counters, for /ocharts/status and tests
        self.hits = 0
        self.loads = 0
        self.errors = 0
        self.evictions = 0
        # Distinct from `errors`: a timeout is never memoized, so a rising
        # count means contention/slow decodes, not broken cells.
        self.timeouts = 0

    def get(self, key: Hashable, loader: Callable[[], tuple[V, int]], retain: bool = True) -> V:
        """Value for `key`, loading it at most once concurrently.

        `loader` returns ``(value, size_bytes)``. Raises the loader's
        exception (possibly memoized from an earlier attempt).

        ``retain=False`` still joins (and is joined by) a concurrent load of
        the same key, but does not keep what it loaded: the value goes to
        whoever waited on it and the entry is dropped, error or not. For
        bulk work whose result lives elsewhere (the warmer's pre-render,
        which writes to the disk tile store) and would only flood the LRU.
        """
        while True:
            with self._lock:
                entry = self._entries.get(key)
                if entry is not None and entry.done:
                    self._entries.move_to_end(key)
                    if entry.error is not None:
                        raise entry.error
                    self.hits += 1
                    # `done` is the loaded signal, NOT a non-None check: a
                    # loaded entry may legitimately hold None (an empty
                    # o-charts tile — OchartsService._tile).
                    return entry.value
                if entry is None:
                    entry = _Entry()
                    self._entries[key] = entry
                    event = None
                else:
                    if entry.event is None:
                        entry.event = threading.Event()
                    event = entry.event
            if event is not None:
                # someone else is loading; wait for it
                if not event.wait(self._wait_timeout):
                    with self._lock:
                        self.timeouts += 1
                    raise TimeoutError(f"timed out waiting for cache load of {key!r}")
                with self._lock:
                    if entry.done:
                        # Read the outcome off the entry itself: it may have
                        # been evicted or never kept (retain=False) since.
                        if entry.error is not None:
                            raise entry.error
                        self.hits += 1
                        return entry.value
                continue  # the loader gave up (timeout): retry from scratch
            try:
                value, size = loader()
            except TimeoutError:
                # Not a fact about `key` — un-claim the entry for a clean
                # retry instead of memoizing (see module docstring, #lsyvyxww).
                with self._lock:
                    if self._entries.get(key) is entry:
                        del self._entries[key]
                    self.timeouts += 1
                    self._wake_locked(entry)  # release any co-waiters on `key` too
                raise
            except BaseException as e:
                with self._lock:
                    entry.error = e
                    entry.done = True
                    self.errors += 1
                    if retain:
                        self._set_size_locked(entry, self.entry_overhead)
                    elif self._entries.get(key) is entry:
                        del self._entries[key]
                    self._wake_locked(entry)
                raise
            with self._lock:
                entry.value = value
                entry.done = True
                self.loads += 1
                if retain:
                    self._set_size_locked(entry, max(size, 1) + self.entry_overhead)
                    self._evict_locked(keep=key)
                elif self._entries.get(key) is entry:
                    del self._entries[key]
                self._wake_locked(entry)
            return value

    @staticmethod
    def _wake_locked(entry: _Entry[V]) -> None:
        """Release whoever waits on `entry` and drop its event (caller holds
        the lock, so no new waiter can pick the old event up)."""
        event, entry.event = entry.event, None
        if event is not None:
            event.set()

    def _set_size_locked(self, entry: _Entry[V], size: int) -> None:
        """Assign ``entry.size`` and keep ``_bytes`` in step (caller holds
        lock). Charges the delta (old size may be nonzero on overwrite),
        keeping the invariant intact even though ``get`` today only ever
        resolves a fresh size-0 entry.
        """
        self._bytes += size - entry.size
        entry.size = size

    def _evict_locked(self, keep: Hashable) -> None:
        if self._bytes <= self.budget:
            return
        for k in list(self._entries):
            if self._bytes <= self.budget:
                break
            e = self._entries[k]
            if k == keep or not e.done:
                continue  # never evict the entry just inserted or in-flight loads
            self._bytes -= e.size
            del self._entries[k]
            self.evictions += 1

    def touch(self, key: Hashable) -> bool:
        """Is `key` already resolved? If so, make it most-recently-used.

        The "do I need to load this at all" question asked without loading
        it — `get` cannot answer that without loading. Used by the
        background warmer (:mod:`.warm`) to skip and bump already-cached
        cells for free. Not a hit — hits count requests served.
        """
        with self._lock:
            entry = self._entries.get(key)
            if entry is None or not entry.done:
                return False
            self._entries.move_to_end(key)
            return True

    def values(self) -> list[V]:
        """Every loaded value, without touching recency."""
        with self._lock:
            return [e.value for e in self._entries.values() if e.done and e.error is None]

    def peek_error(self, key: Hashable) -> BaseException | None:
        """The memoized error for `key`, or ``None`` if it isn't one (no
        entry, still in flight, or resolved successfully). No side effect
        (unlike `touch`) — lets a caller check "is this key known-broken"
        before it, e.g. so one bad cell doesn't abort a whole multi-cell
        tile. See docs/architecture/ocharts-single-flight-cache.md.
        """
        with self._lock:
            entry = self._entries.get(key)
            if entry is None or not entry.done:
                return None
            return entry.error

    def clear_errors(self) -> None:
        """Forget memoized failures (e.g. after a daemon restart)."""
        with self._lock:
            for k in [k for k, e in self._entries.items() if e.error is not None]:
                self._bytes -= self._entries[k].size  # error entries carry only the overhead
                del self._entries[k]

    def clear(self) -> None:
        with self._lock:
            self._entries.clear()
            self._bytes = 0

    def stats(self) -> dict:
        with self._lock:
            done = [e for e in self._entries.values() if e.done]
            return {
                "entries": len(done),
                "bytes": self._bytes,
                "budget": self.budget,
                "hits": self.hits,
                "loads": self.loads,
                "errors": self.errors,
                "evictions": self.evictions,
                "timeouts": self.timeouts,
            }
