# SPDX-License-Identifier: GPL-2.0-only
"""The background sealing of the routing map's files
(`mivnav.features.routing.artifact_seal`). What is sealed, and what is not read without
the key, is in `test_routing_mesh.py`."""

from __future__ import annotations

import os
import time
from pathlib import Path

from mivnav.features.routing.artifact_seal import ArtifactSealer


def test_an_unchanged_directory_is_scanned_only_once(tmp_path: Path, monkeypatch) -> None:
    sealer, key, scans = ArtifactSealer(), bytes(32), []
    scan = sealer.scan
    monkeypatch.setattr(sealer, "scan", lambda *job: (scans.append(job), scan(*job)))

    def kick(key: bytes = key, installed: dict[str, int] | None = None) -> int:
        sealer.kick(tmp_path, key, installed)
        sealer.wait(10)
        return len(scans)

    def settled(ago_s: float) -> None:
        os.utime(tmp_path, (time.time() - ago_s,) * 2)

    assert (kick(), kick()) == (1, 2), "changed a moment ago: that may not be all"
    settled(100)
    assert (kick(), kick()) == (3, 3)
    assert kick(installed={"A": 1}) == 4
    assert kick(b"\x01" * 32) == 5
    (tmp_path / "damaged.mivnav").write_bytes(b"MIVNAV01")
    settled(50)
    monkeypatch.setattr("mivnav.features.routing.artifact_seal._delete", lambda *_: False)
    assert (kick(), kick()) == (6, 7), "something is left to do"
