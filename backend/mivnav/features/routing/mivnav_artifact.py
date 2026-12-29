# SPDX-License-Identifier: GPL-2.0-only
"""Where the routing map's files live on disk, and whether the one of a chart set may
be used right now. The path is fixed, not configurable::

    <data_root>/routing/mivnav/<chart_set_id>.mesh.mivnav

Not beside the chart set: a set's ``sequence`` is the newest mtime in its own
directory, so a file written there would make itself stale.
"""

from __future__ import annotations

import re
from pathlib import Path

import chartcore

from mivnav.config.base import provider_root

#: The provider whose ``data_root`` subtree owns routing-derived data.
ARTIFACT_PROVIDER = "routing"

#: One more level under the provider root, so another kind of routing data need not
#: share the directory.
ARTIFACT_SUBDIR = "mivnav"

ARTIFACT_SUFFIX = ".mivnav"

#: A chart set's charts as the router reads them, sealed and versioned
#: (``chartcore/src/routing/mesh/store.rs``). It ends in :data:`ARTIFACT_SUFFIX`
#: because the sealer goes by that. The squares of the map (:mod:`.chart_map`) are
#: made of them.
MESH_SUFFIX = ".mesh" + ARTIFACT_SUFFIX
SQUARE_SUFFIX = ".square" + ARTIFACT_SUFFIX

#: In a directory beside the squares, sealed the same way: one boat's water on
#: each, worked out ahead of any route (:mod:`.ready`). chartcore names, checks
#: and reads it (``chartcore/src/routing/mesh/ready.rs``); it is only a cache.
READY_SUFFIX = ".ready" + ARTIFACT_SUFFIX

#: Chart-set ids that may be turned into a path: they come off request bodies, so an
#: unchecked one could traverse. The same as
#: :data:`mivnav.features.ocharts.sets._ID_OK`, copied because features must not
#: import each other.
_ID_OK = re.compile(r"^[A-Za-z0-9._-]+$")


class UnusableChartSetId(ValueError):
    """A chart-set id that must never be joined onto a path."""


def artifact_dir(data_root: Path) -> Path:
    """``<data_root>/routing/mivnav`` — the one directory every chart
    set's artifact lives flat inside. Not created here; the build runner
    creates it when it publishes."""
    return provider_root(data_root, ARTIFACT_PROVIDER) / ARTIFACT_SUBDIR


def _check_id(chart_set_id: str) -> None:
    if not _ID_OK.match(chart_set_id):
        raise UnusableChartSetId(
            f"chart set id {chart_set_id!r} is not a plain [A-Za-z0-9._-] token"
        )


def kept_as(cell_path: Path) -> str:
    """What a mesh file calls a chart it keeps: a chart file replaced since
    is another one, whatever the set says."""
    try:
        st = cell_path.stat()
    except OSError:
        return cell_path.name
    return f"{cell_path.name}|{st.st_size}|{st.st_mtime_ns}"


def mesh_path(data_root: Path, chart_set_id: str) -> Path:
    """Where this chart set's kept charts live. Raises
    :class:`UnusableChartSetId` for an id that is not a plain ``[A-Za-z0-9._-]+``
    token."""
    _check_id(chart_set_id)
    return artifact_dir(data_root) / f"{chart_set_id}{MESH_SUFFIX}"


def square_path(directory: Path, square: tuple[int, int]) -> Path:
    return directory / f"map-{square[0]}_{square[1]}{SQUARE_SUFFIX}"


def artifact_status(data_root: Path, chart_set_id: str, sequence: int, ocharts=None) -> dict:
    """Whether routes may use the charts kept of ``chart_set_id`` right now, and if
    not, why: ``chartcore.mesh_status`` plus the states that stop the file being
    opened at all. ``sequence`` must be the o-charts store's own ``cs.sequence``,
    which the file records.

    Never raises for a missing or broken file; the returned dict says so
    (``present``/``usable``/``kind``/``reason``) and names the chart set.

    With ``ocharts``, answered under the sealing policy the route path applies
    (:mod:`.artifact_seal`): ``kind: "locked"`` for an encrypted set while the key
    is unavailable; and ``"unfinished"`` while squares of the map it is on are
    missing. Without it, plaintext only. ``sealed`` says which the file on disk is.
    """
    path = mesh_path(data_root, chart_set_id)
    key = locked = None
    if ocharts is not None:
        from .artifact_seal import artifact_access

        key, locked = artifact_access(ocharts, chart_set_id, artifact_dir(data_root))
    status = chartcore.mesh_status(path, chart_set_id, sequence, key=key)
    if locked is not None:
        if status["kind"] != "missing":
            status.update(present=path.exists(), usable=False, kind="locked", reason=locked)
    elif status["usable"] and ocharts is not None:
        from .chart_map import current

        if chart_set_id in current(ocharts, data_root, key).unfinished:
            status.update(
                usable=False, kind="unfinished", reason="not all of its map is built yet"
            )
    status["chart_set_id"] = chart_set_id
    return status
