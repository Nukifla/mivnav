# SPDX-License-Identifier: GPL-2.0-only
"""Sailing routes: the ``/routes`` HTTP surface, the route/active-leg store, and
route following (write/auto-advance to SignalK).

No re-exports here: ``mivnav.config.model`` imports ``.config``, which runs this
``__init__.py`` first, so re-exports would be an import cycle. Import submodules
directly (``.store``, ``.client``, ...).
"""
