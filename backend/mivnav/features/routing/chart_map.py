# SPDX-License-Identifier: GPL-2.0-only
"""The mesh router's map: the charts of every installed set as one, cut into
squares (``chartcore/src/routing/mesh/squares.rs``).

Each set keeps its charts in one file (``<set>.mesh.mivnav``); a square
(``map-<x>_<y>.square.mivnav``) is meshed from all of the kept charts that
reach into it, whichever set they are of. So a border between two sets is
nowhere in the map, and an update of one set only touches the squares it
charts. A square records which charts it was made from (:func:`wanted`); with
any others installed it is not used.

A trip opens the squares it may have a use for as one mesh
(:meth:`ChartMap.for_trip`), if they fit in memory.
"""

from __future__ import annotations

import hashlib
import math
import threading
from collections.abc import Iterable
from dataclasses import dataclass, field
from pathlib import Path

import chartcore

from .geo import Point, haversine_m
from .mivnav_artifact import (
    READY_SUFFIX,
    SQUARE_SUFFIX,
    UnusableChartSetId,
    artifact_dir,
    kept_as,
    mesh_path,
    square_path,
)

Square = tuple[int, int]
#: A file and what it must have been made from: path, id, sequence.
File = tuple[Path, str, int]

#: Squares opened at once, bytes on disk; about five times that in memory.
OPEN_BYTES = 256 << 20
#: A square is on the way when going by its middle is a detour of at most this
#: part of the trip, and this much more (metres).
ON_THE_WAY = 0.25
ON_THE_WAY_M = 60_000.0
#: A chart more squares wide or high than this is an overview: one Norwegian
#: chart reaches from Greenland's side to Siberia, 15,840 squares. It is only
#: used this many squares round the other charts of its set.
WIDE = 16
ROUND_THE_OTHERS = 2
#: So much in a square counts as its length once more.
HEAVY_BYTES = 4 << 20
#: A trip looks at ways up to so many times as long as the one by open water.
DEARER = 1.25
#: Rough ways remembered, by the squares they are between.
WAYS_KNOWN = 64


@dataclass(frozen=True)
class Wanted:
    """A square as it should be: its file, and the kept charts it is made of."""

    square: Square
    file: File
    charts: list[tuple[File, list[str]]]


def wanted(sets: Iterable, directory: Path, only: str | None = None) -> dict[Square, Wanted]:
    """Every square of the map made of ``sets`` (chart sets whose charts are
    kept), or those that ``only`` reaches into."""
    by: dict[Square, dict[str, tuple[File, list[str]]]] = {}
    mine: set[Square] = set()
    for cs in sorted(sets, key=lambda cs: cs.id):
        kept = (mesh_path_in(directory, cs.id), cs.id, cs.sequence)
        for cell, squares in _reach(cs):
            name = kept_as(cell.path)
            for square in squares:
                by.setdefault(square, {}).setdefault(cs.id, (kept, []))[1].append(name)
                if cs.id == only:
                    mine.add(square)
    out = {}
    for square, charts in by.items():
        if only is not None and square not in mine:
            continue
        told = hashlib.sha256()
        for set_id, (_, names) in charts.items():
            names.sort()
            told.update("\n".join([set_id, *names, ""]).encode())
        sequence = int.from_bytes(told.digest()[:7])
        file = (square_path(directory, square), f"map {square[0]} {square[1]}", sequence)
        out[square] = Wanted(square, file, list(charts.values()))
    return out


def _reach(cs) -> list[tuple[object, Iterable[Square]]]:
    """The set's cells with the squares each is used in."""
    all_of = [(cell, chartcore.mesh_squares(*cell.extent)) for cell in cs.cells]
    wide = {i for i, (_, squares) in enumerate(all_of) if _is_wide(squares)}
    if not wide or len(wide) == len(all_of):
        return all_of
    others = {s for i, (_, squares) in enumerate(all_of) if i not in wide for s in squares}
    step = range(-ROUND_THE_OTHERS, ROUND_THE_OTHERS + 1)
    near = {(x + dx, y + dy) for x, y in others for dx in step for dy in step}
    return [
        (cell, near.intersection(squares) if i in wide else squares)
        for i, (cell, squares) in enumerate(all_of)
    ]


def _is_wide(squares: list[Square]) -> bool:
    return any(
        max(s[k] for s in squares) - min(s[k] for s in squares) >= WIDE for k in (0, 1) if squares
    )


def mesh_path_in(directory: Path, set_id: str) -> Path:
    return directory / mesh_path(Path("/"), set_id).name


def is_built(want: Wanted, key: bytes | None) -> bool:
    return bool(chartcore.mesh_status(*want.file, key=key)["usable"])


@dataclass(frozen=True)
class Useful:
    """The squares a trip may have a use for, those of them it must not go
    without, and how long a way outside them is at least, metres."""

    some: set[Square]
    must: set[Square]
    bound_m: float


def apart(a: Square, b: Square) -> int:
    return max(abs(a[0] - b[0]), abs(a[1] - b[1]))


@dataclass
class ChartMap:
    """The squares that are built and current."""

    #: With the size of each on disk.
    squares: dict[Square, tuple[File, int]] = field(default_factory=dict)
    #: Kept charts whose squares are not all built.
    unfinished: set[str] = field(default_factory=set)
    #: Every square the installed charts make, built or not.
    charted: set[Square] = field(default_factory=set)
    #: Of each square, what water joins on its edge (``mesh_square_sides``).
    sides: dict[Square, list[tuple[int, int]]] = field(default_factory=dict)
    _ways: dict[tuple[Square, ...], dict[Square, int]] = field(default_factory=dict)
    _worth: dict[tuple[Square, ...], Useful] = field(default_factory=dict)

    def is_charted(self, p: Point) -> bool:
        return _at(p) in self.charted

    def for_trip(
        self,
        points: list[Point],
        open_now: Iterable[File] = (),
        wide: bool = False,
        home: Iterable[File] = (),
    ) -> list[File]:
        """The files to open for a trip by ``points``, always in the same
        order: every square that a way worth taking could pass. Those open now
        when they hold all that is on the likely way, or those of them round the
        boat (``home``), which wait for nothing. ``wide``: as many as fit, for
        when those have no way. Without points all of them, if they fit. Empty
        when an end is on no square."""
        if not points:
            fits = sum(size for _, size in self.squares.values()) <= OPEN_BYTES
            return sorted(f for f, _ in self.squares.values()) if fits else []
        ends = {_at(p) for p in (points[0], points[-1])}
        if not ends <= self.squares.keys():
            return []
        at_home, have = set(home), set(open_now)
        whole = {f for f, _ in self.squares.values()}
        if whole <= at_home:
            return sorted(whole)
        off = self._off_the_way(points)
        if off:
            # Round by round out from the way by sea.
            near = sorted((off[s] - 1.0, _detour(points, s), s) for s in self.squares)
        else:
            near = sorted((_detour(points, s), 0.0, s) for s in self.squares)
        must = set(self.squares)
        if not wide:
            useful = self._worth_opening(points, off)
            must = useful.must
            near = [n for n in near if n[2] in useful.some]
        chosen: set[Square] = set()
        needed: set[File] = set()
        size = 0
        for _, _, s in [*((-1.0, 0.0, e) for e in sorted(ends)), *near]:
            if s in chosen:
                continue
            size += self.squares[s][1]
            # The way itself may take more: without all of it there is none.
            fits = OPEN_BYTES * (1.5 if off and off[s] == 0 else 1.0)
            if size > fits and chosen >= ends:
                break
            chosen.add(s)
            # The rest is slack, so an end can move a little.
            if s in must and (size <= OPEN_BYTES / 2 or (off and off[s] == 0)):
                needed.add(self.squares[s][0])
        files = sorted(self.squares[s][0] for s in chosen)
        if needed <= at_home:
            return [f for f in files if f in at_home]
        if not wide and needed <= have <= whole:
            return sorted(have)
        return files

    def round_boat(self, at: Square, most_bytes: int) -> list[File]:
        """The squares nearest to one, as many as are no more than so big."""
        chosen: list[File] = []
        size = 0
        for s in sorted(self.squares, key=lambda s: (apart(s, at), s)):
            size += self.squares[s][1]
            if size > most_bytes:
                break
            chosen.append(self.squares[s][0])
        return sorted(chosen)

    def shorter_outside(self, points: list[Point], long_m: float, files: Iterable[File]) -> bool:
        """Could a way by other squares than these be shorter than one of
        ``long_m`` metres?"""
        a, b = points
        if {f for f, _ in self.squares.values()} <= set(files):
            return False
        if long_m <= self._worth_opening(points, self._off_the_way(points)).bound_m:
            return False
        table = list(self.sides.items())
        ends = (a.lon, a.lat), (b.lon, b.lat)
        least_m = chartcore.mesh_worth_opening(table, *ends, 1.0)[2]
        some = chartcore.mesh_worth_opening(table, *ends, max(1.0, long_m / max(least_m, 1.0)))[0]
        return not {self.squares[s][0] for s in some} <= set(files)

    def _worth_opening(self, points: list[Point], off: dict[Square, int]) -> Useful:
        stops = tuple(_at(p) for p in points)
        known = self._worth.get(stops)
        if known is not None:
            return known
        # Round the ends one can go anywhere; before a trip is known, farther.
        round_ = range(-2, 3) if len(points) == 1 else range(-1, 2)
        some = {(x + dx, y + dy) for x, y in stops for dx in round_ for dy in round_}
        must = set(stops)
        bound_m = 0.0
        if off:
            table = list(self.sides.items())
            for a, b in zip(points, points[1:]):
                leg = chartcore.mesh_worth_opening(table, (a.lon, a.lat), (b.lon, b.lat), DEARER)
                some.update(leg[0])
                must.update(leg[1])
                bound_m += leg[2]
            some.update(s for s, away in off.items() if away <= 1)
            must.update(s for s, away in off.items() if away == 0)
        else:
            # No way by water is known: by the look of it on the chart.
            some.update(s for s in self.squares if _detour(points, s) <= 0.0)
            must |= some
        if len(self._worth) >= WAYS_KNOWN:
            self._worth.clear()
        useful = self._worth[stops] = Useful(some, must, bound_m)
        return useful

    def _off_the_way(self, points: list[Point]) -> dict[Square, int]:
        """How many squares each is off the rough way by sea. That is one by
        open water, where no bridge or bar is across, and by light squares:
        off the Norwegian coast they are a hundredth of those among the
        skerries. With it the shortest one, if all of both fits. Nothing when
        no water known to the map leads there."""
        stops = tuple(_at(p) for p in points)
        if len(stops) == 1:
            return {}
        known = self._ways.get(stops)
        if known is not None:
            return known
        size = {s: bytes_ for s, (_, bytes_) in self.squares.items()}

        def by_sea(deep: bool) -> set[Square]:
            table = [
                (s, 1.0 + size[s] / HEAVY_BYTES if deep else 1.0, sides)
                for s, sides in self.sides.items()
            ]
            ways = [
                chartcore.mesh_sea_way(table, (a.lon, a.lat), (b.lon, b.lat), deep)
                for a, b in zip(points, points[1:])
            ]
            return {s for way in ways for s in way} if all(ways) else set()

        way, short = by_sea(True), by_sea(False)
        if not way or sum(size[s] for s in way | short) <= OPEN_BYTES:
            way = way | short
        off = {}
        if way:
            off = {s: min(max(abs(s[0] - x), abs(s[1] - y)) for x, y in way) for s in self.squares}
        if len(self._ways) >= WAYS_KNOWN:
            self._ways.clear()
        self._ways[stops] = off
        return off


def _at(p: Point) -> Square:
    return chartcore.mesh_squares(p.lon, p.lat, p.lon, p.lat)[0]


def _detour(points: list[Point], square: Square) -> float:
    """Metres by which going by the square's middle is too long to count as on
    the way, for the leg it is nearest to; nothing or less: it is on the way."""
    w, s, e, n = chartcore.mesh_square_box(square)
    middle = Point((s + n) / 2, (w + e) / 2)
    least = math.inf
    for a, b in zip(points, points[1:]):
        long = haversine_m(a, b)
        extra = haversine_m(a, middle) + haversine_m(middle, b) - long
        least = min(least, extra - ON_THE_WAY * long - ON_THE_WAY_M)
    return least


_lock = threading.Lock()
#: What the last map was read from, and it.
_last: tuple[tuple, ChartMap] | None = None


def current(ocharts, data_root: Path, key: bytes | None) -> ChartMap:
    """The map as it is on disk now. Looking costs next to nothing while
    neither the charts nor the files change."""
    global _last
    directory = artifact_dir(data_root)
    sets = ocharts.sets()
    try:
        changed = directory.stat().st_mtime_ns
    except OSError:  # nothing built yet
        changed = 0
    told = (
        str(directory),
        changed,
        key is not None,
        tuple(sorted((sid, cs.sequence, len(cs.cells)) for sid, cs in sets.items())),
    )
    with _lock:
        if _last is not None and _last[0] == told:
            return _last[1]
    kept = [cs for cs in sets.values() if is_kept(cs, data_root, key)]
    found = ChartMap(charted=set(wanted(sets.values(), directory)))
    for square, want in wanted(kept, directory).items():
        if is_built(want, key):
            found.squares[square] = (want.file, want.file[0].stat().st_size)
            found.sides[square] = chartcore.mesh_square_sides(want.file, key)
        else:
            found.unfinished.update(file[1] for file, _ in want.charts)
    with _lock:
        _last = (told, found)
    return found


def is_kept(cs, data_root: Path, key: bytes | None) -> bool:
    try:
        path = mesh_path(data_root, cs.id)
    except UnusableChartSetId:
        return False
    return bool(chartcore.mesh_status(path, cs.id, cs.sequence, key=key)["usable"])


def ready_dir(directory: Path) -> Path:
    """Where chartcore keeps a boat's water, a file per square."""
    return directory / "ready"


def tidy(ocharts, directory: Path) -> list[str]:
    """Delete squares that no installed chart reaches into any more, and a
    boat's water on them. With the artifact lock held."""
    named = {square_path(directory, s).name for s in wanted(ocharts.sets().values(), directory)}
    squares = [p for p in directory.glob(f"map-*{SQUARE_SUFFIX}") if p.name not in named]
    ready = [
        p
        for p in ready_dir(directory).glob(f"map-*{READY_SUFFIX}")
        if p.name.removesuffix(READY_SUFFIX) + SQUARE_SUFFIX not in named
    ]
    # From when it was kept by trip or by chart set.
    old = list(directory.glob(f"*{READY_SUFFIX}"))
    gone = [*squares, *ready, *old]
    for path in gone:
        path.unlink(missing_ok=True)
    return [p.name for p in gone]
