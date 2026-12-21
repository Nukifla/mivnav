# SPDX-License-Identifier: GPL-2.0-only
"""Official S-57 ENC sets (``.000`` + ``.001``… updates) served like OSENC
sets: identified on scan, decoded by chartcore's pure-Rust S-57 reader,
tiled, hazard-indexed, and re-read when an update file arrives."""

from __future__ import annotations

import json
import math
import os
import shutil
from pathlib import Path

import chartcore
import pytest

from mivnav.features.ocharts.service import OchartsService

FIXTURES = Path(__file__).resolve().parents[2] / "chartcore" / "tests" / "fixtures"
NOAA_CELL = FIXTURES / "US5OAKIQ.000"
# GDAL autotest cell whose .001 rewrites a coastline's coordinates
UPDATED = FIXTURES / "s57-gdal" / "fake_s57_straight_edge_update"


def _service(sets_dir: Path, tmp_path: Path) -> OchartsService:
    return OchartsService(
        sets_dir=sets_dir,
        daemon_dir=tmp_path / "daemon",
        work_dir=tmp_path / "work",
        rescan_interval=0,
        warm_overview=False,
        s52_path=tmp_path / "no-s52-data",
    )


def _tile_xy(lon: float, lat: float, z: int) -> tuple[int, int]:
    n = 2**z
    x = int((lon + 180.0) / 360.0 * n)
    y = int((1.0 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2.0 * n)
    return x, y


@pytest.fixture()
def enc_set(tmp_path: Path) -> Path:
    """A set laid out as the ENC catalogue installs one: flat cells, their
    update siblings, and the provenance marker."""
    set_dir = tmp_path / "sets" / "enc-noaa-test"
    set_dir.mkdir(parents=True)
    shutil.copy(NOAA_CELL, set_dir)
    shutil.copy(UPDATED.with_suffix(".000"), set_dir)
    shutil.copy(UPDATED.with_suffix(".001"), set_dir)
    (set_dir / ".enc-source.json").write_text(json.dumps({"source": "test"}))
    return set_dir


def test_chart_kind_is_plain_s57() -> None:
    assert chartcore.chart_kind("X/US5OAKIQ.000") == "s57"
    # updates are not cells of their own
    assert chartcore.chart_kind("X/US5OAKIQ.001") is None


def test_scan_identifies_base_cells_only(enc_set: Path, tmp_path: Path) -> None:
    service = _service(enc_set.parent, tmp_path)
    cs = service.sets()["enc-noaa-test"]
    assert cs.cell_errors == {}
    assert sorted(c.path.name for c in cs.cells) == [
        "US5OAKIQ.000",
        "fake_s57_straight_edge_update.000",
    ]
    noaa = next(c for c in cs.cells if c.name == "US5OAKIQ.000")
    assert noaa.key == ""
    assert noaa.scale == 12000
    w, s, e, n = noaa.extent
    assert (round(w, 3), round(s, 3), round(e, 3), round(n, 3)) == (-121.725, 38.025, -121.65, 38.1)
    assert noaa.coverage is not None
    # plain cells: no daemon, no o-charts licence
    assert service.licensed(cs) is False


def test_cells_decode_tile_and_hazard_index(enc_set: Path, tmp_path: Path) -> None:
    service = _service(enc_set.parent, tmp_path)
    cs = service.sets()["enc-noaa-test"]
    noaa = next(c for c in cs.cells if c.name == "US5OAKIQ.000")
    decoded = service.load_cell(cs, noaa)
    assert decoded.name == "US5OAKIQ.000"
    x, y = _tile_xy(-121.6875, 38.0625, 13)
    tile = service.tile(cs, 13, x, y)
    assert tile
    idx = service.hazard_index(cs, noaa, 3.0, 10.0)
    assert idx is not None


def test_header_reports_the_applied_update(enc_set: Path, tmp_path: Path) -> None:
    header = chartcore.read_header(str(enc_set / "fake_s57_straight_edge_update.000"))
    assert (header["edition"], header["update"]) == (1, 1)


def test_new_update_file_changes_the_set_sequence(tmp_path: Path) -> None:
    set_dir = tmp_path / "sets" / "enc-upd"
    set_dir.mkdir(parents=True)
    shutil.copy(UPDATED.with_suffix(".000"), set_dir)
    service = _service(set_dir.parent, tmp_path)
    before = service.sets()["enc-upd"]
    cell = before.cells[0]
    old_key = service.cell_key(before, cell)
    old_bounds = before.bounds

    shutil.copy(UPDATED.with_suffix(".001"), set_dir)
    # make the arrival unambiguous on coarse-mtime filesystems
    later = before.sequence + 10**9
    os.utime(set_dir / "fake_s57_straight_edge_update.001", ns=(later, later))
    os.utime(set_dir, ns=(later, later))

    after = service.sets()["enc-upd"]
    assert after.sequence != before.sequence
    assert service.cell_key(after, after.cells[0]) != old_key
    # the update moves the coastline north: extent grows
    assert after.bounds != old_bounds
    assert after.bounds[3] > old_bounds[3]


def test_digest_key_changes_when_an_update_file_arrives(tmp_path):
    from types import SimpleNamespace

    from mivnav.features.ocharts.digests import file_key

    base = tmp_path / "US5TEST1.000"
    base.write_bytes(b"x")
    cs = SimpleNamespace(id="enc-noaa")
    cell = SimpleNamespace(path=base)
    before = file_key(cs, cell)
    (tmp_path / "US5TEST1.001").write_bytes(b"u")
    assert file_key(cs, cell) != before
