# SPDX-License-Identifier: GPL-2.0-only
"""The last hour of values and what happened since the anchor went down —
driven through a real tracker on a hand-moved clock, then over the wire."""

from __future__ import annotations

import json
import time
from pathlib import Path
from typing import Any

import pytest

from mivnav.config.model import Config  # noqa: F401 — first, or a slice is a cycle
from mivnav.signalk import STALE_AFTER, SignalKService, VesselTracker, WireSnapshot
from mivnav.signalk import recorder as recorder_module
from mivnav.signalk.anchor import AnchorState
from mivnav.signalk.anchor_watch import SAVE_EVERY_S, load
from mivnav.signalk.history import SERIES, circular_mean
from mivnav.signalk.recorder import Recorder
from tests.fake_signalk import SELF_ID, FakeSignalK
from tests.test_signalk import app_client, enable, receive_json, wait_for, wait_until  # noqa: F401

DEG = 3.141592653589793 / 180
ANCHOR = {"latitude": 55.0, "longitude": 12.0}
M = 1 / 111_320  # one metre of latitude, in degrees


class Boat:
    """A tracker and a recorder on one clock, one tick per second."""

    def __init__(self, path: Path, recorder: Recorder | None = None, start: float = 100_000.0) -> None:
        self.t = start
        self.recorder = recorder or Recorder(path, clock=lambda: self.t)
        self.reconnect()

    def reconnect(self) -> None:
        self.tracker = VesselTracker()
        self.tracker.apply(json.dumps({"self": f"vessels.{SELF_ID}"}), self.t)

    def send(self, *, source: str = "can0.1", **values: Any) -> None:
        paths = {
            "sog": "navigation.speedOverGround",
            "hdg": "navigation.headingTrue",
            "depth": "environment.depth.belowSurface",
            "depth_t": "environment.depth.belowTransducer",
            "tws": "environment.wind.speedTrue",
            "aws": "environment.wind.speedApparent",
            "twa": "environment.wind.angleTrueWater",
            "position": "navigation.position",
            "anchor": "navigation.anchor.position",
            "radius": "navigation.anchor.currentRadius",
        }
        self.tracker.apply(
            json.dumps(
                {
                    "context": f"vessels.{SELF_ID}",
                    "updates": [
                        {
                            "$source": source,
                            "values": [{"path": paths[k], "value": v} for k, v in values.items()],
                        }
                    ],
                }
            ),
            self.t,
        )

    def plugin(self, **values: Any) -> None:
        self.send(source="anchoralarm", **values)

    def tick(self, seconds: float = 1.0) -> None:
        self.recorder.sample(self.tracker.own, self.tracker.anchor, self.t)
        self.recorder.save_if_due()
        self.t += seconds

    def run(self, seconds: int, **values: Any) -> None:
        for _ in range(seconds):
            self.send(**values)
            self.tick()

    def out(self, metres: float) -> dict[str, float]:
        return {"latitude": 55.0 + metres * M, "longitude": 12.0}

    def drop(self) -> None:
        self.plugin(anchor=None)
        self.tick()
        self.plugin(anchor=ANCHOR)
        self.tick()

    @property
    def watch(self) -> dict[str, Any] | None:
        return self.recorder.anchor_watch(self.tracker.anchor)

    def series(self, name: str, minutes: int = 60) -> list[float | None]:
        return self.recorder.history(minutes)["series"][name]


@pytest.fixture
def boat(tmp_path: Path) -> Boat:
    return Boat(tmp_path / "anchor-watch.json")


# -- the last hour -------------------------------------------------------------


def test_the_two_ideas_of_fresh_are_one() -> None:
    assert recorder_module.FRESH_S == STALE_AFTER


def test_a_mean_direction_does_not_go_through_south() -> None:
    north = circular_mean([350.0, 10.0])
    assert min(north, 360.0 - north) < 1e-6
    assert circular_mean([80.0, 100.0]) == pytest.approx(90.0)
    assert circular_mean([0.0, 180.0]) == 180.0  # no mean: the latest


def test_heading_across_north_stays_north(boat: Boat) -> None:
    for i in range(10):
        boat.send(hdg=(359.0 if i % 2 else 1.0) * DEG)
        boat.tick()
    value = boat.series("hdg")[-1]
    assert value is not None and min(value, 360 - value) <= 0.1
    assert value < 360


def test_steps_are_ten_seconds_and_always_an_hour_long(boat: Boat) -> None:
    boat.run(20, sog=2.0)
    boat.run(10, sog=4.0)
    got = boat.recorder.history(60)
    assert got["step_s"] == 10
    assert set(got["series"]) == set(SERIES) == {"sog", "depth", "tws", "aws", "hdg", "anchor"}
    assert all(len(v) == 360 for v in got["series"].values())
    assert got["series"]["sog"][-4:] == [None, 2.0, 2.0, 4.0]
    assert len(boat.series("sog", minutes=5)) == 30


def test_a_silent_sensor_is_a_gap_from_its_first_silent_step(boat: Boat) -> None:
    """Never carried forward — including heading and speed, which the wire
    itself does not mark as stale."""
    boat.run(10, sog=3.0, hdg=1.0, depth=5.0, tws=6.0, aws=7.0)
    boat.run(20, position=ANCHOR)  # the boat is still talking, those are not
    boat.run(10, sog=3.0)
    for name in ("hdg", "depth", "tws", "aws"):
        assert boat.series(name)[-4] is not None
        assert boat.series(name)[-3:] == [None, None, None]
    assert boat.series("sog")[-4:] == [3.0, None, None, 3.0]


def test_an_unchanged_value_that_is_still_reported_is_not_a_gap(boat: Boat) -> None:
    boat.run(30, depth=5.0)
    assert boat.series("depth")[-3:] == [5.0, 5.0, 5.0]


def test_a_long_silence_and_the_hour_running_out(boat: Boat) -> None:
    boat.run(10, sog=3.0)
    boat.t += 600
    assert boat.series("sog").count(3.0) == 1
    assert boat.series("sog")[-1] is None
    boat.t += 3600 * 24
    assert set(boat.series("sog")) == {None}
    assert len(boat.series("sog")) == 360


def test_depth_is_the_one_the_tile_leads_with_and_shrugs_off_a_spike(boat: Boat) -> None:
    for i in range(10):
        boat.send(depth=0.2 if i == 4 else 6.0, depth_t=5.5)
        boat.tick()
    assert boat.series("depth")[-1] == 6.0
    boat.run(20, depth_t=5.5)  # belowSurface died; the transducer takes over
    assert boat.series("depth")[-1] == 5.5


def test_another_boats_hour_is_not_ours(boat: Boat) -> None:
    boat.recorder.bind("ws://a")
    boat.run(10, sog=3.0)
    boat.recorder.bind(None)  # switched off
    boat.recorder.bind("ws://a")  # and on: same boat
    assert 3.0 in boat.series("sog")
    boat.recorder.bind("ws://b")
    assert set(boat.series("sog")) == {None}


# -- since the anchor went down ------------------------------------------------


def test_nothing_while_the_anchor_is_up_or_unheard_of(boat: Boat) -> None:
    boat.run(3, position=ANCHOR)
    assert boat.watch is None
    boat.plugin(anchor=None)
    boat.tick()
    assert boat.watch is None
    assert not boat.recorder.path.exists()


def test_a_drop_starts_a_record_and_keeps_the_extremes(boat: Boat) -> None:
    boat.run(5, hdg=350 * DEG, twa=20 * DEG)
    boat.drop()
    assert boat.watch is not None
    assert boat.watch["droppedAt"] == "1970-01-02T03:46:46+00:00"
    assert boat.watch["windDirAtDropDeg"] == pytest.approx(10.0)
    boat.run(5, position=boat.out(12), tws=5.0, depth=6.0)
    boat.run(5, position=boat.out(31), tws=9.0, depth=4.2)
    boat.run(5, position=boat.out(8), tws=3.0, depth=7.0, hdg=0.0, twa=1.0)
    assert boat.watch == {
        "droppedAt": "1970-01-02T03:46:46+00:00",
        "furthestM": 31.0,
        "mostWindMs": 9.0,
        "leastDepthM": 4.2,
        "windDirAtDropDeg": pytest.approx(10.0),
    }
    boat.tick(10)
    assert 31.0 >= max(v for v in boat.series("anchor") if v is not None) > 8


def test_one_wild_fix_or_echo_is_not_the_nights_extreme(boat: Boat) -> None:
    boat.drop()
    boat.run(5, position=boat.out(12), depth=6.0)
    boat.run(1, position=boat.out(900), depth=0.1)
    boat.run(5, position=boat.out(12), depth=6.0)
    assert boat.watch is not None
    assert (boat.watch["furthestM"], boat.watch["leastDepthM"]) == (12.0, 6.0)


def test_the_plugins_own_distance_wins_while_it_measures(boat: Boat) -> None:
    boat.drop()
    for _ in range(5):
        boat.send(position=boat.out(20))
        boat.plugin(radius=20.4)
        boat.tick()
    assert boat.watch is not None and boat.watch["furthestM"] == 20.4


def test_no_distance_from_a_dead_gps(boat: Boat) -> None:
    """Whatever the plugin still says, without a fix it is not a measurement."""
    boat.drop()
    boat.run(5, position=boat.out(20))
    for _ in range(40):
        boat.plugin(radius=55.0)
        boat.tick()
    assert boat.series("anchor")[-2:] == [None, None]


def test_apparent_wind_counts_only_without_true_wind(boat: Boat) -> None:
    boat.drop()
    boat.run(2, aws=8.0)
    assert boat.watch is not None and boat.watch["mostWindMs"] == 8.0
    boat.run(2, tws=6.0, aws=12.0)
    assert boat.watch["mostWindMs"] == 8.0


def test_a_raise_ends_it_and_a_new_drop_starts_from_nothing(boat: Boat) -> None:
    boat.drop()
    boat.run(12, position=boat.out(30), tws=9.0)
    assert boat.recorder.path.exists()
    boat.plugin(anchor=None)
    boat.tick()
    assert boat.watch is None
    boat.tick(6)  # it was no shutdown (RAISE_SETTLES_S)
    boat.tick()
    assert not boat.recorder.path.exists()
    assert set(boat.series("anchor")) == {None}
    boat.plugin(anchor=ANCHOR)
    boat.tick()
    assert boat.watch is not None
    assert boat.watch["furthestM"] is None and boat.watch["mostWindMs"] is None


def test_moving_the_anchor_starts_over_but_noise_does_not(boat: Boat) -> None:
    boat.drop()
    boat.run(12, position=boat.out(30))
    before = boat.watch
    boat.plugin(anchor={"latitude": 55.0 + 0.3 * M, "longitude": 12.0})
    boat.tick()
    assert boat.watch == before
    boat.plugin(anchor=boat.out(10))
    boat.tick()
    assert boat.watch is not None and before is not None
    assert boat.watch["furthestM"] is None
    assert boat.watch["droppedAt"] > before["droppedAt"]
    boat.run(5, position=boat.out(30))
    assert boat.watch["furthestM"] == 20.0


def test_a_restart_at_anchor_keeps_the_night(boat: Boat) -> None:
    boat.drop()
    boat.run(5, position=boat.out(30), tws=9.0, depth=4.0)
    night = boat.watch
    boat.recorder.close()

    again = Boat(boat.recorder.path, start=5.0)  # a new process, a new clock
    again.run(3, position=again.out(5))
    assert again.watch is None  # SignalK has not said where the anchor is
    again.plugin(anchor=ANCHOR)
    again.tick()
    assert again.watch == night
    again.run(5, position=again.out(5), tws=11.0)
    assert again.watch is not None and night is not None
    assert again.watch["furthestM"] == night["furthestM"]
    assert again.watch["mostWindMs"] == 11.0


def test_a_saved_record_of_another_anchor_is_dropped(boat: Boat) -> None:
    boat.drop()
    boat.run(5, position=boat.out(30))
    boat.recorder.close()
    again = Boat(boat.recorder.path)
    again.plugin(anchor=again.out(400))
    again.tick()
    # Down before we were listening: when, and in what wind, we cannot say.
    assert again.watch == {
        "droppedAt": None,
        "furthestM": None,
        "mostWindMs": None,
        "leastDepthM": None,
        "windDirAtDropDeg": None,
    }


def test_raised_while_we_were_away(boat: Boat) -> None:
    boat.drop()
    boat.recorder.close()
    again = Boat(boat.recorder.path)
    again.plugin(anchor=None)
    again.tick()
    assert again.watch is None
    assert not again.recorder.path.exists()


def test_a_lost_link_keeps_the_record_but_not_the_drop_time_of_a_new_one(boat: Boat) -> None:
    boat.drop()
    boat.run(5, position=boat.out(30))
    before = boat.watch
    boat.tracker.link_lost()
    boat.tick()
    assert boat.watch == before
    boat.plugin(anchor=ANCHOR)
    boat.tick()
    assert boat.watch == before
    boat.tracker.link_lost()
    boat.tick()
    boat.plugin(anchor=boat.out(500))
    boat.tick()
    assert boat.watch is not None and boat.watch["droppedAt"] is None


@pytest.mark.parametrize("text", ["", "[]", "{}", '{"lat": "x", "lng": 1}', "null", '{"lat": NaN, "lng": 1}'])
def test_a_broken_file_is_ignored(tmp_path: Path, text: str) -> None:
    path = tmp_path / "anchor-watch.json"
    path.write_text(text)
    assert load(path) is None
    boat = Boat(path)
    boat.drop()
    assert boat.watch is not None


def test_the_disk_is_written_at_the_drop_and_then_rarely(
    boat: Boat, monkeypatch: pytest.MonkeyPatch
) -> None:
    writes: list[Any] = []
    monkeypatch.setattr(recorder_module.anchor_watch, "save", lambda path, payload: writes.append(payload))
    boat.drop()
    assert len(writes) == 1
    for i in range(300):  # a new furthest every second, for five minutes
        boat.send(position=boat.out(10 + i))
        boat.tick()
    assert 4 <= len(writes) - 1 <= 300 / SAVE_EVERY_S
    boat.run(120, position=boat.out(5))  # one last catch-up, then nothing new
    settled = len(writes)
    boat.run(300, position=boat.out(5))
    assert len(writes) == settled


def test_a_disk_that_refuses_costs_nothing_but_the_file(
    boat: Boat, monkeypatch: pytest.MonkeyPatch
) -> None:
    def refuse(path: Path, payload: Any) -> None:
        raise OSError("read-only file system")

    monkeypatch.setattr(recorder_module.anchor_watch, "save", refuse)
    boat.drop()
    boat.run(5, position=boat.out(30))
    assert boat.watch is not None and boat.watch["furthestM"] == 30.0


# -- the GPS, at anchor --------------------------------------------------------


def test_no_fix_since_a_restart_is_a_lost_fix_at_anchor(monkeypatch: pytest.MonkeyPatch) -> None:
    """mivnav (or the whole boat) restarts at anchor and the GPS stays dead:
    there never is a "last position" to count from, and it must still alarm."""
    service = SignalKService(None, fix_lost_after=lambda: 5.0)
    now = [1000.0]
    monkeypatch.setattr("mivnav.signalk.service.time.time", lambda: now[0])
    service._set_status("connected")
    service._tracker.apply(json.dumps({"self": f"vessels.{SELF_ID}"}), 1000.0)
    now[0] = 2000.0
    assert "fixLost" not in service.snapshot()  # not anchored: no GPS is no loss

    service._set_status("connecting")
    service._set_status("connected")  # connected at 2000
    boat_delta = {
        "context": f"vessels.{SELF_ID}",
        "updates": [
            {"$source": "anchoralarm", "values": [{"path": "navigation.anchor.position", "value": ANCHOR}]}
        ],
    }
    service._tracker.apply(json.dumps(boat_delta), 2000.0)
    now[0] = 2059.0
    assert "fixLost" not in service.snapshot()  # a cold GPS gets a minute
    now[0] = 2060.0
    assert service.snapshot()["fixLost"] is True


# -- over the wire -------------------------------------------------------------


def test_the_text_is_what_send_json_sent_and_made_once(monkeypatch: pytest.MonkeyPatch) -> None:
    snapshot = WireSnapshot({"status": "off", "name": "Blåhaj", "x": [1.5, None]})
    assert snapshot == {"status": "off", "name": "Blåhaj", "x": [1.5, None]}
    assert snapshot.text == '{"status":"off","name":"Blåhaj","x":[1.5,null]}'
    monkeypatch.setattr("mivnav.signalk.service.json.dumps", lambda *a, **k: pytest.fail("again"))
    assert snapshot.text.startswith('{"status"')


def test_a_slow_client_gets_the_newest_picture_and_every_signal() -> None:
    import asyncio

    from mivnav.api.signalk import _CLIENT_GONE, _PONG, _Inbox

    async def run() -> list[Any]:
        inbox = _Inbox()
        a, b, c, d = (WireSnapshot({"n": n}) for n in "abcd")
        for message in (a, b, _PONG, d, c, None, _CLIENT_GONE):  # c arrives late
            inbox.put(message)
        return [await inbox.get() for _ in range(5)]

    got = asyncio.run(run())
    assert got[0] == {"n": "b"}
    assert got[1] is _PONG
    assert got[2] == {"n": "d"}
    assert got[3] is None
    assert got[4] is _CLIENT_GONE


def test_all_clients_share_one_encoding(app_client: Any, monkeypatch: pytest.MonkeyPatch) -> None:  # noqa: F811
    client, runtime = app_client
    fake = FakeSignalK().start()
    encoded: list[int] = []
    real = WireSnapshot.text.fget

    def counting(self: WireSnapshot) -> str:
        if self._text is None:
            encoded.append(self.order)
        return real(self)

    monkeypatch.setattr(WireSnapshot, "text", property(counting))
    try:
        enable(runtime, fake)
        with (
            client.websocket_connect("/signalk/stream") as one,
            client.websocket_connect("/signalk/stream") as two,
            client.websocket_connect("/signalk/stream") as three,
        ):
            for ws in (one, two, three):
                wait_for(ws, lambda s: s["status"] == "connected")
            encoded.clear()
            fake.broadcast(fake.position(55.9, 12.6))
            for ws in (one, two, three):
                assert wait_for(ws, lambda s: s["self"] is not None)["self"]["lat"] == 55.9
            assert len(encoded) == 1
            # Nothing changed: nothing is sent, not even to be told so.
            fake.broadcast(fake.position(55.9, 12.6))
            time.sleep(0.6)
            assert len(encoded) == 1
    finally:
        fake.stop()


def test_history_and_anchor_watch_end_to_end(app_client: Any) -> None:  # noqa: F811
    client, runtime = app_client
    fake = FakeSignalK().start()

    def plugin(value: Any) -> dict[str, Any]:
        delta = fake.delta([("navigation.anchor.position", value)])
        delta["updates"][0]["$source"] = "anchoralarm"
        return delta

    try:
        body = client.get("/values/history").json()
        assert set(body) == {"step_s", "to", "series"}
        assert len(body["series"]["sog"]) == 360
        assert len(client.get("/values/history?minutes=5").json()["series"]["sog"]) == 30
        for bad in ("0", "61", "x"):
            assert client.get(f"/values/history?minutes={bad}").status_code == 422

        # Mounted under /api in the served app, like every route.
        from mivnav.api.app import served_app

        assert any(getattr(r, "path", "") == "/api" for r in served_app.routes)

        enable(runtime, fake)
        with client.websocket_connect("/signalk/stream") as ws:
            wait_for(ws, lambda s: s["status"] == "connected")
            assert client.get("/signalk/state").json()["anchorWatch"] is None
            fake.wait_sessions(1)
            fake.broadcast(plugin(None))
            wait_until(lambda: "anchor" in runtime.signalk().snapshot())
            time.sleep(0.3)  # one publish tick sees it raised
            fake.broadcast(plugin(ANCHOR))
            dropped = wait_for(ws, lambda s: s["anchorWatch"] is not None)["anchorWatch"]
            assert dropped["droppedAt"].endswith("+00:00")

            # A new dashboard value rebuilds the service: the record stays.
            runtime.patch_config({"signalk": {"extra_paths": ["tanks.fuel.0.currentLevel"]}})
            fake.wait_sessions(2)
            wait_until(lambda: runtime.signalk().snapshot()["status"] == "connected")
            wait_until(lambda: len(fake._clients) == 1)  # the old socket is gone
            fake.broadcast(plugin(ANCHOR))
            again = wait_for(ws, lambda s: s["anchorWatch"] is not None)["anchorWatch"]
            assert again == dropped
            fake.broadcast(plugin(None))
            wait_for(ws, lambda s: s["anchorWatch"] is None)
    finally:
        fake.stop()


def test_a_recorder_fault_never_reaches_the_publish_thread(tmp_path, monkeypatch):
    """The alarms ride the same thread."""
    recorder = Recorder(tmp_path / "a.json")

    def boom(*_a, **_k):
        raise RuntimeError("boom")

    monkeypatch.setattr(recorder._watch, "observe", boom)
    recorder.sample(None, AnchorState(), 0.0)
