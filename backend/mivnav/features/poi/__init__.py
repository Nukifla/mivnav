# SPDX-License-Identifier: GPL-2.0-only
"""OSM POI overlay: pre-baked ``.pmtiles`` archives served as a top-most annotation
layer, over :mod:`mivnav.charts`' registry, archive reader and ETag/gzip serving.
"""

from mivnav.features.poi.store import PoiSet, PoiStore

__all__ = ["PoiSet", "PoiStore"]
