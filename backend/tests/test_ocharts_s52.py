# SPDX-License-Identifier: GPL-2.0-only
"""S-52 LUP wiring on the o-charts on-demand decode path: cells opened by the service
resolve ATON labels (lbl_*) from the lookup data when it is available, degrade
gracefully when it is not, and the service status shows which.

The symbols (`sym_s`) do not come from here: chartcore's `derive::aton` derives them
from the feature's own attributes, with or without S-52 lookup data."""

import math
from pathlib import Path

import chartcore

from senc_fixture import aton_cell

from mivnav.features.ocharts.service import OchartsService

# Minimal chartsymbols.xml: a Simplified BOYLAT lookup keyed on COLOUR=4
# with a symbol + OBJNAM label, and an attribute-less Paper fallback.
LUPS_XML = """<lookups>
<lookup id="1" RCID="1" name="BOYLAT"><type>Point</type>
  <disp-prio>Hazards</disp-prio><table-name>Simplified</table-name>
  <attrib-code index="0">COLOUR4</attrib-code>
  <instruction>SY(BOYLAT24);TE('by %s','OBJNAM',2,1,2,'15110',-1,-1,CHBLK,21)</instruction>
  <display-cat>Standard</display-cat></lookup>
<lookup id="2" RCID="2" name="BOYLAT"><type>Point</type>
  <disp-prio>Hazards</disp-prio><table-name>Paper</table-name>
  <instruction>SY(BOYSPR01)</instruction><display-cat>Standard</display-cat></lookup>
</lookups>
"""


def tile_of(lat: float, lon: float, z: int) -> tuple[int, int]:
    n = 1 << z
    x = int((lon + 180) / 360 * n)
    y = int((1 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2 * n)
    return x, y


def make_set(tmp_path: Path) -> Path:
    sets_dir = tmp_path / "ocharts"
    set_dir = sets_dir / "oeuSENC-ATON"
    set_dir.mkdir(parents=True)
    aton_cell(set_dir / "OC-ATON-1.senc", bounds=(11.0, 54.0, 11.2, 54.2))
    (set_dir / "keys.xml").write_text(
        "<keyList><Chart><FileName>OC-ATON-1</FileName>"
        "<RInstallKey>fabricated</RInstallKey></Chart>"
        "<ChartInfo>ATON Set</ChartInfo><Edition>2026/01-1</Edition></keyList>"
    )
    return sets_dir


def service_for(tmp_path: Path, **kwargs) -> OchartsService:
    return OchartsService(
        sets_dir=make_set(tmp_path),
        daemon_dir=tmp_path / "daemon",
        work_dir=tmp_path / "work",
        warm_overview=False,
        **kwargs,
    )


def aton_tags(service: OchartsService) -> list[dict]:
    import gzip

    cs = service.get("oeuSENC-ATON")
    assert cs is not None
    # z14, not z12: the fixture buoy has no charted SCAMIN, so it gets the default for
    # point symbols (1:45000) and is hidden at coarse zooms. z14 (scale_denom ≈ 34124)
    # is inside its visible band.
    x, y = tile_of(54.1, 11.1, 14)
    tile = service.tile(cs, 14, x, y)
    assert tile is not None
    return chartcore.tile_feature_tags(gzip.decompress(tile), "ATON")


def test_tile_carries_resolved_aton_symbols(tmp_path: Path) -> None:
    s52_file = tmp_path / "chartsymbols.xml"
    s52_file.write_text(LUPS_XML)
    service = service_for(tmp_path, s52_path=s52_file)
    (buoy,) = aton_tags(service)
    # The fixture buoy has COLOUR=4 (green) and no BOYSHP, so `boyshp_symbol` falls to
    # its default shape 5 (spar) with COLPAT 0. There is no Paper/Simplified split,
    # hence one key.
    assert buoy["sym_s"] == "BOYSHP/5/0/4"
    # The label comes from this file's TE(...) instruction.
    assert buoy["lbl_s"] == "by No 7"
    s52 = service.status()["s52"]
    assert s52 == {
        "available": True,
        "source": str(s52_file),
        "lookups": 2,
        "error": None,
    }


def test_configured_s52_path_resolves_s52_data(tmp_path: Path) -> None:
    # the path is a constructor argument, fed from config `ocharts.s52_path`
    s52_file = tmp_path / "chartsymbols.xml"
    s52_file.write_text(LUPS_XML)
    service = service_for(tmp_path, s52_path=s52_file)
    assert service.status()["s52"]["source"] == str(s52_file)
    (buoy,) = aton_tags(service)
    assert buoy["lbl_s"] == "by No 7"


def test_missing_s52_data_degrades_gracefully(tmp_path: Path) -> None:
    # a configured-but-broken path must warn, not fail serving
    service = service_for(tmp_path, s52_path=tmp_path / "nope.xml")
    s52 = service.status()["s52"]
    assert s52["available"] is False
    assert s52["error"]
    (buoy,) = aton_tags(service)  # tile still serves
    # No LUP data -> no label. The symbol survives, because it never came from the LUPs
    # (see the module docstring).
    assert "lbl_s" not in buoy
    assert buoy["sym_s"] == "BOYSHP/5/0/4"
