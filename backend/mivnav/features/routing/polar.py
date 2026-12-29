# SPDX-License-Identifier: GPL-2.0-only
"""The boat's speed under sail, by wind and angle: the made-up one, and reading
one from the tables other programs write.

Two layouts, both in knots and degrees:

- a table, angles down and winds across (or turned round), its corner empty,
  ``0`` or a name such as ``twa/tws``;
- a line per wind: the wind, then angle and speed in turn.

A speed of 0 off the wind means "not known" in tables learned under way; such
gaps are filled from what is around them.
"""

from __future__ import annotations

import re

import numpy as np

from .config import MOST_ANGLES, MOST_KN, MOST_WINDS, Polar

#: Closer to the wind than this, 0 is a speed.
_POINTS = 25.0


class BadPolar(ValueError):
    """Not a polar; the text says why."""


#: A cruising boat of 10-12 m, for who has no polar.
STANDARD = Polar(
    name="Typical cruising boat, 10 to 12 m",
    winds_kn=[6.0, 10.0, 16.0, 20.0],
    angles=[0.0, 30.0, 38.0, 45.0, 90.0, 120.0, 150.0, 180.0],
    speeds_kn=[
        [0.0, 0.1, 3.4, 4.2, 5.3, 4.9, 3.7, 3.1],
        [0.0, 0.1, 4.7, 5.9, 6.9, 6.8, 5.7, 4.9],
        [0.0, 0.1, 5.3, 6.6, 7.6, 7.8, 7.3, 6.7],
        [0.0, 0.1, 5.4, 6.7, 7.8, 8.2, 7.8, 7.3],
    ],
)


def _cells(text: str) -> list[list[str]]:
    lines = [line.strip("\r\n ") for line in text.lstrip("\ufeff").splitlines()]
    lines = [line for line in lines if line.strip() and line.lstrip()[0] not in "#!"]
    if not lines:
        raise BadPolar("the file is empty")
    for mark in ("\t", ";", ","):
        if all(mark in line for line in lines[:3]):
            return [[c.strip().strip('"') for c in line.split(mark)] for line in lines]
    return [line.split() for line in lines]


def _number(cell: str) -> float:
    """NaN for an empty cell or a word."""
    try:
        return float(cell.replace(",", "."))
    except ValueError:
        return float("nan")


def _table(cells: list[list[str]]) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Winds, angles, and speeds by both."""
    corner = cells[0][0].lower()
    wide = len(cells[0])
    # A wind may be "6kn"; what else has a name, such as how often it was seen, is not one.
    head = np.array([_number(re.sub(r"\s*(kn|kts?|°)$", "", c.lower())) for c in cells[0][1:]])
    rows = [[_number(c) for c in (r + [""] * wide)[:wide]] for r in cells[1:]]
    body = np.array([r for r in rows if np.isfinite(r[0])], dtype=float).reshape(-1, wide)
    side, speeds = body[:, 0], body[:, 1:]
    keep = np.isfinite(head)
    head, speeds = head[keep], speeds[:, keep]
    if not len(head) or not len(side):
        raise BadPolar("no table of winds and angles found")
    first = re.match(r"\W*(twa|tws|awa)", corner)
    turned = first[1] == "tws" if first else head.max() > 90 >= side.max()
    return (side, head, speeds) if turned else (head, side, speeds.T)


def _lines(cells: list[list[str]]) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    found: dict[float, dict[float, float]] = {}
    for row in cells:
        v = [_number(c) for c in row]
        pairs = [(a, s) for a, s in zip(v[1::2], v[2::2]) if np.isfinite(a) and np.isfinite(s)]
        if np.isfinite(v[0]) and pairs:
            found.setdefault(v[0], {}).update(pairs)
    if not found:
        raise BadPolar("no table of winds and angles found")
    winds = sorted(found)
    angles = sorted({a for row in found.values() for a in row})
    speeds = [[found[w].get(a, np.nan) for a in angles] for w in winds]
    return np.array(winds), np.array(angles), np.array(speeds)


def _is_lines(cells: list[list[str]]) -> bool:
    """A wind, then pairs: the angles in them rise, and lines do not share them as
    a table's heading would."""
    v = [_number(c) for c in cells[0] if c]
    if len(v) < 5 or len(v) % 2 == 0 or not np.isfinite(v).all() or v[0] == 0:
        return False
    angles, speeds = v[1::2], v[2::2]
    return all(a < b for a, b in zip(angles, angles[1:])) and max(speeds) < max(angles)


def _filled(winds: np.ndarray, angles: np.ndarray, speeds: np.ndarray) -> np.ndarray:
    """Gaps (NaN) from their neighbours: between two winds, then between two angles,
    then outwards."""
    out = speeds.copy()

    def between(at: np.ndarray, line: np.ndarray) -> np.ndarray:
        known = np.isfinite(line)
        if known.sum() < 2:
            return line
        return np.where(known, line, np.interp(at, at[known], line[known], np.nan, np.nan))

    for j in range(len(angles)):
        out[:, j] = between(winds, out[:, j])
    for i in range(len(winds)):
        out[i] = between(angles, out[i])
    for j in range(len(angles)):
        known = np.flatnonzero(np.isfinite(out[:, j]))
        if len(known):
            low, high = known[0], known[-1]
            out[:low, j] = out[low, j] * winds[:low] / winds[low]
            out[high + 1 :, j] = out[high, j]
    for i in range(len(winds)):
        known = np.isfinite(out[i])
        out[i] = np.interp(angles, angles[known], out[i][known])
    return out


def read_polar(text: str, name: str) -> tuple[Polar, int]:
    """The polar in a file's text, and how many per cent of it was filled in. Or
    :class:`BadPolar`."""
    cells = _cells(text)
    winds, angles, speeds = _lines(cells) if _is_lines(cells) else _table(cells)
    # The other tack, and lines about calm, say nothing new.
    speeds = speeds[np.ix_(winds > 0, (angles >= 0) & (angles <= 180))]
    winds, angles = winds[winds > 0], angles[(angles >= 0) & (angles <= 180)]
    winds, at = np.unique(winds, return_index=True)
    speeds = speeds[at]
    angles, at = np.unique(angles, return_index=True)
    speeds = speeds[:, at]
    if len(winds) > MOST_WINDS or len(angles) > MOST_ANGLES:
        raise BadPolar("the table is too large for a polar")
    if len(winds) and winds[-1] > 150:
        raise BadPolar("it has winds above 150 kn")
    if np.nanmax(speeds, initial=0.0) > MOST_KN or np.nanmin(speeds, initial=0.0) < 0:
        raise BadPolar(f"it has speeds outside 0 to {MOST_KN:.0f} kn")
    speeds[(speeds == 0) & (angles >= _POINTS)] = np.nan
    some = np.isfinite(speeds) & (speeds > 0)
    speeds, winds, some = speeds[some.any(1)], winds[some.any(1)], some[some.any(1)]
    used = angles[some.any(0)]
    if len(winds) < 2 or len(used) < 3:
        raise BadPolar("it needs speeds for at least 2 winds and 3 angles")
    if used[-1] < 90:
        raise BadPolar("it has no speeds from the beam aft")
    off = angles >= _POINTS
    filled = 1.0 - some[:, off].mean()
    if angles[-1] < 180:
        angles, speeds = np.append(angles, 180.0), np.insert(speeds, len(angles), np.nan, axis=1)
    from_ = angles >= used[0]
    angles, speeds = angles[from_], np.round(_filled(winds, angles[from_], speeds[:, from_]), 2)
    # Closer to the wind than the closest speed it falls to nothing within 10 degrees,
    # rather than have the boat point higher.
    before = [a for a in (0.0, used[0] - 10) if a < used[0] and a >= 0]
    angles = np.concatenate([sorted(set(before)), angles])
    speeds = np.hstack([np.zeros((len(winds), len(angles) - speeds.shape[1])), speeds])
    return (
        Polar(
            name=name.strip()[:80] or "Polar",
            winds_kn=winds.tolist(),
            angles=angles.tolist(),
            speeds_kn=speeds.tolist(),
        ),
        round(100 * filled),
    )
