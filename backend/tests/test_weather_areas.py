# SPDX-License-Identifier: GPL-2.0-only
"""Forecast areas: the grid maths, the merged range reads, the packed file and
the routes, against synthetic ``.om`` files served from memory."""

from __future__ import annotations

import re
from datetime import datetime, timedelta, timezone

import httpx
import numpy as np
import pytest
from fastapi.testclient import TestClient
from omfiles import OmFileWriter

from mivnav.api.app import app
from mivnav.api.deps import get_runtime
from mivnav.config.base import dataset_dir
from mivnav.features.weather import areafetch as F
from mivnav.features.weather import areapack, currents
from mivnav.features.weather.areaingest import AREA_FILE, WeatherAreaIngestRunner, step_times
from mivnav.features.weather.currents import CURRENTS_FILE
from mivnav.features.weather.winds import winds
from tests.conftest import isolated_runtime_at

BASE = "https://example.test"
RUN = datetime(2026, 12, 28, 6, tzinfo=timezone.utc)
TIMES = tuple(RUN + timedelta(hours=3 * i) for i in range(4))
BOX = (9.0, 54.0, 14.0, 58.5)


# -- grids --------------------------------------------------------------------


def test_the_9km_grid_is_ecmwfs_o1280():
    # 1280 rows per half of the globe, 20 points nearest the pole, 4 more each row.
    row = [20 + 4 * min(y, 2559 - y) for y in range(2560)]
    for y in (0, 1, 500, 1279, 1280, 1281, 2000, 2559):
        assert F.O1280.nx(y) == row[y]
        assert F.O1280.offset(y) == sum(row[:y])
    assert sum(row) == 6599680


def test_segments_wrap_round_the_row():
    assert F._segments(-2, 1, 10) == [(8, 10), (0, 2)]
    assert F._segments(3, 5, 10) == [(3, 6)]
    assert F._segments(8, 11, 10) == [(8, 10), (0, 2)]


def test_25km_keeps_the_models_own_points():
    g = F.out_grid((9.1, 54.1, 14.0, 58.4), F.DETAILS["25km"])
    assert (g.west, g.south, g.dlon) == (9.0, 54.0, 0.25)
    assert g.lons[-1] >= 14.0 and g.lats[-1] >= 58.4


def test_estimate_grows_with_area_detail_and_waves():
    fine, coarse = F.DETAILS["9km"], F.DETAILS["25km"]
    small = F.estimate_bytes(BOX, fine)
    assert F.estimate_bytes(BOX, coarse) < small
    assert F.estimate_bytes(BOX, fine, extras=["waves"]) > small
    assert F.estimate_bytes((-4, 51, 30, 66), fine) > 4 * small


# -- gust steps ---------------------------------------------------------------


def _hours(*spans) -> tuple[datetime, ...]:
    return tuple(RUN + timedelta(hours=h) for a, b, s in spans for h in range(a, b, s))


def test_step_times_match_the_real_runs():
    short = _hours((0, 145, 3))
    long = _hours((0, 145, 3), (150, 361, 6))
    assert step_times(short, 30) == _hours((3, 91, 3))
    assert step_times(long, 66) == _hours((3, 91, 3), (150, 361, 6))
    assert step_times(short, 48) == short[1:]
    assert step_times(short, 17) is None


# -- packing ------------------------------------------------------------------


def test_pack_round_trip_keeps_values_and_gaps():
    g = F.OutGrid(9, 54, 0.25, 0.25, 3, 2)
    u = np.linspace(-20, 20, 24, dtype=np.float32).reshape(4, 2, 3)
    u[1, 0, 0] = np.nan
    storm = np.full((4, 2, 3), 90.0, np.float32)
    bearing = np.full((4, 2, 3), 359.9, np.float32)
    data = areapack.pack(
        {"times": [0, 1, 2, 3]},
        g,
        [
            ("u", *areapack.quantise(u, step=0.25, signed=True)),
            ("gust", *areapack.quantise(storm, step=0.25)),
            ("dir", *areapack.quantise(bearing, step=1.5, top=360.0)),
        ],
    )
    header, out = areapack.unpack(data)
    assert header["grid"]["nx"] == 3
    np.testing.assert_allclose(out["u"], u, atol=0.126)
    np.testing.assert_allclose(out["gust"], storm, atol=0.25)  # not clipped at 63.5
    np.testing.assert_allclose(out["dir"], 0.0)


# -- end to end over fake files -----------------------------------------------


def _field(lat, lon, t):
    """Linear, so bilinear resampling must reproduce it exactly."""
    return 0.2 * (lat - 56) + 0.3 * (lon - 11) + 0.5 * t


class Upstream:
    """``data_run/`` in memory, counting what is asked for."""

    def __init__(self, tmp_path):
        self.files: dict[str, bytes] = {}
        self.requests: list[tuple[str, str]] = []
        self.reference = RUN
        lat, lon = np.meshgrid(-90 + np.arange(721) * 0.25, -180 + np.arange(1440) * 0.25, indexing="ij")
        cube = np.stack([_field(lat, lon, t) for t in range(4)], -1).astype(np.float32)
        self._add(tmp_path, "ecmwf_ifs025", "wind_u_component_10m", cube)
        self._add(tmp_path, "ecmwf_ifs025", "wind_v_component_10m", -cube)
        self._add(tmp_path, "ecmwf_ifs025", "wind_gusts_10m", np.abs(cube[..., 1:]))
        self._add(tmp_path, "ecmwf_ifs025", "precipitation", np.full_like(cube[..., 1:], 6.0))
        self._add(tmp_path, "ecmwf_ifs025", "temperature_2m", cube - 10)
        self._add(tmp_path, "ecmwf_ifs025", "pressure_msl", np.full_like(cube, 987.5))
        sea = np.full_like(cube, 2.0)
        sea[lat > 57] = np.nan
        self._add(tmp_path, "ecmwf_wam025", "wave_height", sea)
        self._add(tmp_path, "ecmwf_wam025", "wave_period", sea)
        # Either side of north: a plain average would point south.
        turn = np.where((np.arange(1440) % 2 == 0)[None, :, None], 359.0, 1.0)
        self._add(tmp_path, "ecmwf_wam025", "wave_direction", np.broadcast_to(turn, cube.shape))
        # Land in the west of the box.
        flow = np.where((lon < 10)[..., None], np.nan, cube * 0 + 0.5)
        self._add(tmp_path, "meteofrance_currents", "ocean_u_current", flow)
        self._add(tmp_path, "meteofrance_currents", "ocean_v_current", flow * np.arange(4))

    def _add(self, tmp_path, model, name, cube):
        path = tmp_path / f"{model}-{name}.om"
        w = OmFileWriter(str(path))
        var = w.write_array(
            np.ascontiguousarray(cube, np.float32),
            chunks=(1, 20, cube.shape[2]), scale_factor=100.0, add_offset=0.0,
        )
        w.close(var)
        self.files[f"/data_run/{model}/2026/12/28/0600Z/{name}.om"] = path.read_bytes()

    def __call__(self, request: httpx.Request) -> httpx.Response:
        path = request.url.path
        self.requests.append((request.method, path))
        if path.endswith("latest.json"):
            times = [t.strftime("%Y-%m-%dT%H:%MZ") for t in TIMES]
            ref = self.reference.strftime("%Y-%m-%dT%H:%M:%SZ")
            return httpx.Response(200, json={"reference_time": ref, "valid_times": times})
        body = self.files.get(path)
        if body is None:
            return httpx.Response(404)
        if request.method == "HEAD":
            return httpx.Response(200, headers={"content-length": str(len(body))})
        a, b = map(int, re.fullmatch(r"bytes=(\d+)-(\d+)", request.headers["range"]).groups())
        return httpx.Response(206, content=body[a : b + 1])


@pytest.fixture
def upstream(tmp_path):
    folder = tmp_path / "upstream"
    folder.mkdir()
    return Upstream(folder)


def _bake(upstream, folder, *, extras=()):
    runner = WeatherAreaIngestRunner(folder, httpx.Client(transport=httpx.MockTransport(upstream)))
    runner.ingest(BOX, "25km", extras=extras, base_url=BASE)
    runner._thread.join(30)
    return runner.status()


def test_a_download_reproduces_the_field(upstream, tmp_path):
    status = _bake(upstream, tmp_path / "wx", extras=["waves", "rain", "visibility", "temperature", "pressure"])
    assert status["state"] == "done", status["error"]
    header, out = areapack.unpack((tmp_path / "wx" / AREA_FILE).read_bytes())
    grid = header["grid"]
    lat = grid["south"] + np.arange(grid["ny"])[:, None] * grid["dlat"]
    lon = grid["west"] + np.arange(grid["nx"])[None, :] * grid["dlon"]
    for t in range(4):
        np.testing.assert_allclose(out["wind_u"][t], _field(lat, lon, t), atol=0.14)
        np.testing.assert_allclose(out["wind_v"][t], -_field(lat, lon, t), atol=0.14)
    assert np.isnan(out["gust"][0]).all()  # no gust at the start of a run
    np.testing.assert_allclose(out["gust"][2], np.abs(_field(lat, lon, 2)), atol=0.14)
    assert np.isnan(out["wave_height"][:, grid["ny"] - 1]).all()
    assert np.isfinite(out["wave_height"][:, 0]).all()
    hours = (TIMES[1] - TIMES[0]).total_seconds() / 3600
    np.testing.assert_allclose(out["rain"][1:], 6 / hours, atol=0.06)
    np.testing.assert_allclose(out["temperature"][3], _field(lat, lon, 3) - 10, atol=0.27)
    np.testing.assert_allclose(out["pressure"], 987.5, atol=0.01)
    assert "visibility" not in out  # 9 km only


def test_pressure_in_pascals_and_far_sight():
    from mivnav.features.weather.areaingest import _hpa, _km

    assert _hpa(np.array([98750.0]))[0, 0] == 987.5
    assert _km(np.array([64000.0, 300.0]))[:, 0].tolist() == [50.0, 0.3]


def test_adding_an_extra_downloads_the_same_run_again(upstream, tmp_path):
    _bake(upstream, tmp_path / "wx")
    assert _bake(upstream, tmp_path / "wx", extras=["rain"])["state"] == "done"
    header, _ = areapack.unpack((tmp_path / "wx" / AREA_FILE).read_bytes())
    assert "rain" in [v["name"] for v in header["variables"]]


def test_reads_are_merged(upstream, tmp_path):
    _bake(upstream, tmp_path / "wx")
    gets = [p for m, p in upstream.requests if m == "GET" and p.endswith("wind_u_component_10m.om")]
    # 19 rows of 2 chunks: one read a row, plus a few for the index and header.
    assert len(gets) <= 19 + 8


def test_the_same_run_is_not_downloaded_twice(upstream, tmp_path):
    _bake(upstream, tmp_path / "wx")
    upstream.requests.clear()
    status = _bake(upstream, tmp_path / "wx")
    assert status["state"] == "done"
    assert [p for _, p in upstream.requests] == ["/data_run/ecmwf_ifs025/latest.json"]


def test_a_failed_download_keeps_the_old_forecast(upstream, tmp_path):
    _bake(upstream, tmp_path / "wx")
    before = (tmp_path / "wx" / AREA_FILE).read_bytes()
    upstream.reference = RUN + timedelta(hours=6)  # its files don't exist
    assert _bake(upstream, tmp_path / "wx")["state"] == "error"
    assert (tmp_path / "wx" / AREA_FILE).read_bytes() == before
    assert len(list((tmp_path / "wx").iterdir())) == 1


def test_an_area_across_greenwich_and_the_date_line(upstream):
    http = httpx.Client(transport=httpx.MockTransport(upstream))
    url = f"{BASE}/data_run/ecmwf_ifs025/2026/12/28/0600Z/wind_u_component_10m.om"
    for box in ((-1.0, 50.0, 1.0, 51.0), (179.0, 50.0, -179.0, 51.0)):
        g = F.out_grid(box, F.DETAILS["25km"])
        got = F.fetch_rows(http, url, g, traffic=F.Traffic()).resample(g, lambda a: a[..., None])
        lon = (g.lons + 180) % 360 - 180
        np.testing.assert_allclose(got[0, 0, :, 0], _field(50.0, lon, 0), atol=0.02)


# -- the dataset and its routes -----------------------------------------------


@pytest.fixture
def runtime(tmp_path):
    rt = isolated_runtime_at(tmp_path)
    yield rt
    rt.close()


@pytest.fixture
def api(runtime):
    before = app.dependency_overrides.get(get_runtime)
    app.dependency_overrides[get_runtime] = lambda: runtime
    with TestClient(app) as c:
        yield c
    if before is None:
        app.dependency_overrides.pop(get_runtime, None)
    else:
        app.dependency_overrides[get_runtime] = before


def _put(api, id="kattegat", **params):
    return api.put(
        f"/datasets/{id}",
        json={
            "provider": "weather", "name": "Kattegat", "implementation": "area",
            "params": {"bbox": BOX, **params},
        },
    )


def test_several_areas_each_with_their_own_detail(api):
    assert _put(api, detail="9km", extras=["waves", "rain"]).status_code == 200
    assert _put(api, "north-sea", detail="25km", bbox=(-4, 51, 30, 66)).status_code == 200
    areas = api.get("/weather/areas").json()["areas"]
    assert {(a["id"], a["detail"], tuple(a["extras"])) for a in areas} == {
        ("kattegat", "9km", ("waves", "rain")), ("north-sea", "25km", ()),
    }
    assert all(a["forecast"] is None for a in areas)


def test_a_dataset_of_the_old_view_is_harmless(runtime, api):
    from mivnav.config.model import DatasetConfig

    old = DatasetConfig(id="old", provider="weather", name="Old", params={"domains": ["dwd_icon"]})
    runtime.config.patch({"datasets": [old.model_dump(mode="json")]})
    assert api.get("/weather/areas").json() == {"areas": []}
    assert api.get("/datasets").status_code == 200
    assert _put(api).status_code == 200
    assert api.post("/datasets/old/ingest").status_code == 422
    assert api.delete("/datasets/old").status_code == 200


@pytest.mark.parametrize(
    "params",
    [
        {"bbox": None},
        {"bbox": (9, 58, 14, 54)},
        {"bbox": (9, 54, 9, 58)},
        {"bbox": (-60, 20, 40, 75), "detail": "9km"},
        {"detail": "1km"},
        {"domains": ["dwd_icon"]},
    ],
)
def test_a_bad_area_is_refused(api, params):
    assert _put(api, **params).status_code == 422


def test_estimate_offers_both_details_and_says_why_not(api):
    q = {"west": -60, "south": 20, "east": 40, "north": 75}
    r = api.get("/weather/areas/estimate", params=q).json()
    assert r["9km"]["bytes"] is None and "25 km" in r["9km"]["error"]
    assert r["25km"]["bytes"] > 0


def test_forecast_is_served_once_per_run(api, runtime, upstream):
    _put(api, detail="25km")
    assert api.get("/weather/areas/kattegat/forecast").status_code == 404
    folder = dataset_dir(runtime.config.get().data_root, "weather", "kattegat")
    assert _bake(upstream, folder)["state"] == "done"
    r = api.get("/weather/areas/kattegat/forecast")
    assert r.status_code == 200 and r.headers["content-encoding"] == "gzip"
    assert r.content[:4] == b"MVWX"  # the client already unzipped it
    plain = api.get("/weather/areas/kattegat/forecast", headers={"accept-encoding": "identity"})
    assert plain.content == r.content
    again = api.get(
        "/weather/areas/kattegat/forecast", headers={"if-none-match": r.headers["etag"]}
    )
    assert again.status_code == 304
    listed = api.get("/weather/areas").json()["areas"][0]["forecast"]
    assert listed["run"] == "2026-12-28T06:00Z" and "gust" in listed["variables"]
    assert api.get("/weather/areas/nope/forecast").status_code == 404


def test_a_broken_file_is_no_wind_and_no_error(tmp_path):
    rt = isolated_runtime_at(tmp_path)
    rt.patch_config({"datasets": [
        {"id": "x", "provider": "weather", "implementation": "area", "name": "x", "params": {"bbox": BOX}}
    ]})
    config = rt.config.get()
    path = dataset_dir(config.data_root, "weather", "x") / AREA_FILE
    assert winds(config) == []
    path.parent.mkdir(parents=True)
    path.write_bytes(b"\x1f\x8b not a forecast")
    assert winds(config) == []


def test_the_wind_does_without_its_currents(upstream, tmp_path):
    folder = tmp_path / "wx"

    def bake(extras):
        status = _bake(upstream, folder, extras=extras)
        assert status["state"] == "done", status["error"]

    north = next(p for p in upstream.files if p.endswith("ocean_v_current.om"))
    kept = upstream.files.pop(north)
    bake(["currents"])
    assert (folder / AREA_FILE).exists() and not (folder / CURRENTS_FILE).exists()
    # Nothing new of the wind, but the currents are still to come.
    upstream.files[north] = kept
    bake(["currents"])
    made = (folder / CURRENTS_FILE).stat().st_mtime_ns
    upstream.requests.clear()
    bake(["currents"])
    assert (folder / CURRENTS_FILE).stat().st_mtime_ns == made
    assert all(path.endswith("latest.json") for _, path in upstream.requests)
    bake([])
    assert not (folder / CURRENTS_FILE).exists()


def test_currents_reach_the_shore_and_no_farther(upstream, tmp_path):
    _bake(upstream, tmp_path / "wx", extras=["currents"])
    header, out = areapack.unpack((tmp_path / "wx" / CURRENTS_FILE).read_bytes())
    g = header["grid"]
    assert header["times"] == [int(t.timestamp()) for t in TIMES]
    row = out["u"][0, g["ny"] // 2]
    lon = g["west"] + np.arange(g["nx"]) * g["dlon"]
    np.testing.assert_allclose(row[lon >= 9.95], 0.5, atol=0.011)
    assert row[lon < 9.5].tolist() == [0.0] * int((lon < 9.5).sum())
    np.testing.assert_allclose(out["v"][:, 5, -5], [0, 0.5, 1.0, 1.5], atol=0.011)


def test_currents_all_round_the_world():
    grid = F.REGULAR_12TH
    assert (grid.row_of(-80.0), round(grid.row_of(90.0), 6), grid.nx(0)) == (0, 2040, 4320)
    for box in (BOX, (176, -20, -178, -15), (-66, 10, -58, 19), (0, 84, 5, 90)):
        g = currents.grid_of(box)
        assert g.nx * g.ny < 12000 and currents.estimate_bytes(box) > 50_000
        assert g.west <= box[0] and g.west + (g.nx - 1) * g.dlon >= box[2] % 360 - 1e-6 or box[2] < 0
