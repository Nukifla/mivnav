# SPDX-License-Identifier: GPL-2.0-only
"""How much memory a ``.mivnav`` build child may use: the system's ``MemAvailable``
and, when the server runs in a memory cgroup with a limit, that cgroup's headroom.

Swap is never counted: decoded chart data must not be swapped out, so the service is
meant to run with ``MemorySwapMax=0``, and the child is in the same cgroup.

``memory.current`` there counts the server and the child, and page cache too, which
the kernel gives back before anything runs out, so here it is free. ``memory.high``
counts as a limit like ``memory.max``: above it the kernel throttles the whole
service.
"""

from __future__ import annotations

import collections
import os
import threading
from dataclasses import dataclass
from pathlib import Path

CGROUP_ROOT = Path("/sys/fs/cgroup")
PROC = Path("/proc")


@dataclass(frozen=True)
class MemorySnapshot:
    #: ``MemAvailable`` from ``/proc/meminfo``, bytes. ``None`` if unreadable.
    mem_available: int | None
    #: Smallest ``min(memory.max, memory.high) - memory.current``, plus what
    #: can be reclaimed, over the own cgroup and its ancestors that have a
    #: limit; ``None`` without one.
    cgroup_headroom: int | None
    #: Which cgroup the headroom came from, for messages.
    cgroup: str | None = None

    @property
    def available(self) -> int | None:
        """What a new allocation can still get: the smaller of the two."""
        values = [v for v in (self.mem_available, self.cgroup_headroom) if v is not None]
        return min(values) if values else None

    def describe(self) -> str:
        parts = []
        if self.mem_available is not None:
            parts.append(f"MemAvailable {_mb(self.mem_available)}")
        if self.cgroup_headroom is not None:
            parts.append(f"cgroup {self.cgroup} headroom {_mb(self.cgroup_headroom)}")
        return ", ".join(parts) or "memory unknown"


def _mb(n: int) -> str:
    return f"{n / 2**20:,.0f} MB"


def meminfo(proc: Path = PROC) -> dict[str, int]:
    out: dict[str, int] = {}
    try:
        text = (proc / "meminfo").read_text()
    except OSError:
        return out
    for line in text.splitlines():
        name, _, rest = line.partition(":")
        fields = rest.split()
        if fields and fields[0].isdigit():
            out[name] = int(fields[0]) * (1024 if fields[1:2] == ["kB"] else 1)
    return out


def own_swap(proc: Path = PROC) -> int:
    """Bytes of this process that are swapped out: not in memory, so letting go
    of them frees none."""
    try:
        text = (proc / "self" / "status").read_text()
    except OSError:
        return 0
    for line in text.splitlines():
        if line.startswith("VmSwap:"):
            return int(line.split()[1]) * 1024
    return 0


def own_cgroup(proc: Path = PROC, root: Path = CGROUP_ROOT) -> Path | None:
    """This process's cgroup v2 directory, if the memory controller is
    visible there (``memory.current`` exists)."""
    try:
        text = (proc / "self" / "cgroup").read_text()
    except OSError:
        return None
    for line in text.splitlines():
        if line.startswith("0::"):
            rel = line[3:].strip().lstrip("/")
            path = root / rel if rel else root
            return path if (path / "memory.current").is_file() else None
    return None


def _read_limit(path: Path) -> int | None:
    try:
        text = path.read_text().strip()
    except OSError:
        return None
    if not text or text == "max":
        return None
    try:
        return int(text)
    except ValueError:
        return None


def _reclaimable(cgroup: Path) -> int:
    """Bytes of ``memory.current`` the kernel can drop at once: clean file
    pages, and half of the reclaimable slab (some of it is in use)."""
    try:
        text = (cgroup / "memory.stat").read_text()
    except OSError:
        return 0
    stat = {}
    for line in text.splitlines():
        name, _, value = line.partition(" ")
        if value.isdigit():
            stat[name] = int(value)
    files = stat.get("inactive_file", 0) + stat.get("active_file", 0)
    busy = stat.get("file_dirty", 0) + stat.get("file_writeback", 0)
    return max(0, files - busy) + stat.get("slab_reclaimable", 0) // 2


def cgroup_headroom(cgroup: Path | None, root: Path = CGROUP_ROOT) -> tuple[int | None, str | None]:
    """``(bytes, which cgroup)`` — the tightest limit's headroom over
    ``cgroup`` and every ancestor below ``root``."""
    best: tuple[int, str] | None = None
    node = cgroup
    while node is not None and node != root and root in node.parents:
        limits = [
            v
            for v in (_read_limit(node / "memory.max"), _read_limit(node / "memory.high"))
            if v is not None
        ]
        current = _read_limit(node / "memory.current")
        if limits and current is not None:
            headroom = min(limits) - current + _reclaimable(node)
            if best is None or headroom < best[0]:
                best = (headroom, str(node.relative_to(root)))
        node = node.parent
    return (best[0], best[1]) if best else (None, None)


def snapshot(proc: Path = PROC, root: Path = CGROUP_ROOT) -> MemorySnapshot:
    info = meminfo(proc)
    headroom, which = cgroup_headroom(own_cgroup(proc, root), root)
    return MemorySnapshot(info.get("MemAvailable"), headroom, which)


def process_rss(pid: int, proc: Path = PROC) -> int | None:
    """Resident bytes of ``pid`` (``VmRSS``), or ``None`` once it is gone."""
    try:
        text = (proc / str(pid) / "status").read_text()
    except OSError:
        return None
    for line in text.splitlines():
        if line.startswith("VmRSS:"):
            fields = line.split()
            return int(fields[1]) * 1024
    return None


# -- the server's own share ----------------------------------------------------

#: What a build leaves the server when no route has been measured yet in this
#: process, and the bounds on a measured one (a route that rebuilds its topology
#: takes ~1–2 GB).
RESERVE_DEFAULT_BYTES = 1 << 30
RESERVE_MIN_BYTES = 512 << 20
RESERVE_MAX_BYTES = 1536 << 20
#: How many recent route plans the reserve looks back over.
RESERVE_WINDOW = 8


class ServerReserve:
    """How much a build must leave for the server to grow by.

    The server's current memory is already in ``memory.current`` and out of
    ``MemAvailable``; what a build must leave is what a route planned while it runs
    may add. That is measured: ``plan_route`` reports the rise of its RSS over each
    plan, taken before the heap trim — glibc keeps what a plan freed until then, so
    the rise is the plan's own high-water mark. The reserve is the largest rise over
    the last :data:`RESERVE_WINDOW` plans, clamped to [:data:`RESERVE_MIN_BYTES`,
    :data:`RESERVE_MAX_BYTES`]; :data:`RESERVE_DEFAULT_BYTES` until a plan has been
    measured.
    """

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._growth: collections.deque[int] = collections.deque(maxlen=RESERVE_WINDOW)

    def note_route(self, rss_before: int | None, rss_after: int | None) -> None:
        if rss_before is None or rss_after is None:
            return
        with self._lock:
            self._growth.append(max(0, rss_after - rss_before))

    def bytes(self) -> int:
        with self._lock:
            if not self._growth:
                return RESERVE_DEFAULT_BYTES
            peak = max(self._growth)
        return min(RESERVE_MAX_BYTES, max(RESERVE_MIN_BYTES, peak))

    def describe(self) -> str:
        with self._lock:
            n = len(self._growth)
        if not n:
            return f"{_mb(self.bytes())} kept for the server (no route measured yet)"
        return f"{_mb(self.bytes())} kept for the server (largest rise over its last {n} routes)"

    def reset(self) -> None:
        with self._lock:
            self._growth.clear()


SERVER_RESERVE = ServerReserve()


def disk_free(path: Path) -> int | None:
    """Free bytes (for an unprivileged writer) on the filesystem that
    holds ``path``, or its nearest existing parent."""
    node = path
    while True:
        try:
            st = os.statvfs(node)
        except FileNotFoundError:
            if node.parent == node:
                return None
            node = node.parent
            continue
        except OSError:
            return None
        return st.f_bavail * st.f_frsize
