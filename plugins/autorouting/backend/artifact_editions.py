# SPDX-License-Identifier: GPL-2.0-only
"""Chart-set editions and the ``.mivnav`` files they leave behind: using
the previous edition's artifact until the current one is built, and
deleting artifacts nothing can use any more.

An artifact is named after the set id it was built from
(``<set_id>.catzoc-<mode>.mivnav``). Chart updates arrive under a NEW set
id (``oeuSENC-DK-2026-1-46-base`` becomes ``...-1-47-base``;
freenauticalchart.net sets carry their date), so after an update the
current set has no artifact and the old one matches no installed set.

**Previous-edition fallback.** Until the current edition's artifact is
built, the newest OLDER edition's artifact of the same family serves as
the topology guide. That is safe because the artifact never decides a
route: ``chartcore.mivnav_route`` runs the draft-aware fine search over
the request's CURRENT cells first and returns its waypoints; the
artifact's topology only feeds diagnostics and the beam refinement,
whose splices are re-verified against the current cells' hard
constraints. On the coarse fallback the portal graph supplies guide
points only, and every leg between them is again the fine search over
current cells. The artifact's own staleness check (chart-set id and
sequence, ``ArtifactReader::staleness``) is satisfied explicitly by
passing the OLD identity — the id from the file name and the sequence
recorded in its header — so this is an opt-in by the caller, never a
silent acceptance of a mismatch. Format/derivation version mismatches
still refuse.

**Clean-up** (:func:`collect_stale`): an artifact whose set is not
installed is deleted when the installed successor (same family, newer
edition) has a usable artifact of its own for that CATZOC mode, when a
newer predecessor already serves as the fallback, or when no newer
edition of its family is installed at all. Given the configured CATZOC
mode, an artifact of a superseded edition (a newer one installed) built
under ANOTHER mode is deleted too: routes read only the configured
mode's files, so nothing can use it — the newest previous edition in the
configured mode stays, as the fallback, until the current edition has
its own.

A routing mesh (``<set_id>.mesh.mivnav``) has no such fallback — it IS
what the mesh router reads, and it takes about a minute to rebuild —
so it goes as soon as its set is not installed.

Families and editions are read from the set id alone: the run of
numeric tokens starting with a four-digit year is the edition, the rest
is the family (``oeuSENC-DK-#-base``, ``fnc-de-#``). The host's
``ocharts.editions`` reads them from the set's own files, which this
module cannot use once a set is gone.
"""

from __future__ import annotations

import logging
import os
import threading
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path

import chartcore

from .mivnav_artifact import ARTIFACT_SUFFIX, MESH_SUFFIX, READY_SUFFIX

log = logging.getLogger(__name__)

_MODE_SEP = ".catzoc-"


def parse_set_id(set_id: str) -> tuple[str, tuple[int, ...]] | None:
    """``(family, edition)`` for a set id with an edition in it, else
    ``None``. ``oeuSENC-DK-2026-1-46-base`` -> ``("oeuSENC-DK-#-base",
    (2026, 1, 46))``."""
    tokens = set_id.split("-")
    for i, tok in enumerate(tokens):
        if len(tok) == 4 and tok.isdigit() and 1900 <= int(tok) <= 2999:
            j = i
            while j < len(tokens) and tokens[j].isdigit():
                j += 1
            if j - i < 2 or i == 0:
                return None
            family = "-".join([*tokens[:i], "#", *tokens[j:]])
            return family, tuple(int(t) for t in tokens[i:j])
    return None


def parse_artifact_name(name: str) -> tuple[str, str] | None:
    """``(set_id, catzoc_mode)`` for a `.mivnav` graph's file name, else
    ``None`` (a routing mesh included)."""
    if name.startswith(".") or not name.endswith(ARTIFACT_SUFFIX) or name.endswith(MESH_SUFFIX):
        return None
    stem = name[: -len(ARTIFACT_SUFFIX)]
    set_id, sep, mode = stem.rpartition(_MODE_SEP)
    if not sep or not set_id or not mode:
        return None
    return set_id, mode


@dataclass(frozen=True)
class PreviousArtifact:
    """An older edition's artifact usable as the current set's topology
    guide, with the identity that must be passed to chartcore for it."""

    path: Path
    chart_set_id: str
    sequence: int


_memo_lock = threading.Lock()
#: (path, mtime_ns, size, key given) -> built sequence, or None if unusable.
_memo: dict[tuple[str, int, int, bool], int | None] = {}


def _usable_identity(path: Path, set_id: str, key: bytes | None) -> int | None:
    """The sequence recorded in ``path`` if it opens and passes its own
    staleness check under ``set_id`` and that sequence, else ``None``."""
    try:
        st = path.stat()
    except OSError:
        return None
    memo_key = (str(path), st.st_mtime_ns, st.st_size, key is not None)
    with _memo_lock:
        if memo_key in _memo:
            return _memo[memo_key]
    status = chartcore.mivnav_artifact_status(path, set_id, 0, key=key)
    built = status.get("built_sequence")
    result = None
    if built is not None and status["kind"] in (None, "sequence"):
        if chartcore.mivnav_artifact_status(path, set_id, built, key=key)["usable"]:
            result = int(built)
    with _memo_lock:
        if len(_memo) > 64:
            _memo.clear()
        _memo[memo_key] = result
    return result


def previous_edition_artifact(
    directory: Path, set_id: str, mode: str, key: bytes | None
) -> PreviousArtifact | None:
    """The newest usable artifact of an OLDER edition of ``set_id``'s
    family, for the same CATZOC mode — or ``None``."""
    parsed = parse_set_id(set_id)
    if parsed is None:
        return None
    family, edition = parsed
    candidates = []
    try:
        names = os.listdir(directory)
    except OSError:
        return None
    for name in names:
        art = parse_artifact_name(name)
        if art is None or art[1] != mode or art[0] == set_id:
            continue
        other = parse_set_id(art[0])
        if other is None or other[0] != family or other[1] >= edition:
            continue
        candidates.append((other[1], art[0], directory / name))
    for _edition, old_id, path in sorted(candidates, reverse=True):
        built = _usable_identity(path, old_id, key)
        if built is not None:
            return PreviousArtifact(path, old_id, built)
    return None


def stale_artifacts(
    directory: Path,
    installed: Mapping[str, int],
    key: bytes | None,
    mode: str | None = None,
) -> list[tuple[Path, str]]:
    """``(path, why)`` for every artifact in ``directory`` that nothing can
    use any more — see the module docstring. ``mode`` is the configured
    CATZOC mode; without it, other modes' files are kept as if one might
    be configured again. Reads, never deletes."""
    try:
        names = sorted(os.listdir(directory))
    except OSError:
        return []
    installed_ed: dict[str, list[tuple[tuple[int, ...], str]]] = {}
    for sid in installed:
        parsed = parse_set_id(sid)
        if parsed is not None:
            installed_ed.setdefault(parsed[0], []).append((parsed[1], sid))

    # Not-installed artifacts, grouped by (family, mode), newest first.
    orphans: dict[tuple[str, str], list[tuple[tuple[int, ...], str, Path]]] = {}
    out: list[tuple[Path, str]] = []
    for name in names:
        if name.startswith("map-"):  # no one set's: :func:`.chart_map.tidy`
            continue
        suffix = next((s for s in (MESH_SUFFIX, READY_SUFFIX) if name.endswith(s)), None)
        if suffix is not None and not name.startswith("."):
            set_id = name[: -len(suffix)]
            if set_id not in installed:
                out.append((directory / name, f"chart set {set_id} is not installed"))
            continue
        art = parse_artifact_name(name)
        if art is None:
            continue
        set_id, art_mode = art
        if set_id in installed:
            continue
        parsed = parse_set_id(set_id)
        if parsed is None:
            out.append((directory / name, f"chart set {set_id} is not installed"))
            continue
        orphans.setdefault((parsed[0], art_mode), []).append((parsed[1], set_id, directory / name))

    for (family, art_mode), group in orphans.items():
        group.sort(reverse=True)
        successors = sorted(installed_ed.get(family, []), reverse=True)
        newest = successors[0] if successors else None
        rank = 0
        for edition, set_id, path in group:
            if newest is None or newest[0] <= edition:
                out.append((path, f"chart set {set_id} is not installed and no newer edition is"))
                continue
            if mode is not None and art_mode != mode:
                why = f"{newest[1]} replaced it and CATZOC {art_mode} is not the configured mode"
                out.append((path, why))
                continue
            rank += 1
            if rank > 1:
                out.append((path, f"a newer previous edition than {set_id} is kept instead"))
            else:
                succ_id = newest[1]
                succ_path = directory / f"{succ_id}{_MODE_SEP}{art_mode}{ARTIFACT_SUFFIX}"
                status = chartcore.mivnav_artifact_status(
                    succ_path, succ_id, installed[succ_id], key=key
                )
                if status["usable"]:
                    out.append((path, f"replaced by {succ_id}'s artifact"))
    return out


def collect_stale(
    directory: Path,
    installed: Mapping[str, int],
    key: bytes | None,
    lock: threading.Lock,
    mode: str | None = None,
) -> list[str]:
    """Delete :func:`stale_artifacts` and leftover temp files of builds or
    sealing runs that no longer run. Takes ``lock`` (the artifact lock)
    without waiting: while a build or the sealer holds it, nothing is
    deleted this time. Returns the names deleted."""
    if not stale_artifacts(directory, installed, key, mode) and not _leftovers(directory):
        return []
    if not lock.acquire(blocking=False):
        return []
    try:
        return collect_stale_locked(directory, installed, key, mode)
    finally:
        lock.release()


def _leftovers(directory: Path) -> list[str]:
    try:
        return [n for n in os.listdir(directory) if n.startswith(".") and ".tmp." in n]
    except OSError:
        return []


def collect_stale_locked(
    directory: Path, installed: Mapping[str, int], key: bytes | None, mode: str | None = None
) -> list[str]:
    """:func:`collect_stale` with the artifact lock already held."""
    deleted: list[str] = []
    for path, why in stale_artifacts(directory, installed, key, mode):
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
        chartcore.mivnav_artifact_cache_clear()
    return deleted
