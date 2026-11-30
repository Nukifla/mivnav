# SPDX-License-Identifier: GPL-2.0-only
"""``OchartsService.lend_daemon``: the server's oexserverd stopped and held
for another process (the autorouting plugin's build child). No real
daemon: a fake stands in for ``chartcore.Daemon``."""

from __future__ import annotations

import threading
from pathlib import Path

import pytest

from mivnav.features.ocharts.service import DaemonUnavailable, LentDaemon, OchartsService


class _FakeDaemon:
    def __init__(self, stops_ok: bool = True) -> None:
        self._state = "running"
        self.stops = 0
        self._stops_ok = stops_ok

    def state(self) -> str:
        return self._state

    def stop(self) -> None:
        self.stops += 1
        if self._stops_ok:
            self._state = "unknown"

    def wait_for_state(self, state: str, timeout: float) -> bool:
        return self._state == state

    def last_error(self) -> str:
        return ""


@pytest.fixture()
def svc(tmp_path: Path):
    s = OchartsService(
        sets_dir=tmp_path / "sets",
        daemon_dir=tmp_path / "daemon",
        work_dir=tmp_path / "work",
        warm_overview=False,
        s52_path=tmp_path / "no-s52-data",
    )
    s.daemon_exe = lambda: "/opt/oexserverd"  # no download
    yield s
    s._daemon = None
    s.close()


def test_lending_stops_the_daemon_and_holds_its_lock_until_the_block_exits(svc) -> None:
    daemon = _FakeDaemon()
    svc._daemon = daemon
    with svc.lend_daemon() as lent:
        assert lent == LentDaemon(exe="/opt/oexserverd", work_dir=svc.work_dir)
        assert daemon.stops == 1 and daemon.state() == "unknown"
        # daemon() takes this lock to restart it: it cannot while lent.
        assert not svc._daemon_lock.acquire(blocking=False)
        # The status does not wait for the lend to end.
        assert svc.daemon_status()["state"] == "lent"
    assert svc._daemon_lock.acquire(blocking=False)
    svc._daemon_lock.release()
    assert svc.daemon_status()["state"] == "unknown"


def test_lending_with_no_daemon_started_just_holds_the_lock(svc) -> None:
    with svc.lend_daemon():
        assert not svc._daemon_lock.acquire(blocking=False)
    assert svc.daemon_status()["state"] == "not started"


def test_the_lock_comes_back_when_the_borrower_fails(svc) -> None:
    with pytest.raises(ValueError), svc.lend_daemon():
        raise ValueError("decode failed")
    assert svc._daemon_lock.acquire(blocking=False)
    svc._daemon_lock.release()


def test_a_busy_daemon_is_not_lent(svc) -> None:
    holder = threading.Event()
    done = threading.Event()

    def hold() -> None:
        with svc._daemon_lock:
            holder.set()
            done.wait(5)

    t = threading.Thread(target=hold)
    t.start()
    holder.wait(5)
    try:
        with pytest.raises(DaemonUnavailable, match="busy"), svc.lend_daemon(timeout=0.05):
            pass
    finally:
        done.set()
        t.join()


def test_a_daemon_that_will_not_stop_is_not_lent(svc) -> None:
    svc._daemon = _FakeDaemon(stops_ok=False)
    with pytest.raises(DaemonUnavailable, match="did not stop"), svc.lend_daemon():
        pass
    assert svc._daemon_lock.acquire(blocking=False)
    svc._daemon_lock.release()
    assert svc.daemon_status()["state"] == "running"
