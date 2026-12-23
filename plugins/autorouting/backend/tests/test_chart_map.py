# SPDX-License-Identifier: GPL-2.0-only
"""The map made of every installed set's charts: which squares there are, what
each is made of, and which are opened for a trip."""

from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace

import chartcore
import pytest
from mivnav_plugin_autorouting import chart_map
from mivnav_plugin_autorouting.chart_map import ChartMap, wanted
from mivnav_plugin_autorouting.geo import Point
from mivnav_plugin_autorouting.mivnav_artifact import READY_SUFFIX

_DIR = Path("/map")


def _set(set_id: str, *boxes, sequence: int = 1):
    cells = [
        SimpleNamespace(path=Path(f"/{set_id}/{i}.senc"), extent=box) for i, box in enumerate(boxes)
    ]
    return SimpleNamespace(id=set_id, sequence=sequence, cells=cells)


def test_a_square_is_made_of_every_set_that_reaches_into_it() -> None:
    dk = _set("dk", (9.0, 56.0, 11.0, 58.0))
    no = _set("no", (10.0, 57.5, 12.0, 60.0))
    squares = wanted([dk, no], _DIR)
    shared = chartcore.mesh_squares(10.5, 57.7, 10.5, 57.7)[0]
    assert [file[1] for file, _ in squares[shared].charts] == ["dk", "no"]
    assert wanted([no, dk], _DIR) == squares, "whatever order they come in"
    # An update of one set leaves the squares of the other alone.
    newer = wanted([dk, _set("no-2", (10.0, 57.5, 12.0, 60.0))], _DIR)
    away = chartcore.mesh_squares(9.2, 56.2, 9.2, 56.2)[0]
    assert newer[away] == squares[away]
    assert newer[shared].file[0] == squares[shared].file[0]
    assert newer[shared].file[2] != squares[shared].file[2]
    assert away not in wanted([dk, no], _DIR, only="no") and shared in wanted([dk, no], _DIR, "no")


def test_an_overview_chart_is_used_only_round_the_others() -> None:
    coast, arctic = (8.0, 57.5, 11.0, 60.0), (-14.0, 48.0, 71.0, 83.0)
    alone, both = wanted([_set("no", coast)], _DIR), wanted([_set("no", coast, arctic)], _DIR)
    at = chartcore.mesh_squares
    assert alone.keys() < both.keys() and len(both) < 3 * len(alone)
    assert all(len(both[s].charts[0][1]) == 2 for s in alone), "it still fills their gaps"
    assert at(8.0, 57.1, 8.0, 57.1)[0] in both and at(60.0, 75.0, 60.0, 75.0)[0] not in both
    # The other sets do not matter to it, so none of them has to be built again.
    with_dk = wanted([_set("dk", (9.0, 56.0, 11.0, 58.0)), _set("no", coast, arctic)], _DIR, "no")
    assert with_dk.keys() == both.keys()


def _map(size: int) -> ChartMap:
    squares = wanted([_set("all", (4.0, 54.0, 14.0, 62.0))], _DIR)
    return ChartMap({s: (w.file, size) for s, w in squares.items()})


def test_all_of_a_small_map_is_opened_and_stays_open() -> None:
    small = _map(1000)
    here, there = Point(56.1, 10.3), Point(59.0, 10.6)
    files = small.for_trip([here, there])
    assert len(files) == len(small.squares) and files == small.for_trip([there, here])
    assert small.for_trip([]) == files


@pytest.mark.parametrize("end", [Point(57.0, 10.7), Point(59.0, 10.6), Point(61.5, 4.6)])
def test_no_more_is_opened_than_fits(end: Point) -> None:
    size = chart_map.OPEN_BYTES // 40
    big = _map(size)
    here = Point(56.1, 10.3)
    files = big.for_trip([here, end])
    assert len(files) * size <= chart_map.OPEN_BYTES < len(big.squares) * size
    for p in (here, end, Point((here.lat + end.lat) / 2, (here.lon + end.lon) / 2)):
        assert big.squares[chart_map._at(p)][0] in files
    # Moving an end a little opens nothing else.
    near = Point(end.lat - 0.05, end.lon + 0.05)
    assert big.for_trip([here, near], open_now=files) == files
    assert big.for_trip([]) == []


def test_a_trip_round_a_peninsula_opens_the_way_round_it() -> None:
    size = chart_map.OPEN_BYTES // 40
    big = _map(size)
    west, east = Point(56.0, 5.5), Point(56.0, 12.5)
    all_water, tip = (1 << 64) - 1, 59.0
    straight = big.for_trip([west, east])
    for s in big.squares:
        w, south, e, _ = chartcore.mesh_square_box(s)
        land = w < 9.0 < e and south < tip
        big.sides[s] = [] if land else [(0, all_water), (1, all_water)]
    big._ways.clear()
    files = big.for_trip([west, east])
    over = big.squares[chart_map._at(Point(tip + 0.3, 9.0))][0]
    assert over in files and over not in straight
    assert len(files) * size <= chart_map.OPEN_BYTES
    assert big.for_trip([west, Point(56.05, 12.4)], open_now=files) == files


def test_a_long_way_among_heavy_squares_goes_outside_them() -> None:
    coast = _map(chart_map.OPEN_BYTES // 500)
    south, north = Point(54.3, 9.0), Point(61.7, 9.0)
    ends = {chart_map._at(south), chart_map._at(north)}
    column = chart_map._at(south)[0]
    for s, (file, size) in coast.squares.items():
        coast.sides[s] = [(0, (1 << 64) - 1), (1, (1 << 64) - 1)]
        if abs(s[0] - column) <= 1:
            coast.squares[s] = (file, chart_map.OPEN_BYTES // 8)
    opened = set(coast.for_trip([south, north]))
    squares = {s for s, (file, _) in coast.squares.items() if file in opened}
    # All the way there, square by square.
    todo, seen = [min(ends)], set()
    while todo:
        x, y = todo.pop()
        if (x, y) in squares and (x, y) not in seen:
            seen.add((x, y))
            todo += [(x + 1, y), (x - 1, y), (x, y + 1), (x, y - 1)]
    assert ends <= seen
    assert sum(coast.squares[s][1] for s in squares) <= 1.5 * chart_map.OPEN_BYTES


def test_what_is_open_is_left_for_a_trip_it_does_not_hold() -> None:
    big = _map(chart_map.OPEN_BYTES // 40)
    here = Point(56.1, 10.3)
    south = big.for_trip([here, here])
    north = big.for_trip([here, Point(61.5, 4.6)], open_now=south)
    assert north != south
    assert big.for_trip([here, Point(20.0, 20.0)]) == [], "no chart there"


def test_tidying_keeps_what_installed_charts_are_in(tmp_path: Path) -> None:
    dk, gone = _set("dk", (9.0, 56.0, 9.1, 56.1)), _set("de", (14.0, 54.0, 14.1, 54.1))
    keep = [w.file[0] for w in wanted([dk], tmp_path).values()]
    drop = [w.file[0] for w in wanted([gone], tmp_path).values()]
    ready = [tmp_path / f"map-{i}{READY_SUFFIX}" for i in range(chart_map.READY_KEPT + 1)]
    other = tmp_path / "dk.mesh.mivnav"
    for path in [*keep, *drop, *ready, other]:
        path.write_bytes(b"")
    ocharts = SimpleNamespace(sets=lambda: {"dk": dk})
    deleted = chart_map.tidy(ocharts, tmp_path)
    assert set(deleted) >= {p.name for p in drop} and len(deleted) == len(drop) + 1
    assert all(p.exists() for p in [*keep, other])


def test_keeping_a_trip_does_not_close_the_next_ones_map(monkeypatch) -> None:
    from mivnav_plugin_autorouting import mesh_plan

    first, second = [(Path("/a"), "map 1 1", 1)], [(Path("/b"), "map 9 9", 1)]
    searched = []
    monkeypatch.setattr(mesh_plan, "_squares", lambda *a: (first, None))
    monkeypatch.setattr(mesh_plan, "_boat", lambda *a: {})
    monkeypatch.setattr(mesh_plan, "_searcher", lambda *a: lambda *b: searched.append(a))
    monkeypatch.setattr(mesh_plan, "_open_now", second)
    with pytest.raises(mesh_plan.MeshUnavailable):
        mesh_plan.prepare_mesh(None, 2.0, None, _DIR, [], if_open=True)
    assert not searched and mesh_plan._open_now == second
    monkeypatch.setattr(mesh_plan, "_open_now", first)
    assert mesh_plan.prepare_mesh(None, 2.0, None, _DIR, [], if_open=True) == (first, None)
    assert len(searched) == 1
