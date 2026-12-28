# SPDX-License-Identifier: GPL-2.0-only
"""What the charts call a spot on the water. Pure: it is given what
``chartcore.Cell.names_near`` finds in the cells charting the spot.

Charts name far more than places: traffic systems, ferry lines, nature reserves,
windmills. Only what one would say to say where one is counts here.
"""

from __future__ import annotations

import re
from collections.abc import Sequence
from dataclasses import dataclass

#: How far around a spot is looked, metres.
REACH_M = 4000.0

#: ``(acronym, name, distance_m, area_km2, is_lighthouse)``.
Named = tuple[str, str, float, float, bool]

_WATER = {"SEAARE", "RIVERS", "DRGARE", "FAIRWY", "ACHARE", "LAKARE", "CANALS"}
_LAND = {"LNDRGN", "BUAARE", "LNDARE"}
_MARKS = ("BOY", "BCN")

_MARK_M = 150.0
_BRIDGE_M = 150.0
_LIGHT_M = 500.0
#: Nearer than this one is off a reef or a bay; off a headland or a village; off
#: an island.
_OFF_WATER_M = 900.0
_OFF_LAND_M = 1500.0
_OFF_ISLAND_M = REACH_M

#: A bay or a reef says where one is; larger water only roughly.
_SMALL_KM2 = 30.0
#: Larger land is no place to be off.
_ISLAND_KM2 = 600.0
_ISLET_KM2 = 2.0

_NO_PLACE = re.compile(r"traffic|separation|\bVTS\b|\bTSS\b|\bsector\b", re.I)
#: Leading lights: named after what they lead to, and there are two.
_LEADING = re.compile(r"forfyr|bagfyr|overfyr|underfyr|unterfeuer|oberfeuer|leading|\b(front|rear)\b", re.I)
_NUMBERED = re.compile(r"\d|^\W*\w{1,3}\W*$")
_LONGEST = 40
#: Not at the start of a name.
_SMALL_WORDS = {
    "af", "am", "an", "and", "ved", "der", "den", "des", "die", "for", "fra", "i",
    "im", "mellem", "nord", "of", "og", "syd", "the", "til", "und", "vest", "von", "øst",
}  # fmt: skip


@dataclass(frozen=True)
class ChartNames:
    """``None``: nothing of the kind there."""

    #: Of what is right there: a bridge, a mark, a light, a small bay or reef.
    close: str | None = None
    #: "Off" the nearest headland, island, village or reef.
    around: str | None = None
    #: The sea, sound or fjord it is in.
    sea: str | None = None


def tidy(name: str, short: int = 3) -> str:
    """As one writes it: charts have the names of waters in capitals. Fewer than
    ``short`` letters are an abbreviation."""
    name = " ".join(name.split())
    letters = [c for c in name if c.isalpha()]
    if re.match(r"NO\.? ?\d", name):
        return "No" + name[2:]
    if len(letters) < short or not name.isupper():
        return name
    words = [w if i and w in _SMALL_WORDS else _capital(w) for i, w in enumerate(name.lower().split(" "))]
    return " ".join(words)


def _capital(word: str) -> str:
    return re.sub(r"(^|[-(/])(\w)", lambda m: m[1] + m[2].upper(), word)


def names_at(cells: Sequence[Sequence[Named]]) -> ChartNames:
    """``cells``: what each cell charting the spot has, the finest first."""
    cells = [[n for n in cell if _says_where(n)] for cell in cells]
    all_of_them = [n for cell in cells for n in cell]
    # A cell shows only its own piece of a sea.
    size: dict[str, float] = {}
    for _, name, _, km2, _ in all_of_them:
        size[_key(name)] = max(size.get(_key(name), 0.0), km2)

    def km2(n: Named) -> float:
        return size[_key(n[1])]

    # A coarse chart draws a bay or a reef too roughly where a finer one has any.
    inside: list[Named] = []
    for cell in cells:
        inside = sorted((n for n in cell if n[0] in _WATER and n[2] <= 0.0), key=km2)
        if inside:
            break

    close = _right_there(all_of_them)
    if close is None and inside and km2(inside[0]) < _SMALL_KM2:
        close = _water(inside[0])
    seas = [n for n in inside if km2(n) >= _SMALL_KM2] or inside
    return ChartNames(
        close=close,
        around=_off(all_of_them, km2),
        sea=_water(seas[0]) if seas else None,
    )


def _says_where(n: Named) -> bool:
    return 1 < len(n[1].strip()) <= _LONGEST and not _NO_PLACE.search(n[1])


def _key(name: str) -> str:
    return tidy(name).casefold()


def _right_there(names: Sequence[Named]) -> str | None:
    def nearest(within_m: float, wanted) -> Named | None:
        # Of the same thing in two cells the finest comes first.
        return min((n for n in names if n[2] <= within_m and wanted(n)), key=lambda n: n[2], default=None)

    if n := nearest(_BRIDGE_M, lambda n: n[0] == "BRIDGE"):
        return tidy(n[1])
    if n := nearest(_MARK_M, lambda n: n[0].startswith(_MARKS)):
        what = "Buoy" if n[0].startswith("BOY") else "Beacon"
        name = tidy(n[1], short=4)
        return f"{what} {name}" if _NUMBERED.search(name) else name
    if n := nearest(_LIGHT_M, lambda n: n[4] and not _LEADING.search(n[1])):
        return tidy(n[1]) if n[2] <= _MARK_M else f"Off {tidy(n[1])}"
    return None


def _water(n: Named) -> str:
    name = tidy(n[1])
    return f"Anchorage {name}" if n[0] == "ACHARE" and _NUMBERED.search(name) else name


def _off(names: Sequence[Named], km2) -> str | None:
    def counts(n: Named) -> bool:
        if n[0] == "LNDARE":
            # An islet is only a place to be off when one is near it.
            far = _OFF_ISLAND_M if km2(n) >= _ISLET_KM2 else _OFF_LAND_M
            return n[2] <= far and km2(n) < _ISLAND_KM2
        if n[0] in _LAND:
            return n[2] <= _OFF_LAND_M
        return n[0] in _WATER and n[0] != "ACHARE" and 0.0 < n[2] <= _OFF_WATER_M and km2(n) < _SMALL_KM2

    n = min(filter(counts, names), key=lambda n: n[2], default=None)
    if n is None:
        return None
    return tidy(n[1]) if n[2] <= 0.0 else f"Off {tidy(n[1])}"
