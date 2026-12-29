# SPDX-License-Identifier: GPL-2.0-only
"""Deleting routing files nothing can use any more.

A file is named after the chart set it was built from, and chart updates arrive under
a new set id: what is left of a set goes as soon as it is not installed. So do the
graphs of the router there was before the map (``<set>.catzoc-<mode>.mivnav``), which
nothing reads.
"""

from __future__ import annotations

import logging
import os
import threading
from collections.abc import Collection
from pathlib import Path

import chartcore

from .mivnav_artifact import ARTIFACT_SUFFIX, MESH_SUFFIX, READY_SUFFIX

log = logging.getLogger(__name__)

_GRAPH = ".catzoc-"


def stale_artifacts(directory: Path, installed: Collection[str]) -> list[tuple[Path, str]]:
    """``(path, why)`` for every file in ``directory`` that nothing can use any
    more — see the module docstring. Reads, never deletes."""
    try:
        names = sorted(os.listdir(directory))
    except OSError:
        return []
    out: list[tuple[Path, str]] = []
    for name in names:
        # ``map-``: no one set's, see :func:`.chart_map.tidy`.
        if name.startswith((".", "map-")) or not name.endswith(ARTIFACT_SUFFIX):
            continue
        suffix = next((s for s in (MESH_SUFFIX, READY_SUFFIX) if name.endswith(s)), None)
        if suffix is not None:
            set_id = name[: -len(suffix)]
            if set_id not in installed:
                out.append((directory / name, f"chart set {set_id} is not installed"))
        elif _GRAPH in name:
            out.append((directory / name, "of a router that is gone"))
    return out


def collect_stale(directory: Path, installed: Collection[str], lock: threading.Lock) -> list[str]:
    """Delete :func:`stale_artifacts` and leftover temp files of builds or
    sealing runs that no longer run. Takes ``lock`` (the artifact lock)
    without waiting: while a build or the sealer holds it, nothing is
    deleted this time. Returns the names deleted."""
    if not stale_artifacts(directory, installed) and not _leftovers(directory):
        return []
    if not lock.acquire(blocking=False):
        return []
    try:
        return collect_stale_locked(directory, installed)
    finally:
        lock.release()


def _leftovers(directory: Path) -> list[str]:
    try:
        return [n for n in os.listdir(directory) if n.startswith(".") and ".tmp." in n]
    except OSError:
        return []


def collect_stale_locked(directory: Path, installed: Collection[str]) -> list[str]:
    """:func:`collect_stale` with the artifact lock already held."""
    deleted: list[str] = []
    for path, why in stale_artifacts(directory, installed):
        try:
            size = path.stat().st_size
            path.unlink()
        except FileNotFoundError:
            continue
        except OSError as e:
            log.warning("routing artifacts: cannot delete %s (%s): %s", path.name, why, e)
            continue
        deleted.append(path.name)
        log.info("routing artifacts: deleted %s (%d MB): %s", path.name, size >> 20, why)
    for name in _leftovers(directory):
        try:
            (directory / name).unlink()
        except OSError:
            continue
        deleted.append(name)
        log.info("routing artifacts: removed leftover %s", name)
    if deleted:
        # Let go of cached openings, so the disk is freed now.
        chartcore.mesh_cache_clear()
    return deleted
