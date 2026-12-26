# SPDX-License-Identifier: GPL-2.0-only
"""The ``route`` feature's config slice: whether mivnav's active leg tracks
SignalK's own reported course. SignalK, not mivnav, decides arrival.
"""

from __future__ import annotations

from pydantic import Field

from mivnav.config.base import Frozen


class NavConfig(Frozen):
    """Whether mivnav's active leg tracks SignalK's own course, and how
    closely. Read live by the watcher on every message — no ``Derived`` to
    rebuild or invalidate."""

    #: Two-way sync with SignalK's course: a matching SignalK course is adopted as a
    #: store write only, never republished. ``False`` = fully manual.
    course_sync: bool = True
    #: Distance (m) for matching a SignalK-reported course point to one of mivnav's
    #: own waypoints: the v2 Course API reports a coordinate, never a waypoint id.
    course_match_tolerance_m: float = Field(default=10.0, gt=0)
