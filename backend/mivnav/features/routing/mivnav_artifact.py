# SPDX-License-Identifier: GPL-2.0-only
"""Where a chart set's precomputed ``.mivnav`` routing artifact lives on disk, and
whether the one that is there may be used right now. ``chartcore::mivnav::persist``
builds and loads the file. The path is fixed, not configurable::

    <data_root>/routing/mivnav/<chart_set_id>.catzoc-<mode>.mivnav

Not beside the chart set: a set's ``sequence`` is the newest mtime in its own
directory, so an artifact written there would make itself stale.

The CATZOC mode is in the filename because the file's header does not record it: an
artifact built under ``"off"`` must not serve a request running ``"full"``. A
request under a mode nothing was built for finds no file and says so.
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

#: The mesh router's file, beside the `.mivnav` ones and in the same container:
#: sealed, versioned and named after its chart set the same way
#: (``chartcore/src/routing/mesh/store.rs``). It ends in :data:`ARTIFACT_SUFFIX`
#: because the sealer goes by that. No CATZOC mode in the name: it holds the charted
#: depths as they are. What it keeps is the set's charts; the squares of the map
#: (:mod:`.chart_map`) are made of them.
MESH_SUFFIX = ".mesh" + ARTIFACT_SUFFIX
SQUARE_SUFFIX = ".square" + ARTIFACT_SUFFIX

#: In a directory beside the squares, sealed the same way: one boat's water on
#: each, worked out ahead of any route (:mod:`.ready`). chartcore names, checks
#: and reads it (``chartcore/src/routing/mesh/ready.rs``); it is only a cache.
READY_SUFFIX = ".ready" + ARTIFACT_SUFFIX

#: ``RoutingConfig.engine`` values.
ENGINE_MIVNAV = "mivnav"
ENGINE_MESH = "mesh"

#: The two values ``chartcore.MivnavRoute.topology_source`` can take. Defined in
#: ``chartcore/src/python.rs``
#: (``TOPOLOGY_SOURCE_ARTIFACT``/``TOPOLOGY_SOURCE_REBUILT``); change both together.
TOPOLOGY_SOURCE_ARTIFACT = "artifact"
TOPOLOGY_SOURCE_REBUILT = "rebuilt"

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
    """Where this chart set's routing mesh lives. Raises as
    :func:`artifact_path` does."""
    _check_id(chart_set_id)
    return artifact_dir(data_root) / f"{chart_set_id}{MESH_SUFFIX}"


def square_path(directory: Path, square: tuple[int, int]) -> Path:
    return directory / f"map-{square[0]}_{square[1]}{SQUARE_SUFFIX}"


def engine_path(data_root: Path, chart_set_id: str, engine: str, mode: str) -> Path:
    """The file ``engine`` reads for this chart set."""
    if engine == ENGINE_MESH:
        return mesh_path(data_root, chart_set_id)
    return artifact_path(data_root, chart_set_id, mode)


def artifact_path(data_root: Path, chart_set_id: str, catzoc_allowance_mode: str) -> Path:
    """Where this chart set's artifact for this CATZOC allowance mode lives. Raises
    :class:`UnusableChartSetId` for an id that is not a plain ``[A-Za-z0-9._-]+``
    token.
    """
    _check_id(chart_set_id)
    mode = catzoc_allowance_mode if _ID_OK.match(catzoc_allowance_mode) else "unknown"
    return artifact_dir(data_root) / f"{chart_set_id}.catzoc-{mode}{ARTIFACT_SUFFIX}"


def artifact_status(
    data_root: Path,
    chart_set_id: str,
    sequence: int,
    catzoc_allowance_mode: str,
    ocharts=None,
    engine: str = ENGINE_MIVNAV,
) -> dict:
    """Whether the artifact for ``chart_set_id`` may be used right now, and if not,
    why: ``chartcore.mivnav_artifact_status`` plus the states that stop the file
    being opened at all. ``sequence`` must be the o-charts store's own
    ``cs.sequence``, which the artifact records.

    Never raises for a missing or broken file; the returned dict says so
    (``present``/``usable``/``kind``/``reason``) and names the chart set and CATZOC
    mode.

    With ``ocharts``, answered under the sealing policy the route path applies
    (:mod:`.artifact_seal`): ``kind: "locked"`` for an encrypted set while the key
    is unavailable. Without it, plaintext only. ``sealed`` says which the file on
    disk is.

    ``engine`` picks the file: the `.mivnav` graph or the routing mesh.
    """
    path = engine_path(data_root, chart_set_id, engine, catzoc_allowance_mode)
    read_status = (
        chartcore.mesh_status if engine == ENGINE_MESH else chartcore.mivnav_artifact_status
    )
    key = None
    if ocharts is not None:
        from .artifact_seal import artifact_access

        key, locked = artifact_access(ocharts, chart_set_id, artifact_dir(data_root))
        if locked is not None:
            status = read_status(path, chart_set_id, sequence)
            if status["kind"] != "missing":
                status.update(present=path.exists(), usable=False, kind="locked", reason=locked)
            status["chart_set_id"] = chart_set_id
            status["catzoc_allowance_mode"] = catzoc_allowance_mode
            status["engine"] = engine
            return status
    status = read_status(path, chart_set_id, sequence, key=key)
    if engine == ENGINE_MESH and status["usable"] and ocharts is not None:
        from .chart_map import current

        if chart_set_id in current(ocharts, data_root, key).unfinished:
            status.update(
                usable=False, kind="unfinished", reason="not all of its map is built yet"
            )
    status["chart_set_id"] = chart_set_id
    status["engine"] = engine
    status["catzoc_allowance_mode"] = catzoc_allowance_mode
    return status
