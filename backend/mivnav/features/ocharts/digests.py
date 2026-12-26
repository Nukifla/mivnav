# SPDX-License-Identifier: GPL-2.0-only
"""Content digests of installed cells, so a chart update re-renders only what
it changed (see :mod:`.disk_tiles`'s "Carry-over").

Every edition of a set re-encrypts or re-stamps every file, so a cell has to be
decoded to learn whether it changed. That is 0.01-0.1 s a cell and only ever
done on a background thread; the results are kept, sealed, beside the tiles and
reused for as long as the file (name, size, mtime) stays the same.
"""

from __future__ import annotations

import hashlib
import logging
import threading
from collections.abc import Callable, Iterable
from concurrent.futures import ThreadPoolExecutor
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from .disk_tiles import DiskTileStore
    from .sets import CellInfo, OchartsSet

log = logging.getLogger(__name__)

#: Cells decoded at once. Each costs a decode's CPU and memory on a machine that may
#: be serving a request at the same time.
DIGEST_WORKERS = 2

#: Save after this many new digests, so a restart midway keeps most of them.
_SAVE_EVERY = 100

FILE = "digests.json"

Item = tuple["OchartsSet", "CellInfo"]


def file_key(cs: OchartsSet, cell: CellInfo) -> str | None:
    """What a digest is remembered under; None when the file is not there."""
    try:
        st = cell.path.stat()
    except OSError:
        return None
    key = f"{cs.id}/{cell.path.name}|{st.st_size}|{st.st_mtime_ns}"
    if cell.path.suffix.lower() == ".000":
        # An S-57 cell's content is its base file plus its .001… updates: a
        # new update must not reuse the old digest and carry stale tiles over.
        for upd in sorted(cell.path.parent.glob(f"{cell.path.stem}.[0-9][0-9][0-9]")):
            if upd.suffix != cell.path.suffix:
                try:
                    u = upd.stat()
                except OSError:
                    continue
                key += f"|{upd.suffix}:{u.st_size}:{u.st_mtime_ns}"
    return key


def cell_digest(decoded, coverage) -> str:
    """The decoded content, plus the *header's* coverage: selection reads that
    one, and it comes from other records than the decoded cell's own."""
    rings = coverage.rings_lonlat() if coverage is not None else None
    return hashlib.sha256(f"{decoded.content_digest}|{rings!r}".encode()).hexdigest()[:32]


class CellDigests:
    """Computes, remembers and persists the digests."""

    def __init__(self, disk: DiskTileStore, decode: Callable, salt: str) -> None:
        self._disk = disk
        self._decode = decode
        # What a digest also depends on besides the file: a decoder or S-52
        # change makes the remembered ones incomparable with new ones.
        self._salt = salt
        self._lock = threading.Lock()  # one computation at a time
        self._known: dict[str, str] | None = None

    def of(
        self,
        items: Iterable[Item],
        stop: Callable[[], bool] | None = None,
        workers: int = DIGEST_WORKERS,
    ) -> tuple[dict[str, str | None], bool]:
        """``(digest per file_key, finished)``. A cell that does not decode
        gets None (and is tried again next time); ``finished`` is False when
        ``stop`` ended it early."""
        with self._lock:
            known = self._load()
            out: dict[str, str | None] = {}
            todo: list[tuple[str, Item]] = []
            for cs, cell in items:
                key = file_key(cs, cell)
                if key is None:
                    continue
                out[key] = known.get(key)
                if out[key] is None:
                    todo.append((key, (cs, cell)))

            def one(entry: tuple[str, Item]) -> tuple[str, str | None, bool]:
                key, (cs, cell) = entry
                if stop is not None and stop():
                    return key, None, False
                try:
                    return key, cell_digest(self._decode(cs, cell), cell.coverage), True
                except Exception as e:  # noqa: BLE001 — unknown content counts as changed
                    log.warning("no content digest for %s (%s): %s", cell.name, cs.id, e)
                    return key, None, True

            finished = True
            unsaved = 0
            if todo:
                with ThreadPoolExecutor(max(1, workers), thread_name_prefix="ocharts-digest") as pool:
                    for key, digest, ran in pool.map(one, todo):
                        finished = finished and ran
                        out[key] = digest
                        if digest is not None:
                            known[key] = digest
                            unsaved += 1
                            if unsaved % _SAVE_EVERY == 0:
                                self._save(known)
            if finished and set(known) - set(out):
                # Files no longer installed. Their digests live on in the
                # manifests of the versions they were part of.
                for key in set(known) - set(out):
                    del known[key]
                unsaved += 1
            if unsaved:
                self._save(known)
            return out, finished

    def _load(self) -> dict[str, str]:
        if self._known is None:
            stored = self._disk.read_json(FILE) or {}
            self._known = dict(stored.get("cells", {})) if stored.get("salt") == self._salt else {}
        return self._known

    def _save(self, known: dict[str, str]) -> None:
        self._disk.write_json(FILE, {"salt": self._salt, "cells": known})
