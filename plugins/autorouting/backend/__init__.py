# SPDX-License-Identifier: GPL-2.0-only
"""Autorouting for mivnav — a plugin (see the host's ``mivnav.plugins``).

- the ``routing`` feature (:mod:`.routes`): ``POST /routing/plan`` (a
  hazard-avoiding passage between two points, on the boat's own installed
  charts, through one of several engines — chartcore's raster/graph/
  artifact/mivnav searches or a signalk-routeiq instance), route
  verification, and the background build of the precomputed ``.mivnav``
  routing artifact (:mod:`.artifact_build`);
- its settings in ``config.json`` under ``plugins.autorouting``
  (:mod:`.config`).

The routing engines themselves stay in the host's ``chartcore``; so do the
RouteIQ credentials (``Config.credentials.routeiq``) and the o-charts
service's hazard-index caches this plugin reads through.

Keep this module's imports to the host's plugin kernel: everything else is
imported lazily, once the host asks.
"""

from __future__ import annotations

import logging

from mivnav.plugins import Plugin

# The host gives only its own ``mivnav`` logger a handler (``mivnav.api.app``);
# this package's loggers (``mivnav_plugin_autorouting.*``) are not under it,
# so with no handler anywhere their INFO lines fell to ``logging.lastResort``
# (WARNING and up only) and never reached the journal — the sealer's and the
# build's included. Same handler and format as the host's. ``hazards`` keeps
# its own (it does not propagate).
_log = logging.getLogger(__name__)
if not _log.handlers:
    _handler = logging.StreamHandler()
    _handler.setFormatter(logging.Formatter("%(levelname)s %(name)s: %(message)s"))
    _log.addHandler(_handler)
    _log.setLevel(logging.INFO)
    # The host now also logs plugin INFO through a root handler; not
    # propagating keeps each line from printing twice.
    _log.propagate = False


def _features():
    from .routes import FEATURE

    return (FEATURE,)


def _migrate(raw):
    from .config import migrate_config

    return migrate_config(raw)


PLUGIN = Plugin(
    id="autorouting",
    label="Autorouting",
    features=_features,
    migrate_config=_migrate,
)
