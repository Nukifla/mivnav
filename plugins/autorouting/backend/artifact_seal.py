# SPDX-License-Identifier: GPL-2.0-only
"""At-rest encryption of the ``.mivnav`` routing artifacts — the machine
key, the policy of which artifact must be sealed, and the background job
that seals artifacts from before encryption.

A ``.mivnav`` holds every depth, hazard and coverage cell of a chart set:
for an o-charts set it is licensed chart data in another shape. So it
gets the posture of the host's disk tile cache
(``mivnav.features.ocharts.disk_tiles``, "Encrypted at rest, bound to the
machine"): sealed with a key derived from the machine's o-charts
fingerprint (``OchartsService.machine_key``, HKDF over the stable machine
identity with its own salt, ``"routing artifact"``), so a copied card is
unreadable anywhere else. The file format is chartcore's
(``chartcore/src/mivnav/sealed.rs``: 64 KiB XChaCha20-Poly1305 blocks,
read through a bounded block cache, never decrypted whole).

**Policy.** An artifact for a set with o-charts-encrypted cells is always
sealed: it is never built, read or listed as usable in plaintext, and
without the key (``oexserverd`` missing or failing) it is simply not used
— the route rebuilds the region from its own cells, as when no artifact
exists — and a build refuses. A set without encrypted cells
(freenauticalchart.net, CC0) is sealed whenever the key can be had and
built in plaintext only when it cannot: a boat with only free charts may
never have downloaded ``oexserverd``, and its artifact holds nothing to
protect. chartcore enforces the match: given a key it opens only a sealed
file, without one only a plaintext file.

A routing mesh (``.mesh.mivnav``, :mod:`.mesh_plan`) holds the same
licensed depths, uses the same container and goes by the same policy, key
and clean-up; so does what is kept beside it (``.ready.mivnav``, one boat's
water on that mesh). Everything here applies to all of them.

**Artifacts from before encryption** are sealed in place, in the
background (:class:`ArtifactSealer`), not rebuilt: a national rebuild
costs the Pi ~1 h and ~10 GB, sealing one read and one write of the file
(streaming, constant memory; one extra copy of disk while it runs). Until
it is sealed, a plaintext artifact is not used once the key is known. One
sealed under another machine's key is deleted, as the tile cache wipes.
"""

from __future__ import annotations

import logging
import os
import threading
import time
from pathlib import Path

import chartcore

log = logging.getLogger(__name__)

#: The HKDF purpose of the artifact key — its own salt, so it never equals
#: the tile cache's key.
ROUTING_KEY_PURPOSE = "routing artifact"

#: Between attempts to get the key after one failed. The route path asks
#: on every request; a missing ``oexserverd`` must not cost each one a
#: subprocess.
RETRY_S = 60.0

#: Held while anything writes, replaces or deletes a published artifact:
#: a build (:mod:`.artifact_build`) and the sealer below. Process-wide —
#: see ``artifact_build`` for why a per-runner lock is not enough.
ARTIFACT_LOCK = threading.Lock()

_PLAIN_MAGIC = b"MIVNAV01"
_SEALED_MAGIC = b"MIVNAVS1"


class ArtifactKeyring:
    """The machine key for artifacts, once known. Failures are retried at
    most every :data:`RETRY_S`; the error is kept for the reason text.

    ``source`` replaces how the key is obtained (tests): a callable taking
    the o-charts service. By default it is
    ``ocharts.machine_key("routing artifact")``."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._key: bytes | None = None
        self._error = "not asked yet"
        self._failed_at: float | None = None
        self.source = None

    def resolve(self, ocharts) -> bytes | None:
        """The key, asking for it if not known (and not failed recently)."""
        with self._lock:
            if self._key is not None:
                return self._key
            if self._failed_at is not None and time.monotonic() - self._failed_at < RETRY_S:
                return None
            try:
                key = (self.source or _machine_key)(ocharts)
                if not isinstance(key, bytes) or len(key) != 32:
                    raise ValueError("the machine key is not 32 bytes")
            except Exception as e:  # noqa: BLE001 — DaemonError, a missing binary offline, …
                self._error = str(e) or type(e).__name__
                if self._failed_at is None:
                    log.warning("routing artifacts: machine key unavailable: %s", self._error)
                self._failed_at = time.monotonic()
                return None
            self._key, self._failed_at, self._error = key, None, ""
            return key

    def cached(self) -> bytes | None:
        """The key if already known — never asks."""
        with self._lock:
            return self._key

    @property
    def error(self) -> str:
        with self._lock:
            return self._error

    def reset(self) -> None:
        with self._lock:
            self._key, self._failed_at, self._error = None, None, "not asked yet"


def _machine_key(ocharts) -> bytes:
    machine_key = getattr(ocharts, "machine_key", None)
    if machine_key is None:
        raise RuntimeError("this chart service cannot derive a machine key")
    return machine_key(ROUTING_KEY_PURPOSE)


KEYRING = ArtifactKeyring()


def set_is_licensed(ocharts, chart_set_id: str) -> bool:
    """Does this chart set hold o-charts-encrypted cells? Unknown counts
    as yes — the strict side of the policy."""
    try:
        cs = ocharts.sets().get(chart_set_id)
        licensed = getattr(ocharts, "licensed", None)
        if cs is None or licensed is None:
            return True
        return bool(licensed(cs))
    except Exception:  # noqa: BLE001 — a store hiccup must not open the plaintext path
        return True


def artifact_access(ocharts, chart_set_id: str, artifact_dir: Path | None = None):
    """``(key, reason_not_to)`` for reading or building this set's
    artifact: the key to pass to chartcore (``None``: plaintext), or a
    reason the artifact must not be used at all (an encrypted set and no
    key). Knowing the key also starts sealing any plaintext artifact in
    ``artifact_dir``, in the background."""
    key = KEYRING.resolve(ocharts)
    if key is not None:
        if artifact_dir is not None:
            SEALER.kick(artifact_dir, key, _installed(ocharts))
        return key, None
    if set_is_licensed(ocharts, chart_set_id):
        return None, (
            f"chart set {chart_set_id!r} holds o-charts-encrypted cells, so its .mivnav is "
            f"sealed with this machine's key, which is not available ({KEYRING.error})"
        )
    return None, None


def _installed(ocharts) -> dict[str, int] | None:
    """``{set id: sequence}`` of the installed sets, for the clean-up the
    sealer runs first; ``None`` when they cannot be listed (no clean-up)."""
    try:
        return {sid: cs.sequence for sid, cs in ocharts.sets().items()}
    except Exception:  # noqa: BLE001 — never delete on a store hiccup
        return None


def file_magic(path: Path) -> bytes:
    try:
        with open(path, "rb") as f:
            return f.read(8)
    except OSError:
        return b""


#: A directory's time only counts once it is this old: clocks tick coarsely.
_SETTLED_NS = 2_000_000_000


class ArtifactSealer:
    """Seals plaintext artifacts in place and deletes ones sealed under
    another key, in one background thread. :meth:`kick` (re)starts a scan
    of a directory; :meth:`scan` is the same work, synchronously. Given the
    installed sets, a scan first deletes the artifacts nothing can use any
    more (:func:`.artifact_editions.collect_stale`), so a superseded
    edition is not sealed only to be deleted. A directory where nothing was
    left to do is not scanned again before something in it changes: every
    route kicks, and there are hundreds of files."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._thread: threading.Thread | None = None
        self._pending: tuple[Path, bytes, dict[str, int] | None] | None = None
        #: What the last scan that left nothing to do was of.
        self._clean: tuple | None = None
        self._left = False
        #: (path, plaintext bytes, sealed bytes, seconds) per sealed file.
        self.sealed: list[tuple[str, int, int, float]] = []
        self.deleted: list[str] = []

    def kick(self, directory: Path, key: bytes, installed: dict[str, int] | None = None) -> None:
        state = self._state(directory, key, installed)
        with self._lock:
            if state is not None and state == self._clean:
                return
            self._pending = (directory, key, installed)
            if self._thread is not None and self._thread.is_alive():
                return
            self._thread = threading.Thread(
                target=self._run, name="mivnav-artifact-sealer", daemon=True
            )
            self._thread.start()

    @staticmethod
    def _state(directory: Path, key: bytes, installed: dict[str, int] | None) -> tuple | None:
        """Files here are only ever put in place whole, which shows in the
        directory's time. ``None``: that is too recent to tell a change after it."""
        try:
            changed = directory.stat().st_mtime_ns
        except OSError:
            return None
        if time.time_ns() - changed < _SETTLED_NS:
            return None
        return directory, key, installed, changed

    def wait(self, timeout: float | None = None) -> None:
        """Until the background scans are done (tests)."""
        thread = self._thread
        if thread is not None:
            thread.join(timeout)

    def _run(self) -> None:
        while True:
            with self._lock:
                job, self._pending = self._pending, None
                if job is None:
                    self._thread = None
                    return
            try:
                state, self._left = self._state(*job), False
                self.scan(*job)
                self._clean = None if self._left else state
            except Exception:  # noqa: BLE001 — the sealer must not die silently
                log.exception("routing artifacts: sealing scan failed")

    def scan(self, directory: Path, key: bytes, installed: dict[str, int] | None = None) -> None:
        if installed is not None:
            from .artifact_editions import collect_stale, stale_artifacts

            self.deleted.extend(collect_stale(directory, installed, key, ARTIFACT_LOCK))
            # Not while a build has the lock: the next kick retries.
            self._left |= bool(stale_artifacts(directory, installed, key))
        try:
            names = sorted(os.listdir(directory))
        except FileNotFoundError:
            return
        except OSError as e:
            self._left = True
            log.warning("routing artifacts: cannot list %s: %s", directory, e)
            return
        for name in names:
            path = directory / name
            if name.startswith("."):
                self._drop_leftover(path)
            elif name.endswith(".mivnav"):
                self._one(path, key)

    def _drop_leftover(self, path: Path) -> None:
        """A temp file of a killed build or sealing run (``.<name>.tmp.<pid>``
        / ``.<name>.seal.tmp.<pid>``) — maybe plaintext; nothing reads it.
        Under the lock, so not one a build in this process is writing."""
        if ".tmp." not in path.name:
            return
        with ARTIFACT_LOCK:
            try:
                path.unlink()
                log.info("routing artifacts: removed leftover %s", path.name)
            except FileNotFoundError:
                pass
            except OSError as e:
                self._left = True
                log.warning("routing artifacts: cannot remove %s: %s", path.name, e)

    def _one(self, path: Path, key: bytes) -> None:
        magic = file_magic(path)
        if magic == _PLAIN_MAGIC:
            with ARTIFACT_LOCK:
                if file_magic(path) != _PLAIN_MAGIC:
                    return
                t0 = time.monotonic()
                try:
                    plain, sealed = chartcore.mivnav_seal_artifact(path, key)
                except OSError as e:  # disk full, …: leave it, the next kick retries
                    self._left = True
                    log.warning("routing artifacts: could not seal %s: %s", path.name, e)
                    return
                except ValueError as e:
                    status = chartcore.mivnav_artifact_status(path, "", 0)
                    if status["kind"] == "unreadable":
                        # A damaged plaintext file: unusable, and nothing
                        # stays plaintext. Derived data — a build remakes it.
                        self._left |= not _delete(path, f"damaged plaintext artifact ({e})")
                        self.deleted.append(str(path))
                    else:
                        self._left = True
                        log.warning("routing artifacts: could not seal %s: %s", path.name, e)
                    return
                seconds = time.monotonic() - t0
                # Let go of a cached opening of the plaintext inode, so its
                # disk is freed now rather than on the next route.
                chartcore.mivnav_artifact_cache_clear()
            self.sealed.append((str(path), plain, sealed, seconds))
            log.info(
                "routing artifacts: sealed %s from before encryption (%d MB in %.1fs, %.0f MB/s)",
                path.name, plain >> 20, seconds, (plain / 1e6) / max(seconds, 1e-9),
            )
        elif magic == _SEALED_MAGIC:
            status = chartcore.mivnav_artifact_status(path, "", 0, key=key)
            if status["kind"] == "foreign":
                with ARTIFACT_LOCK:
                    status = chartcore.mivnav_artifact_status(path, "", 0, key=key)
                    if status["kind"] == "foreign":
                        self._left |= not _delete(path, "sealed under another machine's key")
                        chartcore.mivnav_artifact_cache_clear()
                        self.deleted.append(str(path))


def _delete(path: Path, why: str) -> bool:
    """``False``: it is still there."""
    try:
        path.unlink()
        log.warning("routing artifacts: deleted %s: %s", path.name, why)
    except FileNotFoundError:
        pass
    except OSError as e:
        log.warning("routing artifacts: cannot delete %s (%s): %s", path.name, why, e)
        return False
    return True


SEALER = ArtifactSealer()
