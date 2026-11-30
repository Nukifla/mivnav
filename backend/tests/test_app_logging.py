# SPDX-License-Identifier: GPL-2.0-only
"""The server's own log handler: host and plugin INFO lines reach the
journal, other libraries' INFO chatter does not."""

from __future__ import annotations

import logging

import mivnav.api.app  # noqa: F401 — installs the handler


def _handler() -> logging.Handler:
    (h,) = [h for h in logging.getLogger().handlers if getattr(h, "_mivnav", False)]
    return h


def _passes(name: str, level: int) -> bool:
    logger = logging.getLogger(name)
    if not logger.isEnabledFor(level):
        return False
    return bool(_handler().filter(logger.makeRecord(name, level, __file__, 1, "x", (), None)))


def test_plugin_info_lines_reach_the_handler() -> None:
    # plugins load as mivnav_plugin_<name>, outside the `mivnav` tree
    assert _passes("mivnav_plugin_autorouting.routes", logging.INFO)
    assert _passes("mivnav.features.ocharts.warm", logging.INFO)


def test_other_libraries_stay_at_warning() -> None:
    assert not _passes("httpx", logging.INFO)
    assert _passes("httpx", logging.WARNING)
