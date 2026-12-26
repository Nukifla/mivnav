# SPDX-License-Identifier: GPL-2.0-only
"""Notices to mariners, a dataset provider like POI: each notices dataset names a
source (the Danish Maritime Authority's Niord feed), the source's regions it shows
and its update schedule, and keeps its own copy on disk so it serves offline.
``/notices/*`` serves every enabled dataset merged.

Modules: :mod:`.catalog` (sources and their regions), :mod:`.client` (HTTP),
:mod:`.model` (raw JSON), :mod:`.classify` and :mod:`.normalize` (raw → API shapes,
pure; the region filter), :mod:`.sanitize` (HTML), :mod:`.runtime` (pull/serve),
:mod:`.ingest` (the dataset runner), :mod:`.provider` (descriptor + params),
:mod:`.routes` (``/notices``).
"""
