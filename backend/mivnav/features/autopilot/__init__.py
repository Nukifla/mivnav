# SPDX-License-Identifier: GPL-2.0-only
"""Autopilot commands, over SignalK's v2 Autopilot API.

Only the write half lives here (:mod:`mivnav.features.autopilot.client`). The read
half is embedded in :class:`mivnav.signalk.model.VesselTracker`, because
``mivnav.signalk.model`` may not import a feature.
"""

from mivnav.features.autopilot.client import (
    DEFAULT_PILOT,
    AutopilotClient,
    AutopilotError,
    AutopilotRefused,
    AutopilotUnauthorized,
    AutopilotUnavailable,
    AutopilotUnreachable,
)

__all__ = [
    "DEFAULT_PILOT",
    "AutopilotClient",
    "AutopilotError",
    "AutopilotRefused",
    "AutopilotUnauthorized",
    "AutopilotUnavailable",
    "AutopilotUnreachable",
]
