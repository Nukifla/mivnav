# SPDX-License-Identifier: GPL-2.0-only
"""Reading polar files, and keeping the boat's."""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from mivnav.api.app import app
from mivnav.features.routing.polar import STANDARD, BadPolar, Polar, read_polar

TABLE = "twa/tws\t6\t10\t16\n0\t0\t0\t0\n40\t3\t4\t5\n90\t5\t6\t7\n180\t3\t4\t6\n"


def at(polar: Polar, wind: float, angle: float) -> float:
    return polar.speeds_kn[polar.winds_kn.index(wind)][polar.angles.index(angle)]


@pytest.mark.parametrize(
    "text",
    [
        TABLE,
        TABLE.replace("\t", ";").replace("\n", "\r\n"),
        TABLE.replace("\t", ","),
        TABLE.replace("\t", "   "),
        TABLE.replace("twa/tws", ""),
        TABLE.replace("twa/tws", "0"),
        "\ufeff# mine\n" + TABLE.replace("twa/tws", '"TWA\\TWS"'),
        "tws/twa;0;40;90;180\n6;0;3;5;3\n10;0;4;6;4\n16;0;5;7;6\n",
        "6 40 3 90 5 180 3\n10 40 4 90 6 180 4\n16 40 5 90 7 180 6\n",
    ],
)
def test_the_same_polar_in_every_layout(text: str) -> None:
    polar, filled = read_polar(text, "mine")
    assert polar.winds_kn == [6, 10, 16] and filled == 0
    assert [at(polar, 10, a) for a in (0, 40, 90, 180)] == [0, 4, 6, 4]
    assert at(polar, 10, 30) == 0, "it points no higher than the file says"


def test_decimal_commas() -> None:
    polar, _ = read_polar("twa;6;10\n40;3,5;4,5\n90;5,5;6,5\n180;3;4\n", "mine")
    assert at(polar, 6, 40) == 3.5


def test_calm_and_the_other_tack_are_left_out() -> None:
    text = "twa/tws\t0\t6\t10\n-90\t0\t5\t6\n0\t0\t0\t0\n45\t0\t3\t4\n90\t0\t5\t6\n180\t0\t3\t4\n270\t0\t5\t6\n"
    polar, _ = read_polar(text, "mine")
    assert polar.winds_kn == [6, 10] and polar.angles == [0, 35, 45, 90, 180]


def test_gaps_are_filled() -> None:
    text = "twa/tws\t4\t8\t12\t20\n50\t0\t4\t0\t0\n90\t0\t5\t7\t0\n120\t0\t0\t6\t0\n150\t0\t4\t5\t0\n"
    polar, filled = read_polar(text, "mine")
    assert polar.winds_kn == [8, 12], "nothing is known in the others"
    assert filled == 25
    assert at(polar, 12, 50) == 4 and at(polar, 8, 120) == 4.5
    assert at(polar, 8, 180) == 4 and at(polar, 12, 180) == 5


def test_a_wind_only_known_downwind_is_no_slower_upwind() -> None:
    text = "twa/tws\t10\t20\n45\t5\t0\n90\t6\t0\n120\t6\t8\n180\t4\t7\n"
    polar, _ = read_polar(text, "mine")
    assert at(polar, 20, 45) == 5 and at(polar, 20, 90) == 6


def test_a_count_beside_every_speed() -> None:
    text = "# learned under way\ntwa,6kn,6kn_n,10kn,10kn_n\n40,3,12,4,8\n90,5,9,6,1\n180,3,,4,2\n"
    polar, _ = read_polar(text, "mine")
    assert polar.winds_kn == [6, 10] and at(polar, 10, 90) == 6


@pytest.mark.parametrize(
    "text",
    [
        "",
        "hello",
        "a letter\nabout nothing, in\nthree lines\n",
        "twa/tws\t6\n40\t3\n90\t5\n180\t3\n",
        "twa/tws\t6\t10\n30\t3\t4\n40\t4\t5\n50\t5\t6\n",
        "twa/tws\t6\t10\n40\t300\t400\n90\t500\t600\n180\t300\t400\n",
        "twa/tws\t6\t10\n40\t0\t0\n90\t0\t0\n180\t0\t0\n",
        "twa/tws\t6\t10\n40\t-3\t4\n90\t5\t6\n180\t3\t4\n",
        "\x00\x01\x02" * 50,
    ],
)
def test_what_is_no_polar(text: str) -> None:
    with pytest.raises(BadPolar):
        read_polar(text, "mine")


def test_the_boat_keeps_its_polar(isolated_runtime) -> None:
    client = TestClient(app)
    try:
        assert client.get("/routing/polar").json()["standard"] is True
        put = client.put("/routing/polar", json={"name": "Boat", "text": TABLE}).json()
        assert put["standard"] is False and put["filled_pct"] == 0
        assert client.get("/routing/polar").json()["polar"] == put["polar"]
        assert isolated_runtime.config.reload().routing.sail_polar == Polar(**put["polar"])
        bad = client.put("/routing/polar", json={"name": "Boat", "text": "hello"})
        assert bad.status_code == 422 and isinstance(bad.json()["detail"], str)
        assert client.get("/routing/polar").json()["polar"]["name"] == "Boat", "the old one stays"
    finally:
        back = client.delete("/routing/polar").json()
    assert back["standard"] is True and back["polar"] == STANDARD.model_dump()
    assert isolated_runtime.config.get().routing.sail_polar is None
