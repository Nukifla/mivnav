# SPDX-License-Identifier: GPL-2.0-only
"""Which chart set's `.mivnav` a `/plan` request may read
(`_mivnav_artifact_for_request`) when its corridor touches several sets,
and the one-at-a-time gate around `/plan` (`_PlanGate`)."""

from __future__ import annotations

import threading
import time
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient
from mivnav_plugin_autorouting import routes
from mivnav_plugin_autorouting.config import RoutingConfig
from mivnav_plugin_autorouting.geo import Point

from mivnav.api.app import app
from mivnav.api.charts import get_ocharts
from mivnav.api.deps import get_signalk

_A = Point(55.70, 11.70)
_B = Point(55.75, 11.80)
_EVERYWHERE = (-180.0, -85.0, 180.0, 85.0)


def _cell(name: str, scale: int) -> SimpleNamespace:
    return SimpleNamespace(name=name, scale=scale, extent=_EVERYWHERE, path=Path(name))


def _ocharts(**sets: list[SimpleNamespace]) -> SimpleNamespace:
    """Duck-typed the way `hazards._candidate_cells` reads it."""
    built = {
        set_id: SimpleNamespace(id=set_id, sequence=i + 1, cells=cells)
        for i, (set_id, cells) in enumerate(sets.items())
    }
    return SimpleNamespace(sets=lambda: built)


_CFG = SimpleNamespace(artifact_catzoc_allowance_mode="off", artifact_previous_edition_fallback=True)


def _pick(ocharts, tmp_path: Path):
    return routes._mivnav_artifact_for_request(ocharts, _A, _B, tmp_path, _CFG)


def test_an_overview_cell_from_another_set_does_not_disqualify_the_artifact(tmp_path: Path) -> None:
    """The Pi case: DK charts the corridor; the one NO overview cell that
    is in both NO sets touches it too."""
    oc = _ocharts(
        DK=[_cell("DK1", 12_000), _cell("DK2", 90_000), _cell("DK3", 1_500_000)],
        NOs=[_cell("OC-47-0003A1", 1_500_000)],
        NOw=[_cell("OC-47-0003A1", 1_500_000)],
    )
    path, set_id, sequence, reason = _pick(oc, tmp_path)
    assert reason is None
    assert set_id == "DK"
    assert sequence == 1
    assert path is not None and "DK" in path.name


def test_the_set_with_finer_cells_wins_even_with_fewer_cells(tmp_path: Path) -> None:
    oc = _ocharts(
        OV=[_cell(f"OV{i}", 350_000) for i in range(5)],
        DK=[_cell("DK1", 22_000)],
    )
    _, set_id, _, reason = _pick(oc, tmp_path)
    assert reason is None
    assert set_id == "DK"


def _built(tmp_path: Path, *set_ids: str) -> None:
    for set_id in set_ids:
        path = routes.mivnav_artifact_path(tmp_path, set_id, "off")
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"x")


def test_finer_cells_from_several_sets_rebuild_only_when_none_is_built(tmp_path: Path) -> None:
    oc = _ocharts(
        DK=[_cell("DK1", 12_000), _cell("DK2", 90_000)],
        DE=[_cell("DE1", 50_000)],
    )
    path, set_id, _, reason = _pick(oc, tmp_path)
    assert path is None and set_id is None
    assert reason is not None
    assert "spans 2 chart sets" in reason and "2 of them chart it finer" in reason
    assert "none with a .mivnav" in reason


def test_the_dominant_charting_set_is_read_when_others_chart_a_few_cells(
    tmp_path: Path,
) -> None:
    """The Pi's Øresund->Skagen corridor: DK 159 fine cells, NOs 3, NOw 1.
    DK's artifact guides; the fine search still reads every cell."""
    oc = _ocharts(
        DK=[_cell(f"DK{i}", 12_000) for i in range(6)],
        NOs=[_cell("NOs1", 3_500), _cell("NOs2", 50_000)],
        NOw=[_cell("NOw1", 3_500)],
    )
    _built(tmp_path, "DK", "NOs", "NOw")
    timings = routes.Timings()
    path, set_id, sequence, reason = routes._mivnav_artifact_for_request(
        oc, _A, _B, tmp_path, _CFG, timings
    )
    assert reason is None
    assert set_id == "DK" and sequence == 1
    assert path is not None and path.name.startswith("DK.")
    detail = next(s.detail for s in timings.steps if s.label == routes._DOMINANT_SET_STEP)
    assert "lacks NOs" in detail and "NOw" in detail, detail


def test_without_the_dominant_sets_artifact_the_next_built_one_is_read(
    tmp_path: Path,
) -> None:
    oc = _ocharts(
        DK=[_cell(f"DK{i}", 12_000) for i in range(6)],
        NOs=[_cell("NOs1", 3_500)],
    )
    _built(tmp_path, "NOs")
    _, set_id, _, reason = _pick(oc, tmp_path)
    assert reason is None and set_id == "NOs"


def test_a_tie_in_fine_cells_goes_to_the_finest_scale(tmp_path: Path) -> None:
    oc = _ocharts(
        A=[_cell("A1", 22_000), _cell("A2", 22_000)],
        B=[_cell("B1", 8_000), _cell("B2", 90_000)],
    )
    _built(tmp_path, "A", "B")
    _, set_id, _, reason = _pick(oc, tmp_path)
    assert reason is None and set_id == "B"


def test_only_overview_cells_from_several_sets_refuses(tmp_path: Path) -> None:
    oc = _ocharts(
        NOs=[_cell("OC-47-0003A1", 1_500_000)],
        NOw=[_cell("OC-47-0003A1", 1_500_000)],
    )
    path, _, _, reason = _pick(oc, tmp_path)
    assert path is None
    assert reason is not None and "none charts it finer" in reason


def test_a_single_overview_only_set_is_still_used(tmp_path: Path) -> None:
    oc = _ocharts(NOs=[_cell("OC-47-0003A1", 1_500_000)])
    _, set_id, _, reason = _pick(oc, tmp_path)
    assert reason is None and set_id == "NOs"


# --- the /plan gate ---------------------------------------------------------


def test_gate_queues_a_second_request_until_the_first_finishes() -> None:
    gate = routes._PlanGate(slots=1, max_waiting=4, wait_s=5.0)
    order: list[str] = []
    entered = threading.Event()
    release = threading.Event()

    def first() -> None:
        with gate.slot():
            order.append("first in")
            entered.set()
            release.wait(5)
            order.append("first out")

    t = threading.Thread(target=first)
    t.start()
    assert entered.wait(5)

    def second() -> None:
        with gate.slot():
            order.append("second in")

    t2 = threading.Thread(target=second)
    t2.start()
    time.sleep(0.1)
    assert order == ["first in"]
    release.set()
    t.join(5)
    t2.join(5)
    assert order == ["first in", "first out", "second in"]


def test_gate_refuses_past_its_waiting_cap_and_after_its_timeout() -> None:
    gate = routes._PlanGate(slots=1, max_waiting=0, wait_s=0.05)
    with gate.slot():
        with pytest.raises(HTTPException) as busy:
            with gate.slot():
                pass
    assert busy.value.status_code == 503
    assert busy.value.headers == {"Retry-After": "30"}

    gate = routes._PlanGate(slots=1, max_waiting=1, wait_s=0.05)
    with gate.slot():
        with pytest.raises(HTTPException) as timed_out:
            with gate.slot():
                pass
    assert timed_out.value.status_code == 503
    # Both refusals gave their place back.
    with gate.slot():
        pass


def _until(ready) -> None:
    deadline = time.monotonic() + 5
    while not ready():
        assert time.monotonic() < deadline
        time.sleep(0.005)


def _line_up(
    gate, log: list, name: str, hung_up: threading.Event, live: bool = True
) -> threading.Thread:
    def run() -> None:
        try:
            with gate.slot(hung_up.is_set, live):
                log.append((name, "ran"))
        except routes.Gone:
            log.append((name, "gone"))
        except HTTPException as e:
            log.append((name, e.status_code))

    before = len(gate._line)
    thread = threading.Thread(target=run)
    thread.start()
    _until(lambda: len(gate._line) > before or log)
    return thread


@pytest.mark.parametrize("live", [True, False])
def test_a_request_leaves_the_line_when_its_client_hangs_up(live: bool) -> None:
    gate = routes._PlanGate(slots=1, max_waiting=4, wait_s=30.0)
    log: list = []
    hung_up = threading.Event()
    with gate.slot():
        thread = _line_up(gate, log, "a", hung_up, live)
        hung_up.set()
        gate.wake()
        thread.join(5)
        assert log == [("a", "gone")] and gate._line == []
    with gate.slot():
        pass


def test_live_requests_never_pile_up_nor_push_out_others() -> None:
    gate = routes._PlanGate(slots=1, max_waiting=1, wait_s=30.0)
    log: list = []
    never = threading.Event()
    done: list = []

    def full() -> None:
        with gate.slot():
            done.append("full")

    with gate.slot():
        waiting = threading.Thread(target=full)
        waiting.start()
        _until(lambda: gate._line)
        live = []
        for i in range(routes._MAX_LIVE_WAITING + 1):
            count = len(log)
            live.append(_line_up(gate, log, str(i), never) if i < routes._MAX_LIVE_WAITING else
                        threading.Thread(target=lambda: _line_up(gate, [], "last", never)))
            assert len(log) == count
        live[-1].start()
        _until(lambda: log)
        assert log == [("0", 503)], "the oldest makes room"
    for thread in [waiting, *live]:
        thread.join(5)
    assert done == ["full"]
    assert [what for _, what in log[1:]] == ["ran"] * (routes._MAX_LIVE_WAITING - 1)


def test_concurrent_plan_requests_run_one_at_a_time(monkeypatch, isolated_runtime) -> None:
    """Over HTTP: three simultaneous `/plan` requests all succeed, and no
    two computations ever overlap."""
    running = 0
    peak = 0
    lock = threading.Lock()

    def fake_plan(ocharts, a, b, draft_m, cfg, data_root, timings, collect_debug=False):
        nonlocal running, peak
        with lock:
            running += 1
            peak = max(peak, running)
        time.sleep(0.2)
        with lock:
            running -= 1
        return routes.PlanResponse(
            waypoints=[routes.LatLon(lat=a.lat, lon=a.lon), routes.LatLon(lat=b.lat, lon=b.lon)],
            distance_nm=1.0,
            warnings=[],
            approximate_legs=[False],
        )

    monkeypatch.setattr(routes, "_plan_via_mivnav", fake_plan)
    monkeypatch.setattr(
        routes, "_STANDARD_GATE", routes._PlanGate(slots=1, max_waiting=4, wait_s=10.0)
    )
    app.dependency_overrides[get_ocharts] = lambda: None
    app.dependency_overrides[get_signalk] = lambda: None
    try:
        statuses: list[int] = []

        def request() -> None:
            r = TestClient(app).post(
                "/routing/plan",
                json={"from": {"lat": 55.7, "lon": 11.7}, "to": {"lat": 55.8, "lon": 11.8}, "draft_m": 1.8},
            )
            with lock:
                statuses.append(r.status_code)

        threads = [threading.Thread(target=request) for _ in range(3)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(30)
    finally:
        app.dependency_overrides.pop(get_ocharts, None)
        app.dependency_overrides.pop(get_signalk, None)

    assert statuses == [200, 200, 200]
    assert peak == 1


def test_only_sets_that_chart_both_ends_are_asked(monkeypatch) -> None:
    """Opening a neighbour's mesh for nothing filled a Pi's memory."""
    a, b = Point(56.165, 10.221), Point(57.9, 7.0)
    corridor = [("near", 1, 9, 8000, 9), ("far", 1, 5, 8000, 5), ("both", 1, 3, 8000, 3)]
    at = {a: {"near", "both"}, b: {"far", "both"}}
    monkeypatch.setattr(routes, "_corridor_chart_sets", lambda *_: corridor)
    monkeypatch.setattr(routes, "_sets_at", lambda _, p: at[p])
    assert [s[0] for s in routes._sets_for(None, a, b)] == ["both"]


def test_an_overview_does_not_count_where_there_is_better(monkeypatch) -> None:
    def cells(*scales):
        found = [(SimpleNamespace(id=i), SimpleNamespace(scale=s)) for i, s in scales]
        monkeypatch.setattr(routes, "_candidate_cells", lambda *_: found)
        return routes._sets_at(None, Point(56.0, 10.0))

    assert cells(("dk", 22000), ("de", 90000), ("no", 1500000)) == {"dk", "de"}
    assert cells(("dk", 350000), ("no", 1500000)) == {"dk"}
    assert cells() == set()


def test_a_mesh_route_does_not_wait_for_the_standard_router(monkeypatch) -> None:
    started, finish = threading.Event(), threading.Event()

    def standard(*_a, **_k):
        started.set()
        assert finish.wait(10)
        return "standard"

    monkeypatch.setattr(routes, "_plan_via_mivnav", lambda *a, **k: standard() and _answer())
    monkeypatch.setattr(routes, "_plan_via_mesh", lambda *a, **k: _answer())

    def _answer():
        spot = routes.LatLon(lat=55.0, lon=11.0)
        return routes.PlanResponse(
            waypoints=[spot, spot], distance_nm=0.0, warnings=[], approximate_legs=[False]
        )

    def plan(engine: str):
        cfg = RoutingConfig(engine=engine)
        p = Point(55.0, 11.0)
        return routes._plan(None, p, p, 2.0, cfg, None, routes.Timings(), False)

    slow = threading.Thread(target=plan, args=("mivnav",))
    slow.start()
    try:
        assert started.wait(10)
        plan("mesh")  # would hang here
        assert slow.is_alive()
    finally:
        finish.set()
        slow.join(10)
