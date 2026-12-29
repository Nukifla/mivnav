# SPDX-License-Identifier: GPL-2.0-only
"""Autorouting (beta): a hazard-avoiding passage between two points, on the installed
charts.

- :mod:`.routes`: ``POST /routing/plan``, route verification, and the
  feature's registration;
- :mod:`.artifact_build`, :mod:`.autobuild`: the background build of the
  routing map (:mod:`.chart_map`), kept sealed under
  ``data_root/routing/mivnav/``; :mod:`.ready` keeps it open for this boat;
- :mod:`.mesh_plan`, :mod:`.sailing`: a route on it, by the wind too;
- :mod:`.config`: its settings, ``Config.routing``.

The search itself is chartcore's (``chartcore/src/routing``,
``chartcore/src/mivnav``); the hazard-index caches it reads through are the
o-charts service's. The route planner on screen is
``frontend/src/features/routing``.
"""
