# SPDX-License-Identifier: GPL-2.0-only
"""The autopilot's live state, folded from the SignalK delta stream.

The command client is :mod:`mivnav.features.autopilot.client`. This half is embedded
in :class:`mivnav.signalk.model.VesselTracker`; as part of the feature it would make
``mivnav.signalk`` import a feature, which ``backend/.importlinter`` forbids.
"""

from .model import Autopilot, AutopilotState

__all__ = [
    "Autopilot",
    "AutopilotState",
]
