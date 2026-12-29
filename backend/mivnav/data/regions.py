# SPDX-License-Identifier: GPL-2.0-only
"""The built-in "All charts" region: the area of every installed, enabled chart set.
Computed from the live stores each time it is asked for and never stored, so a chart
installed today is covered by the next dataset update.
"""

from __future__ import annotations

from collections.abc import Iterable, Sequence

from mivnav.config.model import ALL_CHARTS_REGION_ID, BBox, Region

Box = tuple[float, float, float, float]

ALL_CHARTS_REGION_NAME = "All charts"


def chart_boxes(bounds: Iterable[Sequence[float]]) -> tuple[Box, ...]:
    """Chart bounds ``(w, s, e, n)`` as region boxes: clamped to the globe,
    split at the antimeridian, empty ones dropped, and any box lying wholly
    inside another left out (its area is already covered)."""
    boxes: list[Box] = []
    for w, s, e, n in bounds:
        w, e = max(w, -180.0), min(e, 180.0)
        s, n = max(s, -90.0), min(n, 90.0)
        spans = [(w, e)] if w <= e else [(w, 180.0), (-180.0, e)]
        boxes.extend((lo, s, hi, n) for lo, hi in spans if lo < hi and s < n)
    unique = list(dict.fromkeys(boxes))
    return tuple(
        b
        for b in unique
        if not any(
            o != b and o[0] <= b[0] and o[1] <= b[1] and o[2] >= b[2] and o[3] >= b[3]
            for o in unique
        )
    )


#: Degrees a chart may stick out of the baked area before that counts as a new area:
#: a chart update often moves a set's edge a little.
EDGE_SLACK = 0.05


def covers(baked: Sequence[Box], wanted: Iterable[Box]) -> bool:
    """Whether each ``wanted`` box lies inside one of ``baked``."""
    return all(
        any(
            b[0] - EDGE_SLACK <= w[0]
            and b[1] - EDGE_SLACK <= w[1]
            and b[2] + EDGE_SLACK >= w[2]
            and b[3] + EDGE_SLACK >= w[3]
            for b in baked
        )
        for w in wanted
    )


def all_charts_region(bounds: Iterable[Sequence[float]]) -> Region | None:
    """The "All charts" region over ``bounds``, or ``None`` with no charts."""
    boxes = chart_boxes(bounds)
    if not boxes:
        return None
    region = Region(
        id="all-charts",
        name=ALL_CHARTS_REGION_NAME,
        bboxes=tuple(
            BBox(min_lon=w, min_lat=s, max_lon=e, max_lat=n) for w, s, e, n in boxes
        ),
    )
    # A reserved id that `Region` validation rejects for ordinary regions.
    return region.model_copy(update={"id": ALL_CHARTS_REGION_ID})
