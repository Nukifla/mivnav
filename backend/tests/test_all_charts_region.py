# SPDX-License-Identifier: GPL-2.0-only
"""The built-in "All charts" region: its boxes, ``GET /regions``, and that a
dataset using it resolves the charts installed at the moment it bakes."""

from __future__ import annotations

from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from mivnav.api.app import app
from mivnav.api.deps import get_runtime
from mivnav.config.model import ALL_CHARTS_REGION_ID, Region
from mivnav.data.regions import all_charts_region, chart_boxes
from mivnav.data.scheduler import DatasetScheduler
from mivnav.features.osm_world.config import DEFAULT_BAKE_DATASET_ID, default_osm_world_datasets
from mivnav.features.osm_world.ingest import OsmWorldIngestRunner, region_boxes
from mivnav.features.osm_world.sidecar import write_sidecar
from mivnav.features.poi.ingest import PoiIngestRunner
from mivnav.features.satellite.ingest import tile_range, total_tile_count, zoom_runs
from tests.conftest import isolated_runtime_at

DK = (8.0, 54.5, 13.0, 57.8)
CARIB = (-65.0, 17.0, -60.0, 19.0)


@pytest.fixture
def runtime(tmp_path):
    rt = isolated_runtime_at(tmp_path)
    yield rt
    rt.close()


@pytest.fixture
def dc(runtime):
    previous = app.dependency_overrides.get(get_runtime)
    app.dependency_overrides[get_runtime] = lambda: runtime
    yield TestClient(app)
    if previous is None:
        app.dependency_overrides.pop(get_runtime, None)
    else:
        app.dependency_overrides[get_runtime] = previous


@pytest.fixture
def charts(runtime, monkeypatch):
    """Installed chart bounds, as a list a test can append to."""
    bounds: list = []
    service = SimpleNamespace(catalog_entries=lambda: [{"bounds": list(b)} for b in bounds])
    monkeypatch.setattr(runtime, "_ocharts_service", lambda: service)
    return bounds


def _declare(runtime, **kw):
    runtime.patch_config(
        {
            "datasets": [
                {"id": "a", "provider": "poi", "name": "A", "region_id": ALL_CHARTS_REGION_ID, **kw}
            ]
        }
    )


def test_chart_boxes_drops_contained_and_duplicate_boxes():
    assert chart_boxes([DK, DK, (10.0, 55.0, 11.0, 56.0), CARIB]) == (DK, CARIB)


def test_chart_boxes_splits_at_the_antimeridian_and_drops_empty_boxes():
    assert chart_boxes([(170.0, -20.0, -170.0, -10.0), (5.0, 5.0, 5.0, 6.0)]) == (
        (170.0, -20.0, 180.0, -10.0),
        (-180.0, -20.0, -170.0, -10.0),
    )


def test_no_charts_is_no_region_rather_than_the_default_one():
    assert all_charts_region([]) is None


def test_the_reserved_id_cannot_be_a_stored_region():
    with pytest.raises(ValueError, match="invalid region id"):
        Region(id=ALL_CHARTS_REGION_ID, name="X", country="DK")


def test_regions_lists_all_charts_first_even_with_no_charts(runtime, dc, charts):
    body = dc.get("/regions").json()["regions"]
    assert [r["id"] for r in body] == [ALL_CHARTS_REGION_ID, "solent"]
    assert body[0]["bboxes"] == [] and body[0]["builtin"] is True
    charts.append(DK)
    assert len(dc.get("/regions").json()["regions"][0]["bboxes"]) == 1
    assert all(r.id != ALL_CHARTS_REGION_ID for r in runtime.config.get().regions)


def test_a_chart_installed_later_is_in_the_next_bake(runtime, dc, charts, monkeypatch):
    baked = []
    monkeypatch.setattr(PoiIngestRunner, "ingest", lambda self, **kw: baked.append(kw["bboxes"]))
    _declare(runtime)
    charts.append(DK)
    assert dc.post("/datasets/a/ingest").status_code == 200
    charts.append(CARIB)
    assert dc.post("/datasets/a/ingest").status_code == 200
    assert baked == [(DK,), (DK, CARIB)]


def test_baking_with_no_charts_is_refused(runtime, dc, charts):
    _declare(runtime)
    r = dc.post("/datasets/a/ingest")
    assert r.status_code == 422
    assert "no charts are installed" in r.json()["detail"]


def test_scheduler_bakes_on_the_first_sweep_after_a_chart_arrives(runtime, charts, monkeypatch):
    baked = []
    monkeypatch.setattr(PoiIngestRunner, "ingest", lambda self, **kw: baked.append(kw["bboxes"]))
    _declare(runtime, schedule="ttl", ttl_s=1e6)
    scheduler = DatasetScheduler(runtime)
    scheduler.tick()
    assert baked == []
    charts.append(DK)
    scheduler.tick()
    assert baked == [(DK,)]


def test_satellite_bakes_each_tile_once_and_skips_the_gap():
    near = (9.0, 55.0, 14.0, 58.0)  # overlaps DK
    boxes = (DK, near, CARIB)
    for z in (0, 3, 8):
        tiles = [(x, y) for x, lo, hi in zoom_runs(boxes, z) for y in range(lo, hi + 1)]
        want = set()
        for b in boxes:
            x0, y0, x1, y1 = tile_range(b, z)
            want |= {(x, y) for x in range(x0, x1 + 1) for y in range(y0, y1 + 1)}
        assert len(tiles) == len(set(tiles))
        assert set(tiles) == want
        assert total_tile_count(boxes, z, z) == len(want)


def test_overpass_fetches_each_box_not_the_enclosing_one(tmp_path, monkeypatch):
    from mivnav.features.poi import overpass
    from mivnav.features.poi.store import PoiStore

    fetched = []
    monkeypatch.setattr(overpass, "fetch_pois", lambda http, tile, **kw: fetched.append(tile) or [])
    runner = PoiIngestRunner(PoiStore(tmp_path))
    target = SimpleNamespace(set_id="a")
    runner._fetch_bbox_tiled((DK, CARIB), ("http://x",), target)
    assert fetched == [*overpass.split_bbox(DK), *overpass.split_bbox(CARIB)]


@pytest.fixture
def basemap(runtime, charts, monkeypatch):
    """A scheduler over a new boat's basemap datasets, and the boxes of each bake it
    starts. ``finish()`` writes what a finished bake leaves on disk."""
    baked: list = []
    monkeypatch.setattr(
        OsmWorldIngestRunner, "ingest", lambda self, **kw: baked.append(region_boxes(kw["region"]))
    )
    runtime.patch_config(
        {"datasets": [d for d in default_osm_world_datasets() if d["id"] == DEFAULT_BAKE_DATASET_ID]}
    )

    def finish():
        directory = runtime.config.get().data_root / "osm_world" / DEFAULT_BAKE_DATASET_ID
        directory.mkdir(parents=True, exist_ok=True)
        write_sidecar(
            directory, directory.name, name="A", source_url="x", max_zoom=12, boxes=baked[-1]
        )

    return SimpleNamespace(scheduler=DatasetScheduler(runtime), baked=baked, finish=finish)


def test_the_basemap_downloads_by_itself_for_each_new_chart_area(charts, basemap):
    basemap.scheduler.tick()
    assert basemap.baked == []  # no charts yet
    charts.append(DK)
    basemap.scheduler.tick()
    charts.append(CARIB)  # still installing: wait for the last one
    basemap.scheduler.tick()
    assert basemap.baked == []
    basemap.scheduler.tick()
    assert basemap.baked == [(DK, CARIB)]
    basemap.finish()
    charts.append((10.0, 55.0, 11.0, 56.0))  # inside DK
    charts.remove(CARIB)
    for _ in range(3):
        basemap.scheduler.tick()
    assert len(basemap.baked) == 1  # nothing missing
    charts.append((20.0, 55.0, 22.0, 57.0))
    basemap.scheduler.tick()
    basemap.scheduler.tick()
    assert basemap.baked[1:] == [(DK, (20.0, 55.0, 22.0, 57.0))]


def test_a_failed_basemap_download_is_not_repeated_on_every_sweep(charts, basemap):
    charts.append(DK)
    for _ in range(4):  # never finishes
        basemap.scheduler.tick()
    assert len(basemap.baked) == 1
    charts.append(CARIB)  # a new area doesn't wait out the retry
    basemap.scheduler.tick()
    basemap.scheduler.tick()
    assert len(basemap.baked) == 2


def test_the_coarse_world_map_downloads_without_any_charts(runtime, monkeypatch):
    started = []
    monkeypatch.setattr(OsmWorldIngestRunner, "ingest", lambda self, **kw: started.append(kw))
    runtime.patch_config({"datasets": list(default_osm_world_datasets())})
    DatasetScheduler(runtime).tick()
    assert started == [{"min_zoom": None, "max_zoom": 6, "region": None}]


def test_saving_data_holds_back_the_basemap(runtime, charts, basemap):
    runtime.patch_config({"network": {"save_data": True}})
    charts.append(DK)
    for _ in range(3):
        basemap.scheduler.tick()
    assert basemap.baked == []
