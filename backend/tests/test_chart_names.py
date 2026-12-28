# SPDX-License-Identifier: GPL-2.0-only
"""What the charts call a spot."""

import pytest

from mivnav.features.ocharts.chart_names import ChartNames, names_at, tidy


def _n(acronym, name, m=0.0, km2=0.0, light=False):
    return (acronym, name, m, km2, light)


@pytest.mark.parametrize(
    "charted, written",
    [
        ("ØSTERREV", "Østerrev"),
        ("FARVANDET SYD FOR FYN", "Farvandet syd for Fyn"),
        ("Svendborg Sund", "Svendborg Sund"),
        ("NO 16", "No 16"),
        ("W27B", "W27B"),
        ("ORØ", "Orø"),
        ("NORD-OSTSEE-KANAL", "Nord-Ostsee-Kanal"),
    ],
)
def test_names_are_written_as_one_would(charted, written):
    assert tidy(charted) == written


def test_the_smallest_water_it_is_in_and_the_sea_round_it():
    fine = [_n("SEAARE", "KATTEGAT", km2=9.0), _n("SEAARE", "ØSTERREV", km2=6.0)]
    # The finer chart shows a small piece of the sea only.
    coarse = [_n("SEAARE", "Kattegat", km2=9000.0), _n("SEAARE", "PAKHUSBUGT", km2=2.0)]
    assert names_at([fine, coarse]) == ChartNames(close="Østerrev", sea="Kattegat")


def test_a_mark_or_light_right_there_says_more_than_the_water():
    sea = _n("SEAARE", "SUNDET", km2=500.0)
    assert names_at([[sea, _n("BOYLAT", "NO 16", 90.0)]]).close == "Buoy No 16"
    assert names_at([[sea, _n("BOYSPP", "DMI", 90.0)]]).close == "Buoy DMI"
    assert names_at([[sea, _n("BOYSAW", "Hatter Rev", 90.0)]]).close == "Hatter Rev"
    assert names_at([[sea, _n("BOYLAT", "NO 16", 400.0)]]).close is None
    drogden = _n("LNDMRK", "Drogden Fyr", 407.0, light=True)
    assert names_at([[sea, drogden]]).close == "Off Drogden Fyr"
    mill = _n("LNDMRK", "Røde Mølle", 50.0)
    leading = _n("LNDMRK", "Egense N. lige Forfyr", 50.0, light=True)
    assert names_at([[sea, mill, leading]]) == ChartNames(sea="Sundet")


def test_off_the_nearest_land_or_reef_but_not_off_a_mainland():
    names = [
        _n("LNDARE", "JYLLAND", 300.0, 25000.0),
        _n("LNDRGN", "Langeøre", 809.0),
        _n("BUAARE", "Østby", 824.0),
        _n("SEAARE", "NORDVEST REV", 943.0, 3.0),
    ]
    assert names_at([names]) == ChartNames(around="Off Langeøre")
    far = [_n("LNDARE", "Anholt", 3000.0, 22.0), _n("LNDARE", "Skær", 2500.0, 0.1), _n("LNDRGN", "Pynten", 2000.0)]
    assert names_at([far]) == ChartNames(around="Off Anholt")


def test_what_is_no_place_does_not_count():
    names = [
        _n("SEAARE", "Traffic Separation Scheme Between Korsør and Sprogø", km2=20.0),
        _n("ADMARE", "BELTREP VTS Sector 2", km2=400.0),
        _n("FERYRT", "Aarhus - Odden", 20.0),
        _n("RESARE", "Vildtreservat", km2=3.0),
        _n("ACHARE", "NO 3", km2=3.0),
    ]
    assert names_at([names]) == ChartNames(close="Anchorage No 3", sea="Anchorage No 3")
    assert names_at([]) == ChartNames()
