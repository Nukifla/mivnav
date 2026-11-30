# SPDX-License-Identifier: GPL-2.0-only
"""Giving freed heap back to the OS after big transient work.

glibc keeps what a burst of work freed: freed chunks below an arena's top,
and the per-thread arenas that AnyIO, rayon and job threads each allocate
from, are not returned on their own. So without a trim, the server's RSS
ratchets up to the high-water mark of its worst burst and stays there.
On the boat (2026-11-30) that was ~5 GB of an 8.9 GB process, and the
service's memory limit counts it (see deploy/mivnav.service).

Call :func:`trim_heap` after work that allocated and freed a lot: a tile
render with a large peak (ocharts), a finished background job (every
:class:`~mivnav.ingest.runner.IngestRunner` does it, plugins' builds
included), a route plan. It is a no-op off glibc (musl, macOS). It walks
every arena, so it costs a few to some tens of ms on a big heap and briefly
holds each arena's lock. Use it after seconds of work, not per request.

``MALLOC_ARENA_MAX=2`` was measured as the alternative: it cut the peak but
made the same renders 2.7x slower (arena lock contention).

Kernel module: imports nothing from the features or the composition root,
so features and plugins can all use it.
"""

from __future__ import annotations

import ctypes
import ctypes.util
import logging
import os

log = logging.getLogger(__name__)

#: A trim that frees at least this much is logged at INFO (else DEBUG).
LOG_FREED_BYTES = 64 * 1024 * 1024


def _load_malloc_trim():
    try:
        libc = ctypes.CDLL(ctypes.util.find_library("c") or "libc.so.6")
        fn = libc.malloc_trim
    except (OSError, AttributeError):  # not glibc (musl, macOS): nothing to trim
        return None
    fn.argtypes = [ctypes.c_size_t]
    fn.restype = ctypes.c_int
    return fn


_malloc_trim = _load_malloc_trim()

try:
    _PAGE = os.sysconf("SC_PAGE_SIZE")  # 16 KB on the Pi 5's kernel
except (AttributeError, OSError, ValueError):
    _PAGE = 4096


def rss_bytes() -> int | None:
    """This process's resident set size, or None where /proc is missing."""
    try:
        with open("/proc/self/statm", "rb") as f:
            return int(f.read().split()[1]) * _PAGE
    except (OSError, ValueError, IndexError):
        return None


def trim_heap(reason: str = "") -> int | None:
    """Hand freed heap back to the OS (glibc ``malloc_trim(0)``).

    Returns the RSS it freed in bytes (None off glibc or without /proc).
    ``reason`` names the work in the log line. Thread-safe, and never
    raises: a failed trim must not fail the work it follows.
    """
    if _malloc_trim is None:
        return None
    try:
        before = rss_bytes()
        _malloc_trim(0)
        after = rss_bytes()
    except Exception:  # noqa: BLE001 — see the docstring
        log.debug("malloc_trim failed", exc_info=True)
        return None
    if before is None or after is None:
        return None
    freed = max(0, before - after)
    log.log(
        logging.INFO if freed >= LOG_FREED_BYTES else logging.DEBUG,
        "heap trim%s: freed %d MB, RSS now %d MB",
        f" after {reason}" if reason else "",
        freed >> 20,
        after >> 20,
    )
    return freed
