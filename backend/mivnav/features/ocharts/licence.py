# SPDX-License-Identifier: GPL-2.0-only
"""Startup o-charts licence check, and the disk tile cache's machine key.

On every start mivnav checks that this machine can still open each installed
encrypted set, by decoding its smallest few cells through oexserverd. That works
offline. ``valid_to`` is not consulted: an o-charts expiry ends the update period,
not the right to use the edition already installed.

Outcomes per set:

- ``ok``: a cell decoded.
- ``refused``: oexserverd refused (``DecryptError``, ``ExpiredError``) and nothing
  decoded. The set is taken out of the union tiles
  (:meth:`OchartsService.set_refused`) and every stored tile it reaches is deleted.
  If it decodes on a later start it comes back as an added set.
- ``unknown``: oexserverd did not answer. Nothing is decided: the disk store stays
  locked (RAM-only serving) and the check retries.
- ``unchecked``: every probed cell failed for some other reason (a corrupt file).
  Not evidence about the licence; treated as not refused.

On a different machine :meth:`DiskTileStore.unlock` wipes the stored tiles.
"""

from __future__ import annotations

import logging
import re
import threading
import time
from collections.abc import Callable, Collection
from pathlib import Path
from typing import TYPE_CHECKING

import chartcore
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

from .sets import cell_files

if TYPE_CHECKING:
    from .service import OchartsService
    from .sets import OchartsSet

log = logging.getLogger(__name__)

#: Cells tried per set, smallest first: one is enough when it decodes; a
#: few more keep one corrupt file from deciding anything.
PROBE_CELLS = 3

#: Between attempts while the fingerprint or oexserverd is unavailable.
RETRY_S = 60.0


_FPR_STAMP = re.compile(r"_(\d+)\.fpr$")
_FPR_MAC = re.compile(r'<NET\b[^>]*\bMAC="([0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){5})"')
_FPR_UUID = re.compile(r'<UUID\b[^>]*\bI1="([^"]+)"')


def plugged_in_macs(net: Path = Path("/sys/class/net")) -> frozenset[str]:
    """The addresses of the network adapters that can be unplugged (USB, a
    Thunderbolt dock). An address a built-in adapter has too is not one of them:
    some docks take over the computer's own.
    """
    plugged: set[str] = set()
    built_in: set[str] = set()
    try:
        adapters = list(net.iterdir())
    except OSError:
        return frozenset()
    for adapter in adapters:
        try:
            mac = (adapter / "address").read_text().strip().lower()
            device = (adapter / "device").resolve(strict=True)
        except OSError:
            continue  # virtual, or gone just now
        (plugged if _unpluggable(device) else built_in).add(mac)
    return frozenset(plugged - built_in)


def _unpluggable(device: Path) -> bool:
    """Is this sysfs device on USB, or behind a port the kernel calls removable?"""
    if any(re.fullmatch(r"usb\d+", part) for part in device.parts):
        return True
    for d in (device, *device.parents):
        try:
            if (d / "removable").read_text().strip() == "removable":
                return True
        except OSError:
            continue
    return False


def machine_identity(fpr_name: str, fpr_hex: str, plugged_in: Collection[str] = ()) -> str:
    """The disk key's input: only the stable hardware part of the ``oexserverd -g``
    fingerprint, which otherwise differs per call. Addresses in ``plugged_in``
    (:func:`plugged_in_macs`) are left out: unplugging an adapter must not look like
    another machine. ValueError when it does not read as expected: the caller then
    keeps the store locked rather than wiping it under a bad key.
    """
    stamp = _FPR_STAMP.search(fpr_name)
    if stamp is None:
        raise ValueError(f"no time stamp in fingerprint name {fpr_name!r}")
    pad = stamp.group(1).encode()
    raw = bytes.fromhex(fpr_hex)
    try:
        text = bytes(b ^ pad[i % len(pad)] for i, b in enumerate(raw)).decode("ascii")
    except UnicodeDecodeError:
        raise ValueError("fingerprint does not decode to text") from None
    uuid = _FPR_UUID.search(text)
    if uuid is None:
        raise ValueError("fingerprint has no UUID")
    macs = sorted(
        {
            m.lower()
            for m in _FPR_MAC.findall(text)
            if not int(m[:2], 16) & 0x02 and m.strip("0:")  # universal, not 00:…
            and m.lower() not in plugged_in
        }
    )
    return "uuid=" + uuid.group(1).lower() + ";mac=" + ",".join(macs)


#: :func:`disk_key`'s default purpose, the disk tile cache's. Changing the string
#: changes the key and drops every stored tile.
TILE_CACHE_PURPOSE = "disk tile cache"


def key_for_identity(identity: str, purpose: str = TILE_CACHE_PURPOSE) -> bytes:
    """The 32-byte machine key for one ``purpose``, from a :func:`machine_identity`.
    Two purposes never share a key.
    """
    return HKDF(
        algorithm=hashes.SHA256(),
        length=32,
        salt=b"mivnav " + purpose.encode(),
        info=b"chacha20-poly1305 v1",
    ).derive(identity.encode())


def disk_key(fpr_name: str, fpr_hex: str, purpose: str = TILE_CACHE_PURPOSE) -> bytes:
    """The disk cache key for this machine — see :func:`machine_identity`
    and :func:`key_for_identity`."""
    return key_for_identity(machine_identity(fpr_name, fpr_hex), purpose)


def probe_set(service: OchartsService, cs: OchartsSet) -> tuple[str, str]:
    """(outcome, detail) for one set — see the module docs. ``none`` for a
    set without encrypted cells (freenauticalchart.net: nothing to license)."""
    try:
        paths = [p for p in cell_files(cs.directory) if service._needs_daemon(p)]
    except OSError as e:
        return "unknown", f"cannot list the set: {e}"
    if not paths:
        return "none", ""
    paths.sort(key=lambda p: (_size(p), p.name))
    refused = ""
    other = ""
    for path in paths[:PROBE_CELLS]:
        try:
            service.open_cell(path, cs.info.key_for(path))
        except (chartcore.DecryptError, chartcore.ExpiredError) as e:
            refused = refused or f"{path.name}: {e}"
            continue
        except chartcore.DaemonError as e:
            return "unknown", f"oexserverd: {e}"
        except RuntimeError as e:  # DaemonUnavailable, and kin
            return "unknown", str(e)
        except Exception as e:  # noqa: BLE001 — a corrupt cell says nothing about the licence
            other = other or f"{path.name}: {e}"
            continue
        return "ok", path.name
    if refused:
        return "refused", refused
    return "unchecked", other


def _size(path) -> int:
    try:
        return path.stat().st_size
    except OSError:
        return 1 << 62


class LicenceCheck:
    """Runs once per service: get the key, unlock the disk store, probe
    every set, drop what is refused, open the store. Retries only while
    the outcome is undecidable."""

    def __init__(
        self,
        service: OchartsService,
        key_source: Callable[[], bytes],
        retry_s: float = RETRY_S,
    ) -> None:
        self._service = service
        self._key_source = key_source
        self._retry_s = retry_s
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self._lock = threading.Lock()
        self._status: dict = {"state": "pending", "sets": {}, "error": "", "checked_at": None}

    def start(self) -> None:
        if self._thread is None:
            self._thread = threading.Thread(target=self._run, name="ocharts-licence", daemon=True)
            self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        thread = self._thread
        if thread is not None and thread is not threading.current_thread():
            thread.join(timeout=10)

    def wait(self, timeout: float | None = None) -> bool:
        """Block until the check is decided (tests)."""
        thread = self._thread
        if thread is not None:
            thread.join(timeout)
        return self.status()["state"] in ("ok", "refused")

    def status(self) -> dict:
        with self._lock:
            return {**self._status, "sets": dict(self._status["sets"])}

    def _set(self, **fields) -> None:
        with self._lock:
            self._status.update(fields)

    def _run(self) -> None:
        while not self._stop.is_set():
            try:
                if self.run_once():
                    return
            except Exception as e:  # noqa: BLE001 — the check must not die silently
                log.exception("o-charts licence check failed")
                self._set(state="retrying", error=str(e))
            if self._stop.wait(self._retry_s):
                return

    def run_once(self) -> bool:
        """One attempt. True once decided (whatever the verdict)."""
        svc = self._service
        disk = svc.disk_tiles
        self._set(state="checking")
        try:
            key = self._key_source()
        except Exception as e:  # noqa: BLE001 — DaemonError, a missing binary offline, …
            reason = f"machine fingerprint unavailable: {e}"
            disk.locked_reason = reason
            self._set(state="retrying", error=reason)
            log.warning("disk tile cache stays locked: %s", reason)
            return False
        disk.unlock(key)  # wipes a foreign or pre-encryption cache first

        results: dict[str, dict] = {}
        for cs in sorted(svc.sets().values(), key=lambda c: c.id):
            if self._stop.is_set():
                return True
            outcome, detail = probe_set(svc, cs)
            results[cs.id] = {"outcome": outcome, "detail": detail, "sequence": cs.sequence}
        self._set(sets=results)
        unknown = [sid for sid, r in results.items() if r["outcome"] == "unknown"]
        if unknown:
            reason = "could not check the licence of " + ", ".join(
                f"{sid} ({results[sid]['detail']})" for sid in unknown
            )
            disk.locked_reason = reason
            self._set(state="retrying", error=reason)
            log.warning("disk tile cache stays locked: %s", reason)
            return False

        refused = {(sid, r["sequence"]) for sid, r in results.items() if r["outcome"] == "refused"}
        for sid, _seq in sorted(refused):
            log.warning(
                "o-charts licence: this machine cannot decrypt set %s (%s); "
                "deleting its stored tiles and leaving it out of the charts",
                sid, results[sid]["detail"],
            )
        svc.set_refused(frozenset(refused))
        # Move to the version without the refused sets and delete the rest, without
        # waiting for the pre-render (it may be switched off). Compare the cells
        # only if there are tiles to save by it: that can take a minute, and nothing
        # is served from disk until this is done. Otherwise the warmer completes the
        # manifest.
        version, manifest = svc.disk_manifest(digests=False)
        if disk.read_manifest(version) is None:
            if disk.sources(version, manifest["base"]):
                version, manifest = svc.disk_manifest(stop=self._stop.is_set)
                if self._stop.is_set():
                    return True
            disk.carry_over(version, manifest, self._stop.is_set)
            if self._stop.is_set():
                return True
            disk.write_manifest(version, manifest)
        # A refused set's tiles must go now; otherwise keep the sources.
        disk.prune(version, retain=not refused)
        disk.mark_ready()
        self._set(
            state="refused" if refused else "ok",
            error="",
            checked_at=time.time(),
        )
        log.info(
            "o-charts licence check: %d set(s) ok, %d refused; disk tile cache open",
            sum(1 for r in results.values() if r["outcome"] == "ok"),
            len(refused),
        )
        return True
