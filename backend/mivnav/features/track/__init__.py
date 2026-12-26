# SPDX-License-Identifier: GPL-2.0-only
"""The ship's track: where the boat has been, from SignalK's History API. No
recording of our own, only a rebuildable per-day cache of SignalK's answers
(:mod:`mivnav.features.track.store`).
"""

from mivnav.features.track.client import (
    DEFAULT_HOURS,
    MAX_HOURS,
    TrackClient,
    TrackError,
    TrackRefused,
    TrackUnavailable,
    TrackUnreachable,
    TrackUnsupported,
)

__all__ = [
    "DEFAULT_HOURS",
    "MAX_HOURS",
    "TrackClient",
    "TrackError",
    "TrackRefused",
    "TrackUnavailable",
    "TrackUnreachable",
    "TrackUnsupported",
]
