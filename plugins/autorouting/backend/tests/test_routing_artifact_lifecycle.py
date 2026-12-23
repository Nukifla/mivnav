# SPDX-License-Identifier: GPL-2.0-only
"""The `.mivnav` lifecycle on the boat: the build in a child process under
memory checks, the previous edition's artifact guiding routes until the
current one is built, the clean-up of artifacts nothing can use, and the
idle-time auto-build — through the real HTTP layer, the real build child
and the real DE6OSTIM cell."""

from __future__ import annotations

import json
import logging
import os
import shutil
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import cast

import chartcore
import pytest
from fastapi.testclient import TestClient
from mivnav_plugin_autorouting import artifact_build, memguard
from mivnav_plugin_autorouting.artifact_editions import (
    parse_artifact_name,
    parse_set_id,
    stale_artifacts,
)
from mivnav_plugin_autorouting.autobuild import AutoBuilder
from mivnav_plugin_autorouting.memguard import MemorySnapshot
from mivnav_plugin_autorouting.runtime import RoutingRuntime

from mivnav.api.app import app
from mivnav.api.charts import get_ocharts
from mivnav.api.deps import get_signalk
from mivnav.features.ocharts.service import OchartsService
from mivnav.signalk import SignalKService
from tests.conftest import REPO

_FNC_FIXTURE = REPO / "backend" / "data" / "fnc" / "DE6OSTIM.S57"
_CURRENT = "oeuSENC-DE6OSTIM-2026-1-47-base"
_PREVIOUS = "oeuSENC-DE6OSTIM-2026-1-46-base"
_NORTH = {"lat": 53.9930, "lon": 11.3711}
_BASIN = {"lat": 53.992133, "lon": 11.37513}
_PLENTY = MemorySnapshot(64 << 30, None)
TEST_ARTIFACT_KEY = bytes(range(32))  # conftest's


@pytest.fixture
def ocharts(tmp_path: Path) -> OchartsService:
    set_dir = tmp_path / "ocharts" / _CURRENT
    set_dir.mkdir(parents=True)
    shutil.copy(_FNC_FIXTURE, set_dir / "DE6OSTIM.senc")
    (set_dir / "keys.xml").write_text(
        "<keyList><Chart><FileName>DE6OSTIM</FileName>"
        "<RInstallKey>fabricated</RInstallKey></Chart>"
        "<ChartInfo>DE6OSTIM Set</ChartInfo><Edition>2026/1-47</Edition></keyList>"
    )
    return OchartsService(
        sets_dir=tmp_path / "ocharts",
        daemon_dir=tmp_path / "daemon",
        work_dir=tmp_path / "work",
        warm_overview=False,
    )


@pytest.fixture
def routing(isolated_runtime) -> RoutingRuntime:
    return cast(RoutingRuntime, isolated_runtime.feature("routing"))


@pytest.fixture
def client(ocharts: OchartsService, isolated_runtime, routing, tmp_path: Path):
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
    runner = routing.artifact_build_runner()
    runner.memory = lambda: _PLENTY
    chartcore.mivnav_artifact_cache_clear()
    yield TestClient(app)
    runner.memory = memguard.snapshot
    chartcore.mivnav_artifact_cache_clear()
    isolated_runtime.config.patch(
        {
            "data_root": previous,
            "plugins": {"autorouting": {
                "lateral_margin_m": 30.0,
                "default_draft_m": 2.0,
                "artifact_previous_edition_fallback": True,
                "artifact_auto_build": False,
            }},
        }
    )
    app.dependency_overrides.pop(get_ocharts, None)
    app.dependency_overrides.pop(get_signalk, None)
    signalk.close()


def _artifact_dir(tmp_path: Path) -> Path:
    return tmp_path / "artifact-data" / "routing" / "mivnav"


def _bake_previous_edition(tmp_path: Path, set_id: str = _PREVIOUS) -> Path:
    """An older edition's artifact, as the build would have left it: named
    and stamped with the OLD set id and a sequence no installed set has."""
    directory = _artifact_dir(tmp_path)
    directory.mkdir(parents=True, exist_ok=True)
    path = directory / f"{set_id}.catzoc-off.mivnav"
    cell = chartcore.Cell.open(str(_senc_copy(tmp_path)))
    chartcore.mivnav_build_artifact(
        path, set_id, 777, [cell], catzoc_allowance_mode="off", key=TEST_ARTIFACT_KEY
    )
    return path


def _senc_copy(tmp_path: Path) -> Path:
    """The fixture under the extension chartcore reads it by (as a set
    holds it)."""
    path = tmp_path / "fixture" / "DE6OSTIM.senc"
    if not path.exists():
        path.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy(_FNC_FIXTURE, path)
    return path


def _wait(client: TestClient, timeout: float = 60.0) -> dict:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        body = client.get("/routing/mivnav/build").json()
        if body["state"] in ("done", "error"):
            return body
        time.sleep(0.02)
    raise AssertionError("build never finished")


def _build(client: TestClient) -> dict:
    resp = client.post("/routing/mivnav/build", json={})
    assert resp.status_code == 200, resp.text
    return _wait(client)


def _plan(client: TestClient) -> dict:
    resp = client.post(
        "/routing/plan", json={"from": _NORTH, "to": _BASIN, "draft_m": 0.5, "debug": True}
    )
    assert resp.status_code == 200, resp.text
    return resp.json()


def _listing(client: TestClient) -> dict:
    return client.get("/routing/mivnav/artifacts").json()


# -- set ids and editions ----------------------------------------------------


def test_set_ids_split_into_family_and_edition() -> None:
    assert parse_set_id("oeuSENC-DK-2026-1-46-base") == ("oeuSENC-DK-#-base", (2026, 1, 46))
    assert parse_set_id("oeuSENC-DK-2026-1-47-base")[1] > parse_set_id(
        "oeuSENC-DK-2026-1-46-base"
    )[1]
    assert parse_set_id("fnc-de-2026-11-22") == ("fnc-de-#", (2026, 11, 22))
    assert parse_set_id("oeuSENC-DE6OSTIM") is None
    assert parse_set_id("2026-1-1") is None
    assert parse_artifact_name("oeuSENC-DK-2026-1-46-base.catzoc-off.mivnav") == (
        "oeuSENC-DK-2026-1-46-base",
        "off",
    )
    assert parse_artifact_name(".x.catzoc-off.mivnav.tmp.12") is None


def test_stale_artifacts_keep_only_what_a_set_can_still_use(tmp_path: Path) -> None:
    names = {
        "oeuSENC-XX-2026-1-40-base.catzoc-off.mivnav": "gone, no successor",
        "oeuSENC-DK-2026-1-45-base.catzoc-off.mivnav": "older than the fallback",
        "oeuSENC-DK-2026-1-46-base.catzoc-off.mivnav": None,  # the fallback for 1-47
        "oeuSENC-DK-2026-1-46-base.catzoc-full.mivnav": None,  # same, other mode
        "oeuSENC-DK-2026-1-48-base.catzoc-off.mivnav": "newer than installed",
        "fnc-de-2026-11-22.catzoc-off.mivnav": None,
        "hand-made.catzoc-off.mivnav": "not installed, no edition",
        "oeuSENC-NO-2026-1-44-base.catzoc-off.mivnav": None,  # installed
    }
    for name in names:
        (tmp_path / name).write_bytes(b"x")
    installed = {
        "oeuSENC-DK-2026-1-47-base": 1,
        "fnc-de-2026-11-29": 2,
        "oeuSENC-NO-2026-1-44-base": 3,
    }
    stale = {p.name for p, _why in stale_artifacts(tmp_path, installed, None)}
    assert stale == {n for n, why in names.items() if why}, stale


def test_superseded_artifacts_of_another_catzoc_mode_are_deleted(tmp_path: Path) -> None:
    """The Pi's ``...-1-45-base.catzoc-full.mivnav``: superseded, built
    under a mode routes do not read. Given the configured mode it goes;
    the newest previous edition in the configured mode stays as the
    fallback while the current edition has none."""
    names = {
        "oeuSENC-DK-2026-1-45-base.catzoc-full.mivnav": "other mode, superseded",
        "oeuSENC-DK-2026-1-46-base.catzoc-full.mivnav": "other mode, superseded",
        "oeuSENC-DK-2026-1-46-base.catzoc-off.mivnav": None,  # the fallback
        "oeuSENC-DK-2026-1-45-base.catzoc-off.mivnav": "older than the fallback",
        "oeuSENC-DK-2026-1-47-base.catzoc-full.mivnav": None,  # installed set
        "oeuSENC-DK-2026-1-48-base.catzoc-full.mivnav": "newer than installed",
    }
    for name in names:
        (tmp_path / name).write_bytes(b"x")
    installed = {"oeuSENC-DK-2026-1-47-base": 1}
    stale = {p.name for p, _why in stale_artifacts(tmp_path, installed, None, "off")}
    assert stale == {n for n, why in names.items() if why}, stale
    # Without the configured mode, other modes' previous editions stay.
    stale = {p.name for p, _why in stale_artifacts(tmp_path, installed, None)}
    assert "oeuSENC-DK-2026-1-46-base.catzoc-full.mivnav" not in stale


# -- the pre-flight ----------------------------------------------------------------


class _Set:
    def __init__(self, set_id: str, cells: list) -> None:
        self.id = set_id
        self.cells = cells


def test_the_pi_preflight_now_allows_a_dk_sized_build(tmp_path: Path) -> None:
    """The Pi on 2026-11-30: cgroup MemoryHigh 5.5 GB with ~3 GB in use,
    DK's 1-46 artifact 4.95 GB on disk. The old in-memory estimate was
    10.8 GB and refused; the bounded build fits with a budget."""
    directory = tmp_path / "routing" / "mivnav"
    directory.mkdir(parents=True)
    old = directory / "oeuSENC-DK-2026-1-46-base.catzoc-off.mivnav"
    with old.open("wb") as f:
        f.truncate(4_952_666_952)  # sparse
    cells = tmp_path / "cells"
    cells.mkdir()
    cell = cells / "DK.oesu"
    with cell.open("wb") as f:
        f.truncate(142 << 20)
    cs = _Set("oeuSENC-DK-2026-1-47-base", [type("C", (), {"path": cell, "scale": 12_000})()])
    estimate = artifact_build.estimate_build(cs, tmp_path, "off", threads=4)
    assert estimate.grid_cells == 4_952_666_952 // 5
    assert "1-46-base's artifact" in estimate.basis

    pi = MemorySnapshot(3 << 30, (5632 << 20) - (3 << 30), "system.slice/mivnav.service")
    plan = artifact_build.plan_memory(estimate, pi, memguard.RESERVE_DEFAULT_BYTES)
    assert plan.refusal is None, plan
    assert artifact_build.BUDGET_MIN_BYTES <= plan.budget <= artifact_build.BUDGET_MAX_BYTES
    assert plan.peak_bytes + plan.reserve <= pi.available
    assert plan.peak_bytes < 2 << 30, plan  # vs 10.8 GB in memory

    # The headroom the Pi actually had at the refusal (2270 MB): still fits.
    tight = MemorySnapshot(3 << 30, 2270 << 20, "system.slice/mivnav.service")
    assert artifact_build.plan_memory(estimate, tight, 1 << 30).refusal is None
    # Below the floor budget it refuses, saying why.
    starved = MemorySnapshot(3 << 30, 1200 << 20, "system.slice/mivnav.service")
    refused = artifact_build.plan_memory(estimate, starved, 1 << 30)
    assert refused.budget is None and "does not fit" in (refused.refusal or "")
    # After the decode the cells are resident: only the build's own share.
    after = artifact_build.plan_memory(estimate, tight, 1 << 30, decoded_resident=True)
    assert after.budget is not None and after.peak_bytes < plan.peak_bytes


def test_the_preflight_checks_scratch_disk(tmp_path: Path, monkeypatch) -> None:
    estimate = artifact_build.BuildEstimate(1_000_000_000, 0, 0, "test")
    assert estimate.disk_bytes == 11_000_000_000  # 6 B spill + 5 B artifact per cell
    monkeypatch.setattr(memguard, "disk_free", lambda _p: 5_000_000_000)
    free, why = artifact_build.disk_refusal(tmp_path / "routing" / "mivnav", estimate)
    assert free == 5_000_000_000 and why is not None and "of disk" in why
    monkeypatch.setattr(memguard, "disk_free", lambda _p: 20_000_000_000)
    assert artifact_build.disk_refusal(tmp_path, estimate)[1] is None


def test_a_build_without_disk_is_refused_up_front(
    client: TestClient, monkeypatch, tmp_path: Path
) -> None:
    monkeypatch.setattr(memguard, "disk_free", lambda _p: 1 << 20)
    resp = client.post("/routing/mivnav/build", json={})
    assert resp.status_code == 409, resp.text
    assert "of disk" in resp.json()["detail"]


def test_the_server_reserve_follows_measured_route_growth() -> None:
    reserve = memguard.ServerReserve()
    assert reserve.bytes() == memguard.RESERVE_DEFAULT_BYTES
    reserve.note_route(600 << 20, 700 << 20)
    assert reserve.bytes() == memguard.RESERVE_MIN_BYTES
    reserve.note_route(620 << 20, 2950 << 20)  # a topology rebuild on the Pi
    assert reserve.bytes() == memguard.RESERVE_MAX_BYTES
    for _ in range(memguard.RESERVE_WINDOW):
        reserve.note_route(1 << 30, (1 << 30) + (800 << 20))
    assert reserve.bytes() == 800 << 20
    reserve.note_route(None, 1)
    assert reserve.bytes() == 800 << 20


# -- previous-edition fallback and clean-up, over HTTP --------------------------


def test_the_previous_edition_guides_routes_until_the_current_one_is_built(
    client: TestClient, tmp_path: Path
) -> None:
    old = _bake_previous_edition(tmp_path)

    body = _plan(client)
    assert body["previous_edition_topology"] == _PREVIOUS, body
    assert any("previous chart edition" in w for w in body["warnings"]), body["warnings"]
    assert body["debug_legs"][0]["mivnav"]["topology_source"] == "artifact"
    entry = _listing(client)["artifacts"][0]
    assert entry["kind"] == "missing"
    assert entry["previous_edition"]["chart_set_id"] == _PREVIOUS

    status = _build(client)
    assert status["state"] == "done", status
    assert status["superseded"] == [old.name], status
    assert not old.exists()
    assert status["memory_budget_bytes"] >= artifact_build.BUDGET_MIN_BYTES, status
    assert status["estimated_disk_bytes"] > 0 and status["disk_free_bytes"] > 0, status
    body = _plan(client)
    assert body["previous_edition_topology"] is None
    assert not any("previous chart edition" in w for w in body["warnings"])
    assert body["debug_legs"][0]["mivnav"]["topology_source"] == "artifact"


def test_the_fallback_can_be_turned_off(
    client: TestClient, tmp_path: Path, isolated_runtime
) -> None:
    _bake_previous_edition(tmp_path)
    isolated_runtime.config.patch(
        {"plugins": {"autorouting": {"artifact_previous_edition_fallback": False}}}
    )
    body = _plan(client)
    assert body["previous_edition_topology"] is None
    assert body["debug_legs"][0]["mivnav"]["topology_source"] == "rebuilt"


def test_an_artifact_for_a_removed_set_without_successor_is_deleted(
    client: TestClient, tmp_path: Path
) -> None:
    gone = _bake_previous_edition(tmp_path, "oeuSENC-GONE-2026-1-3-base")
    keep = _bake_previous_edition(tmp_path)
    _listing(client)  # the key is known: the sealer's scan cleans up first
    from mivnav_plugin_autorouting.artifact_seal import SEALER

    SEALER.wait(60)
    assert not gone.exists()
    assert keep.exists(), "the current set's fallback must stay until replaced"


# -- the build child -----------------------------------------------------------


def test_a_build_that_does_not_fit_is_refused_up_front(
    client: TestClient, routing: RoutingRuntime, tmp_path: Path
) -> None:
    routing.artifact_build_runner().memory = lambda: MemorySnapshot(2 << 30, 1 << 30, "x.service")
    resp = client.post("/routing/mivnav/build", json={})
    assert resp.status_code == 409, resp.text
    detail = resp.json()["detail"]
    assert "does not fit" in detail and "cgroup x.service headroom" in detail, detail
    assert not _artifact_dir(tmp_path).exists()


def test_the_watchdog_kills_the_build_when_memory_runs_low(
    client: TestClient, routing: RoutingRuntime, tmp_path: Path, monkeypatch
) -> None:
    monkeypatch.setattr(artifact_build, "WATCHDOG_INTERVAL_S", 0.005)

    def memory() -> MemorySnapshot:
        if threading.current_thread().name == "mivnav-build-watchdog":
            return MemorySnapshot(100 << 20, None)
        return _PLENTY

    routing.artifact_build_runner().memory = memory
    status = _build(client)
    assert status["state"] == "error", status
    assert status["error"].startswith("stopped: memory"), status
    assert status["child_pid"] > 0
    assert not os.path.exists(f"/proc/{status['child_pid']}/status") or _zombie_or_gone(
        status["child_pid"]
    )
    directory = _artifact_dir(tmp_path)
    assert not directory.exists() or not list(directory.iterdir())


def _zombie_or_gone(pid: int) -> bool:
    try:
        return "State:\tZ" in Path(f"/proc/{pid}/status").read_text()
    except OSError:
        return True


def test_cancel_kills_the_build_process(
    client: TestClient, routing: RoutingRuntime, tmp_path: Path, monkeypatch
) -> None:
    runner = routing.artifact_build_runner()
    original = artifact_build.MivnavBuildRunner._go_or_refuse

    def cancel_then_go(self, child, *args):
        self.cancel()
        child.wait(timeout=10)
        return original(self, child, *args)

    monkeypatch.setattr(artifact_build.MivnavBuildRunner, "_go_or_refuse", cancel_then_go)
    status = _build(client)
    assert status["state"] == "error" and status["error"] == "cancelled", status
    assert _zombie_or_gone(status["child_pid"])
    assert not (_artifact_dir(tmp_path) / f"{_CURRENT}.catzoc-off.mivnav").exists()
    assert not runner.busy()


def test_the_build_process_offers_itself_to_the_oom_killer(tmp_path: Path) -> None:
    """Run the child by hand up to its "go" handshake and look at it."""
    cell = _senc_copy(tmp_path)
    out = tmp_path / "out"
    child = subprocess.Popen(
        [sys.executable, "-I", str(artifact_build._CHILD)],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    job = {
        "set_id": "x",
        "sequence": 1,
        "mode": "off",
        "out_path": str(out / "x.catzoc-off.mivnav"),
        "key_hex": None,
        "cells": [{"path": str(cell), "key": "", "name": cell.name}],
        "daemon_exe": None,
        "work_dir": None,
        "s52_path": None,
    }
    try:
        child.stdin.write(json.dumps(job) + "\n")
        child.stdin.flush()
        events = []
        for line in child.stdout:
            events.append(json.loads(line))
            if events[-1]["ev"] == "estimate":
                break
        assert [e["ev"] for e in events][-2:] == ["decoded", "estimate"], events
        assert events[-2]["cells"] == 1 and events[-2]["failed"] == []
        assert Path(f"/proc/{child.pid}/oom_score_adj").read_text().strip() == "1000"
        child.stdin.write("stop\n")
        child.stdin.flush()
        assert child.wait(timeout=30) == 4
    finally:
        child.kill()
        child.wait()
    assert not out.exists()


# -- memory readings -------------------------------------------------------------


def test_memory_snapshot_reads_meminfo_and_the_tightest_cgroup_limit(tmp_path: Path) -> None:
    proc = tmp_path / "proc"
    (proc / "self").mkdir(parents=True)
    (proc / "meminfo").write_text("MemTotal: 8000000 kB\nMemAvailable:    2000000 kB\n")
    (proc / "self" / "cgroup").write_text("0::/system.slice/mivnav.service\n")
    root = tmp_path / "cg"
    svc = root / "system.slice" / "mivnav.service"
    svc.mkdir(parents=True)
    (svc / "memory.current").write_text(str(3 << 30))
    (svc / "memory.max").write_text(str(6 << 30))
    (svc / "memory.high").write_text(str(5 << 30))
    (root / "system.slice" / "memory.current").write_text(str(4 << 30))
    (root / "system.slice" / "memory.max").write_text("max")
    snap = memguard.snapshot(proc, root)
    assert snap.mem_available == 2000000 * 1024
    assert snap.cgroup_headroom == 2 << 30
    # Page cache is given back when needed; what is still to be written is not.
    (svc / "memory.stat").write_text(
        f"anon {1 << 30}\ninactive_file {900 << 20}\nactive_file {100 << 20}\n"
        f"file_dirty {60 << 20}\nfile_writeback {40 << 20}\nslab_reclaimable {200 << 20}\n"
    )
    assert memguard.snapshot(proc, root).cgroup_headroom == (2 << 30) + (1000 << 20)
    assert snap.cgroup == "system.slice/mivnav.service"
    assert snap.available == 2000000 * 1024  # the smaller of the two

    (proc / "self" / "cgroup").write_text("0::/user.slice/elsewhere.scope\n")
    snap = memguard.snapshot(proc, root)
    assert snap.cgroup_headroom is None and snap.available == 2000000 * 1024


def test_plugin_info_lines_reach_a_handler() -> None:
    """The host configures only its ``mivnav`` logger; without the
    package's own handler every plugin INFO line was dropped."""
    pkg = logging.getLogger("mivnav_plugin_autorouting")
    assert pkg.handlers and pkg.level == logging.INFO
    assert logging.getLogger("mivnav_plugin_autorouting.artifact_seal").getEffectiveLevel() == (
        logging.INFO
    )


# -- the idle-time auto-build ------------------------------------------------------


def test_auto_build_waits_for_idle_then_builds_the_missing_set(
    client: TestClient, ocharts: OchartsService, routing: RoutingRuntime, isolated_runtime
) -> None:
    isolated_runtime.config.patch(
        {"plugins": {"autorouting": {
            "artifact_auto_build": True,
            "artifact_auto_build_idle_min": 1,
        }}}
    )
    now = [1000.0]
    auto = AutoBuilder(routing.artifact_build_runner, isolated_runtime.config.get, lambda: now[0])
    auto._halt.set()  # no thread: ticks are driven here
    assert auto.tick() == "waiting: no chart service seen yet"
    auto.saw_service(ocharts)
    with auto.route_activity(ocharts):
        now[0] += 120
        assert auto.tick() == "waiting: routes were asked for recently"
    now[0] += 30
    assert auto.tick() == "waiting: routes were asked for recently"
    now[0] += 31
    assert auto.tick() == f"building {_CURRENT}"
    status = _wait(client)
    assert status["state"] == "done" and status["auto"] is True, status
    assert auto.tick() == "idle: every installed chart set has a current artifact"

    isolated_runtime.config.patch({"plugins": {"autorouting": {"artifact_auto_build": False}}})
    assert auto.tick().startswith("off")


def test_a_chart_download_is_built_soon_after_it_finishes(
    client: TestClient, ocharts: OchartsService, routing: RoutingRuntime, isolated_runtime
) -> None:
    """New charts do not wait out the long idle time, but do wait for the
    install, for the sets to hold still, and for a recent route."""
    isolated_runtime.config.patch(
        {"plugins": {"autorouting": {
            "artifact_auto_build": True,
            "artifact_auto_build_idle_min": 60,
        }}}
    )
    now = [0.0]
    installing = [False]
    charts: dict = {}

    class _Charts:
        def sets(self):
            return dict(charts)

        def __getattr__(self, name):
            return getattr(ocharts, name)

    service = _Charts()
    auto = AutoBuilder(
        routing.artifact_build_runner, isolated_runtime.config.get, lambda: now[0],
        service=lambda: service, installing=lambda: installing[0],
    )
    auto._halt.set()
    now[0] += 120
    assert auto.tick() == "waiting: routes were asked for recently"
    installing[0] = True
    charts.update(ocharts.sets())
    assert auto.tick() == "waiting: charts are being installed"
    installing[0] = False
    assert auto.tick() == "waiting: the installed charts just changed"
    with auto.route_activity(service):
        assert auto.tick() == "waiting: routes were asked for recently"
    now[0] += 61
    assert auto.tick() == f"building {_CURRENT}"
    status = _wait(client)
    assert status["state"] == "done" and status["auto"] is True, status
    # Built: back to the long idle time.
    assert auto.tick() == "idle: every installed chart set has a current artifact"
    assert auto.tick() == "waiting: routes were asked for recently"
    isolated_runtime.config.patch({"plugins": {"autorouting": {"artifact_auto_build": False}}})


def test_a_refused_auto_build_is_held_back(
    client: TestClient, ocharts: OchartsService, routing: RoutingRuntime, isolated_runtime
) -> None:
    isolated_runtime.config.patch(
        {"plugins": {"autorouting": {
            "artifact_auto_build": True,
            "artifact_auto_build_idle_min": 1,
        }}}
    )
    routing.artifact_build_runner().memory = lambda: MemorySnapshot(1 << 30, None)
    now = [0.0]
    auto = AutoBuilder(routing.artifact_build_runner, isolated_runtime.config.get, lambda: now[0])
    auto._halt.set()
    auto.saw_service(ocharts)
    now[0] += 3600
    decision = auto.tick()
    assert decision == "not building: 1 set(s) refused (1 memory); see last_refusals", decision
    refusals = auto.status()["last_refusals"]
    assert "does not fit" in refusals[_CURRENT], refusals
    assert auto.tick() == "idle: nothing to build (1 held back after a failure)"
    assert auto.status()["not_retried_before_s"], auto.status()


def test_auto_build_finds_the_chart_service_without_a_request(
    client: TestClient, ocharts: OchartsService, routing: RoutingRuntime, isolated_runtime
) -> None:
    """After a restart nobody has routed yet: the host's accessor
    (``FeatureCtx.ocharts``) supplies the service."""
    isolated_runtime.config.patch(
        {"plugins": {"autorouting": {
            "artifact_auto_build": True,
            "artifact_auto_build_idle_min": 1,
        }}}
    )
    now = [0.0]
    auto = AutoBuilder(
        routing.artifact_build_runner, isolated_runtime.config.get, lambda: now[0],
        service=lambda: ocharts,
    )
    auto._halt.set()
    now[0] += 61
    assert auto.tick() == f"building {_CURRENT}"
    status = _wait(client)
    assert status["state"] == "done" and status["auto"] is True, status
    isolated_runtime.config.patch({"plugins": {"autorouting": {"artifact_auto_build": False}}})


def test_auto_build_is_off_while_the_plugin_is_switched_off(
    ocharts: OchartsService, routing: RoutingRuntime, isolated_runtime
) -> None:
    from mivnav import plugins

    isolated_runtime.config.patch(
        {"plugins": {"autorouting": {"artifact_auto_build": True}}}
    )
    auto = AutoBuilder(
        routing.artifact_build_runner, isolated_runtime.config.get, service=lambda: ocharts
    )
    auto._halt.set()
    plugins.set_disabled(["autorouting"])
    try:
        assert auto.tick() == "off (the autorouting plugin is switched off)"
    finally:
        plugins.set_disabled(isolated_runtime.config.get().plugins_disabled)
        isolated_runtime.config.patch(
            {"plugins": {"autorouting": {"artifact_auto_build": False}}}
        )


def test_the_routing_runtime_resolves_the_hosts_chart_service(
    routing: RoutingRuntime, isolated_runtime
) -> None:
    source = routing.autobuild._service_source
    assert source is not None
    assert source() is isolated_runtime.feature("ocharts").service()
    installing = routing.autobuild._installing
    assert installing is not None and installing() is False
    updater = isolated_runtime.feature("ocharts").updater
    with updater._running:
        assert installing() is True


# -- lending the server's oexserverd -------------------------------------------------


class _FakeDaemon:
    def __init__(self) -> None:
        self._state = "running"
        self.stops = 0

    def state(self) -> str:
        return self._state

    def stop(self) -> None:
        self.stops += 1
        self._state = "unknown"

    def wait_for_state(self, state: str, timeout: float) -> bool:
        return self._state == state

    def last_error(self) -> str:
        return ""


def test_the_daemon_loan_goes_through_the_hosts_lend_daemon(ocharts: OchartsService) -> None:
    daemon = _FakeDaemon()
    ocharts.daemon_exe = lambda: "/opt/oexserverd"  # no download
    ocharts._daemon = daemon
    try:
        loan = artifact_build._DaemonLoan(ocharts)
        lent = loan.acquire()
        assert lent.exe == "/opt/oexserverd" and lent.work_dir == ocharts.work_dir
        assert daemon.stops == 1
        assert ocharts.daemon_status()["state"] == "lent"
        loan.release()
        loan.release()  # idempotent: the "decoded" event and the finally both call it
        assert ocharts.daemon_status()["state"] == "unknown"
    finally:
        del ocharts.daemon_exe
        ocharts._daemon = None


def test_a_daemon_the_host_cannot_lend_fails_the_build() -> None:
    from contextlib import contextmanager

    class _Busy:
        @contextmanager
        def lend_daemon(self, timeout: float):
            raise RuntimeError("the o-charts daemon stayed busy for 60 s")
            yield

    with pytest.raises(artifact_build.MivnavBuildError, match="stayed busy"):
        artifact_build._DaemonLoan(_Busy()).acquire()


def test_the_daemon_loan_refuses_a_service_it_cannot_lend_from() -> None:
    with pytest.raises(artifact_build.MivnavBuildError, match="cannot lend"):
        artifact_build._DaemonLoan(object()).acquire()


def test_the_coarse_guide_also_falls_back_to_the_previous_edition(
    client: TestClient, ocharts: OchartsService, tmp_path: Path, isolated_runtime
) -> None:
    from mivnav_plugin_autorouting.config import autorouting_config
    from mivnav_plugin_autorouting.geo import Point
    from mivnav_plugin_autorouting.hazards import Timings
    from mivnav_plugin_autorouting.routes import (
        _PREVIOUS_EDITION_STEP,
        _dominant_built_mivnav_artifact,
    )

    old = _bake_previous_edition(tmp_path)
    timings = Timings()
    config = isolated_runtime.config.get()
    got = _dominant_built_mivnav_artifact(
        ocharts,
        Point(_NORTH["lat"], _NORTH["lon"]),
        Point(_BASIN["lat"], _BASIN["lon"]),
        config.data_root,
        autorouting_config(config),
        timings,
    )
    assert got == (old, _PREVIOUS, 777)
    assert [s.label for s in timings.steps] == [_PREVIOUS_EDITION_STEP]
