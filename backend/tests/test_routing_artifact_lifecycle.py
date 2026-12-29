# SPDX-License-Identifier: GPL-2.0-only
"""How the routing map is kept: the build in a child process under memory checks, the
clean-up of files nothing can use, and the idle-time auto-build — through the real HTTP
layer, the real build child and the real DE6OSTIM cell."""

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
from mivnav.features.routing import artifact_build, memguard
from mivnav.features.routing.artifact_editions import stale_artifacts
from mivnav.features.routing.autobuild import AutoBuilder
from mivnav.features.routing.memguard import MemorySnapshot
from mivnav.features.routing.runtime import RoutingRuntime

from mivnav.api.app import app
from mivnav.api.charts import get_ocharts
from mivnav.api.deps import get_signalk
from mivnav.features.ocharts.service import OchartsService
from mivnav.signalk import SignalKService
from tests.conftest import REPO

_FNC_FIXTURE = REPO / "backend" / "data" / "fnc" / "DE6OSTIM.S57"
_CURRENT = "oeuSENC-DE6OSTIM-2026-1-47-base"
_PREVIOUS = "oeuSENC-DE6OSTIM-2026-1-46-base"
_PLENTY = MemorySnapshot(64 << 30, None)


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
            "routing": {
                "lateral_margin_m": 0.0,
                "default_draft_m": 0.5,
            },
        }
    )
    runner = routing.artifact_build_runner()
    runner.memory = lambda: _PLENTY
    chartcore.mesh_cache_clear()
    yield TestClient(app)
    runner.memory = memguard.snapshot
    chartcore.mesh_cache_clear()
    isolated_runtime.config.patch(
        {
            "data_root": previous,
            "routing": {
                "lateral_margin_m": 30.0,
                "default_draft_m": 2.0,
                "artifact_auto_build": False,
            },
        }
    )
    app.dependency_overrides.pop(get_ocharts, None)
    app.dependency_overrides.pop(get_signalk, None)
    signalk.close()


def _artifact_dir(tmp_path: Path) -> Path:
    return tmp_path / "artifact-data" / "routing" / "mivnav"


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


def _listing(client: TestClient) -> dict:
    return client.get("/routing/mivnav/artifacts").json()


# -- clean-up ----------------------------------------------------------------------


def test_only_files_of_installed_sets_are_kept(tmp_path: Path) -> None:
    names = {
        f"{_PREVIOUS}.mesh.mivnav": "not installed",
        f"{_PREVIOUS}.ready.mivnav": "not installed",
        f"{_CURRENT}.mesh.mivnav": None,
        f"{_CURRENT}.ready.mivnav": None,
        # Of the router there was before the map.
        f"{_CURRENT}.catzoc-off.mivnav": "a router that is gone",
        f"{_PREVIOUS}.catzoc-full.mivnav": "a router that is gone",
        "map-1_2.square.mivnav": None,
        "notes.txt": None,
    }
    for name in names:
        (tmp_path / name).write_bytes(b"x")
    stale = {p.name for p, _why in stale_artifacts(tmp_path, {_CURRENT: 1})}
    assert stale == {n for n, why in names.items() if why}, stale


def test_a_build_deletes_what_is_left_of_the_edition_before(
    client: TestClient, tmp_path: Path
) -> None:
    directory = _artifact_dir(tmp_path)
    directory.mkdir(parents=True)
    old = [directory / f"{_PREVIOUS}.mesh.mivnav", directory / f"{_PREVIOUS}.catzoc-off.mivnav"]
    for path in old:
        path.write_bytes(b"x")
    status = _build(client)
    assert status["state"] == "done", status
    assert not any(path.exists() for path in old)
    assert _listing(client)["artifacts"][0]["usable"] is True


# -- the pre-flight ----------------------------------------------------------------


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
    assert not (_artifact_dir(tmp_path) / f"{_CURRENT}.mesh.mivnav").exists()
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
        "out_path": str(out / "x.mesh.mivnav"),
        "key_hex": None,
        "cells": [{"path": str(cell), "key": "", "name": cell.name, "kept_as": "x"}],
        "daemon_exe": None,
        "work_dir": None,
        "s52_path": None,
        "squares": [],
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


# -- the idle-time auto-build ------------------------------------------------------


def test_auto_build_waits_for_idle_then_builds_the_missing_set(
    client: TestClient, ocharts: OchartsService, routing: RoutingRuntime, isolated_runtime
) -> None:
    isolated_runtime.config.patch(
        {"routing": {
            "artifact_auto_build": True,
            "artifact_auto_build_idle_min": 1,
        }}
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
    assert auto.tick() == "idle: every installed chart set is on the map"

    isolated_runtime.config.patch({"routing": {"artifact_auto_build": False}})
    assert auto.tick().startswith("off")


def test_a_chart_download_is_built_soon_after_it_finishes(
    client: TestClient, ocharts: OchartsService, routing: RoutingRuntime, isolated_runtime
) -> None:
    """New charts do not wait out the long idle time, but do wait for the install, for
    the sets to hold still, and for a recent route."""
    isolated_runtime.config.patch(
        {"routing": {
            "artifact_auto_build": True,
            "artifact_auto_build_idle_min": 60,
        }}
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
    assert auto.tick() == "idle: every installed chart set is on the map"
    assert auto.tick() == "waiting: routes were asked for recently"
    isolated_runtime.config.patch({"routing": {"artifact_auto_build": False}})


def test_a_refused_auto_build_is_held_back(
    client: TestClient, ocharts: OchartsService, routing: RoutingRuntime, isolated_runtime
) -> None:
    isolated_runtime.config.patch(
        {"routing": {
            "artifact_auto_build": True,
            "artifact_auto_build_idle_min": 1,
        }}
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
        {"routing": {
            "artifact_auto_build": True,
            "artifact_auto_build_idle_min": 1,
        }}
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
    isolated_runtime.config.patch({"routing": {"artifact_auto_build": False}})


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
