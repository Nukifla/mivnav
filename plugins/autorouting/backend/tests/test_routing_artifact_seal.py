# SPDX-License-Identifier: GPL-2.0-only
"""`.mivnav` artifacts at rest (`mivnav_plugin_autorouting.artifact_seal`):
sealed with the machine key, never plaintext for an o-charts set, a
plaintext one from before encryption sealed in place in the background,
one sealed on another machine deleted — through the real HTTP layer and
the real DE6OSTIM cell."""

from __future__ import annotations

import os
import shutil
import time
from pathlib import Path

import chartcore
import pytest
from fastapi.testclient import TestClient
from mivnav_plugin_autorouting.artifact_seal import KEYRING, SEALER, ArtifactSealer

from mivnav.api.app import app
from mivnav.api.charts import get_ocharts
from mivnav.api.deps import get_signalk
from mivnav.features.ocharts.service import OchartsService
from mivnav.signalk import SignalKService
from tests.conftest import REPO

_FNC_FIXTURE = REPO / "backend" / "data" / "fnc" / "DE6OSTIM.S57"
_SET_ID = "oeuSENC-DE6OSTIM"
_NORTH = {"lat": 53.9930, "lon": 11.3711}
_BASIN = {"lat": 53.992133, "lon": 11.37513}


@pytest.fixture
def ocharts(tmp_path: Path) -> OchartsService:
    set_dir = tmp_path / "ocharts" / _SET_ID
    set_dir.mkdir(parents=True)
    shutil.copy(_FNC_FIXTURE, set_dir / "DE6OSTIM.senc")
    (set_dir / "keys.xml").write_text(
        "<keyList><Chart><FileName>DE6OSTIM</FileName>"
        "<RInstallKey>fabricated</RInstallKey></Chart>"
        "<ChartInfo>DE6OSTIM Set</ChartInfo><Edition>2026/01-1</Edition></keyList>"
    )
    return OchartsService(
        sets_dir=tmp_path / "ocharts",
        daemon_dir=tmp_path / "daemon",
        work_dir=tmp_path / "work",
        warm_overview=False,
    )


@pytest.fixture
def client(ocharts: OchartsService, isolated_runtime, tmp_path: Path):
    signalk = SignalKService(None)
    app.dependency_overrides[get_ocharts] = lambda: ocharts
    app.dependency_overrides[get_signalk] = lambda: signalk
    previous = str(isolated_runtime.config.get().data_root)
    isolated_runtime.config.patch(
        {
            "data_root": str(tmp_path / "artifact-data"),
            "plugins": {"autorouting": {
                "artifact_catzoc_allowance_mode": "off",
                "lateral_margin_m": 0.0,
                "default_draft_m": 0.5,
            }},
        }
    )
    chartcore.mivnav_artifact_cache_clear()
    yield TestClient(app)
    chartcore.mivnav_artifact_cache_clear()
    isolated_runtime.config.patch(
        {
            "data_root": previous,
            "plugins": {"autorouting": {
                "lateral_margin_m": 30.0,
                "default_draft_m": 2.0,
            }},
        }
    )
    app.dependency_overrides.pop(get_ocharts, None)
    app.dependency_overrides.pop(get_signalk, None)
    signalk.close()


def _build(client: TestClient) -> dict:
    resp = client.post("/routing/mivnav/build", json={})
    assert resp.status_code == 200, resp.text
    deadline = time.monotonic() + 60.0
    while time.monotonic() < deadline:
        body = client.get("/routing/mivnav/build").json()
        if body["state"] in ("done", "error"):
            assert body["state"] == "done", body
            return body
        time.sleep(0.02)
    raise AssertionError("build never finished")


def _source(client: TestClient) -> dict:
    resp = client.post(
        "/routing/plan", json={"from": _NORTH, "to": _BASIN, "draft_m": 0.5, "debug": True}
    )
    assert resp.status_code == 200, resp.text
    return resp.json()["debug_legs"][0]["mivnav"]


def _listing(client: TestClient) -> dict:
    return client.get("/routing/mivnav/artifacts").json()["artifacts"][0]


def _no_key(_ocharts):
    raise RuntimeError("oexserverd binary missing")


def test_a_build_is_sealed_on_disk_and_read_through_the_key(client: TestClient) -> None:
    status = _build(client)
    assert status["sealed"] is True
    raw = Path(status["path"]).read_bytes()
    assert raw[:8] == b"MIVNAVS1"
    assert b"MIVNAV01" not in raw
    assert _source(client)["topology_source"] == "artifact"
    entry = _listing(client)
    assert entry["usable"] is True and entry["sealed"] is True


def test_a_plaintext_artifact_is_sealed_in_place_once_the_key_is_known(
    client: TestClient,
) -> None:
    # A free set (no encrypted cells) and no key: built in plaintext.
    KEYRING.reset()
    KEYRING.source = _no_key
    status = _build(client)
    assert status["sealed"] is False
    path = Path(status["path"])
    assert path.read_bytes()[:8] == b"MIVNAV01"
    assert _source(client)["topology_source"] == "artifact"

    # The key turns up: the next request seals the file in the background
    # (not used plaintext meanwhile), and from then on reads it sealed.
    KEYRING.reset()
    KEYRING.source = lambda _o: bytes(range(32))
    _source(client)
    SEALER.wait(60)
    assert path.read_bytes()[:8] == b"MIVNAVS1"
    assert [p for p, *_ in SEALER.sealed][-1] == str(path)
    assert not [p for p in path.parent.iterdir() if p.name.startswith(".")]
    assert _source(client)["topology_source"] == "artifact"
    assert _listing(client)["usable"] is True


def test_an_artifact_sealed_on_another_machine_is_deleted(client: TestClient) -> None:
    status = _build(client)
    path = Path(status["path"])
    KEYRING.reset()
    KEYRING.source = lambda _o: b"\x01" * 32  # another machine
    entry = _listing(client)
    assert entry["kind"] == "foreign", entry
    SEALER.wait(60)
    assert not path.exists()
    assert _listing(client)["kind"] == "missing"


def test_an_ocharts_set_without_the_key_is_never_built_or_read(
    client: TestClient, ocharts: OchartsService, monkeypatch
) -> None:
    status = _build(client)  # sealed, with the key
    monkeypatch.setattr(ocharts, "licensed", lambda cs: True)
    KEYRING.reset()
    KEYRING.source = _no_key

    resp = client.post("/routing/mivnav/build", json={})
    assert resp.status_code == 409 and "machine's key" in resp.text, resp.text
    d = _source(client)
    assert d["topology_source"] == "rebuilt"
    assert "not available" in (d["topology_fallback_reason"] or ""), d
    entry = _listing(client)
    assert entry["kind"] == "locked" and entry["usable"] is False, entry
    assert Path(status["path"]).exists(), "a missing key must not delete anything"


def test_a_legacy_plaintext_ocharts_artifact_is_not_used_without_the_key(
    client: TestClient, ocharts: OchartsService, monkeypatch
) -> None:
    KEYRING.reset()
    KEYRING.source = _no_key
    status = _build(client)  # free set, plaintext
    monkeypatch.setattr(ocharts, "licensed", lambda cs: True)  # ...now "encrypted"
    assert _source(client)["topology_source"] == "rebuilt"
    entry = _listing(client)
    assert entry["kind"] == "locked" and entry["usable"] is False, entry
    assert Path(status["path"]).read_bytes()[:8] == b"MIVNAV01"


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
    monkeypatch.setattr("mivnav_plugin_autorouting.artifact_seal._delete", lambda *_: False)
    assert (kick(), kick()) == (6, 7), "something is left to do"
