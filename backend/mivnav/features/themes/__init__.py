# SPDX-License-Identifier: GPL-2.0-only
"""The ``themes`` feature: the visual palettes, served as data.

Nothing here is cached for the life of the process, so editing a theme JSON takes
effect on the next request. ``~/.config/mivnav/themes/<id>.json`` shadows a built-in
palette of the same id.
"""
