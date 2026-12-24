# SPDX-License-Identifier: GPL-2.0-only
"""The anchoralarm plugin's state, as the tracker folds it (anchor.md)."""

from __future__ import annotations

import json
from typing import Any

import pytest

from mivnav.signalk import VesselTracker
from tests.fake_signalk import SELF_ID

#: The plugin's live notification, as measured on the boat 2026-10-21.
NORMAL = {
    "state": "normal",
    "method": ["visual", "sound"],
    "message": "Anchor Alarm - Normal",
    "id": "9d6e9d73-e919-40c3-8802-58351d896e8b",
    "status": {"silenced": False, "acknowledged": False, "canSilence": True,
               "canAcknowledge": True, "canClear": False},
}


def _tracker() -> VesselTracker:
    t = VesselTracker()
    t.apply(json.dumps({"self": f"vessels.{SELF_ID}"}), now=0.0)
    return t


def _send(t: VesselTracker, source: str, values: list[dict[str, Any]], context: str = SELF_ID) -> None:
    t.apply(json.dumps({"context": f"vessels.{context}",
                        "updates": [{"$source": source, "values": values}]}), now=0.0)


def _anchor(t: VesselTracker) -> dict[str, Any] | None:
    return t.snapshot(now=0.0, ttl=600.0).get("anchor")


def test_no_anchor_key_until_the_plugin_speaks() -> None:
    assert "anchor" not in _tracker().snapshot(now=0.0, ttl=600.0)


def test_a_raised_anchor_is_present_without_a_position() -> None:
    t = _tracker()
    _send(t, "anchoralarm", [
        {"path": "navigation.anchor.position", "value": None},
        {"path": "navigation.anchor.maxRadius", "value": None},
        {"path": "navigation.anchor.fudgeFactor", "value": 0},
        {"path": "notifications.navigation.anchor", "value": NORMAL},
    ])
    assert _anchor(t) == {
        "fudgeM": 0.0,
        "alarm": {"state": "normal", "message": "Anchor Alarm - Normal",
                  "id": NORMAL["id"], "sound": True, "acknowledged": False,
                  "canAcknowledge": True},
    }


def test_a_dropped_anchor_carries_its_watch() -> None:
    t = _tracker()
    _send(t, "anchoralarm", [
        {"path": "navigation.anchor.position",
         "value": {"latitude": 55.9, "longitude": 12.6, "altitude": -4.5}},
        {"path": "navigation.anchor.maxRadius", "value": 40},
        {"path": "navigation.anchor.currentRadius", "value": 12.5},
        {"path": "navigation.anchor.bearingTrue", "value": 3.141592653589793},
        {"path": "navigation.anchor.rodeLength", "value": 30},
    ])
    a = _anchor(t)
    assert a is not None
    assert (a["lat"], a["lng"], a["maxRadiusM"], a["currentRadiusM"], a["rodeLengthM"]) == (
        55.9, 12.6, 40.0, 12.5, 30.0)
    assert a["bearingTrueDeg"] == pytest.approx(180.0)


def test_raising_drops_everything_measured_against_the_anchor() -> None:
    t = _tracker()
    _send(t, "anchoralarm", [
        {"path": "navigation.anchor.position", "value": {"latitude": 55.9, "longitude": 12.6}},
        {"path": "navigation.anchor.currentRadius", "value": 12.5},
    ])
    _send(t, "anchoralarm", [{"path": "navigation.anchor.position", "value": None}])
    a = _anchor(t)
    assert a is not None and "lat" not in a and "currentRadiusM" not in a


def test_the_n2k_echo_of_the_alarm_is_ignored() -> None:
    """Measured on the boat: the N2K emitter's stale `emergency` sits beside
    the plugin's live `normal` on the same path. Only the plugin counts."""
    t = _tracker()
    _send(t, "anchoralarm", [{"path": "notifications.navigation.anchor", "value": NORMAL}])
    _send(t, "signalk-nmea2000-emitter-cannon", [
        {"path": "notifications.navigation.anchor",
         "value": {**NORMAL, "state": "emergency", "message": "Anchor Alarm - Emergency"}},
    ])
    a = _anchor(t)
    assert a is not None and a["alarm"]["state"] == "normal"


def test_an_acknowledged_emergency_is_shown_but_quiet() -> None:
    t = _tracker()
    _send(t, "anchoralarm", [{"path": "notifications.navigation.anchor", "value": {
        **NORMAL, "state": "emergency", "method": ["visual"],
        "status": {**NORMAL["status"], "acknowledged": True, "canAcknowledge": True}}}])
    a = _anchor(t)
    assert a is not None
    assert a["alarm"]["state"] == "emergency" and a["alarm"]["sound"] is False
    assert a["alarm"]["acknowledged"] is True


def test_another_vessels_anchor_is_not_ours() -> None:
    t = _tracker()
    _send(t, "anchoralarm", [{"path": "navigation.anchor.maxRadius", "value": 40}],
          context="urn:mrn:imo:mmsi:211000001")
    assert _anchor(t) is None


def test_an_anchor_object_delivered_whole_is_walked() -> None:
    t = _tracker()
    _send(t, "anchoralarm", [{"path": "navigation.anchor", "value": {
        "position": {"latitude": 55.9, "longitude": 12.6}, "maxRadius": 40}}])
    a = _anchor(t)
    assert a is not None and a["lat"] == 55.9 and a["maxRadiusM"] == 40.0


def test_the_subscription_asks_for_the_anchor_paths() -> None:
    from mivnav.signalk.service import SUBSCRIPTION

    paths = {s["path"] for s in SUBSCRIPTION["subscribe"]}
    assert {"navigation.anchor.position", "navigation.anchor.maxRadius",
            "notifications.navigation.anchor"} <= paths


def _fix(t: VesselTracker, lat: float, lng: float, now: float) -> None:
    t.apply(json.dumps({"context": f"vessels.{SELF_ID}", "updates": [{"values": [
        {"path": "navigation.position", "value": {"latitude": lat, "longitude": lng}}]}]}), now=now)


def test_the_swing_track_is_recorded_only_while_anchored_every_ten_seconds() -> None:
    t = _tracker()
    _fix(t, 55.9, 12.6, now=0.0)
    assert t.anchor_track() == []  # anchor up: nothing kept
    _send(t, "anchoralarm", [{"path": "navigation.anchor.position",
                              "value": {"latitude": 55.9, "longitude": 12.6}}])
    # The drop message itself records where the boat is (any own-ship
    # message offers the current fix), so the track starts at the drop.
    _fix(t, 55.9002, 12.6, now=5.0)  # < 10 s after the last kept: skipped
    _fix(t, 55.9003, 12.6, now=11.5)
    assert t.anchor_track() == [[12.6, 55.9, 0.0], [12.6, 55.9003, 11500.0]]


def test_a_new_anchor_position_starts_a_new_track_and_raising_clears_it() -> None:
    t = _tracker()
    _send(t, "anchoralarm", [{"path": "navigation.anchor.position",
                              "value": {"latitude": 55.9, "longitude": 12.6}}])
    _fix(t, 55.9001, 12.6, now=1.0)
    assert len(t.anchor_track()) == 1
    _send(t, "anchoralarm", [{"path": "navigation.anchor.position",
                              "value": {"latitude": 55.95, "longitude": 12.6}}])
    _fix(t, 55.9501, 12.6, now=20.0)
    assert t.anchor_track() == [[12.6, 55.9001, 0.0], [12.6, 55.9501, 20000.0]]
    _send(t, "anchoralarm", [{"path": "navigation.anchor.position", "value": None}])
    assert t.anchor_track() == []


def test_the_bow_offset_comes_from_any_source() -> None:
    t = _tracker()
    _send(t, "anchoralarm", [{"path": "navigation.anchor.maxRadius", "value": 40}])
    _send(t, "defaults", [{"path": "sensors.gps.fromBow", "value": 5.5}])
    a = _anchor(t)
    assert a is not None and a["gpsFromBowM"] == 5.5


# -- a plugin that says nothing (what a restarted one does) ---------------------


def _drop(t: VesselTracker, radius: float | None = 40) -> None:
    _send(t, "anchoralarm", [
        {"path": "navigation.anchor.position", "value": {"latitude": 55.9, "longitude": 12.6}},
        {"path": "navigation.anchor.maxRadius", "value": radius},
    ])


def test_a_silent_plugin_that_is_switched_on_means_the_anchor_is_up() -> None:
    """After a restart anchoralarm publishes nothing until something is
    dropped. Read as "no plugin", mivnav offered no way to drop."""
    t = _tracker()
    t.anchor.set_installed(True)
    assert _anchor(t) == {}
    t.anchor.set_installed(False)
    assert _anchor(t) is None


def test_a_watch_the_plugin_did_not_resume_is_not_shown_as_a_watch() -> None:
    t = _tracker()
    _drop(t)
    t.link_lost()
    _fix(t, 55.9, 12.6, now=100.0)
    a = _anchor(t)
    assert a is not None and a["maxRadiusM"] == 40.0  # it may still answer
    _fix(t, 55.9, 12.6, now=116.0)
    a = _anchor(t)
    assert a is not None and a["lat"] == 55.9 and "maxRadiusM" not in a


def test_a_resumed_watch_stays_a_watch() -> None:
    t = _tracker()
    _drop(t)
    t.link_lost()
    _fix(t, 55.9, 12.6, now=100.0)
    _drop(t)
    _fix(t, 55.9, 12.6, now=200.0)
    a = _anchor(t)
    assert a is not None and a["maxRadiusM"] == 40.0


def test_no_fixes_is_no_reason_to_give_up_the_watch() -> None:
    """The plugin only answers fixes: with a dead GPS it is silent, not gone."""
    t = _tracker()
    _drop(t)
    t.link_lost()
    _send(t, "gps", [{"path": "navigation.position", "value": None}])
    a = _anchor(t)
    assert a is not None and a["maxRadiusM"] == 40.0


def _restarted(tmp_path, boat_lat: float):
    """Down with no alarm set, then both servers restart: only our file knows."""
    from mivnav.signalk.recorder import Recorder

    path = tmp_path / "anchor-watch.json"
    clock = [0.0]
    before, t = Recorder(path, clock=lambda: clock[0]), _tracker()
    _drop(t, None)
    _fix(t, 55.9, 12.6, now=0.0)
    before.sample(t.own, t.anchor, 0.0)
    before.close()
    assert path.exists()
    after, t = Recorder(path, clock=lambda: clock[0]), _tracker()
    t.anchor.set_installed(True)
    for now in (100.0, 116.0):
        clock[0] = now
        _fix(t, boat_lat, 12.6, now=now)
        after.sample(t.own, t.anchor, now)
    after.close()
    return t, after, path


def test_an_unarmed_anchor_survives_a_restart_of_everything(tmp_path) -> None:
    t, recorder, _ = _restarted(tmp_path, 55.9002)
    assert _anchor(t) == {"lat": 55.9, "lng": 12.6}
    assert recorder.anchor_watch(t.anchor) is not None


def _sampled(tmp_path):
    from mivnav.signalk.recorder import Recorder

    clock = [0.0]
    r, t = Recorder(tmp_path / "w.json", clock=lambda: clock[0]), _tracker()
    t.anchor.set_installed(True)

    def at(now: float) -> None:
        clock[0] = now
        _fix(t, 55.9, 12.6, now=now)
        r.sample(t.own, t.anchor, now)

    return r, t, at


def test_signalk_shutting_down_is_not_a_raise(tmp_path) -> None:
    """The plugin's stop() publishes a null position just before the close."""
    r, t, at = _sampled(tmp_path)
    _drop(t)
    at(0.0)
    _send(t, "anchoralarm", [{"path": "navigation.anchor.position", "value": None}])
    at(1.0)
    t.link_lost()
    a = _anchor(t)
    assert a is not None and a["lat"] == 55.9
    at(2.0)
    assert r.anchor_watch(t.anchor) is not None


def test_a_real_raise_stays_raised_whatever_the_link_does_later(tmp_path) -> None:
    r, t, at = _sampled(tmp_path)
    _drop(t)
    at(0.0)
    _send(t, "anchoralarm", [{"path": "navigation.anchor.position", "value": None}])
    assert "lat" not in (_anchor(t) or {})  # shown at once
    at(1.0)
    at(7.0)
    t.link_lost()
    assert "lat" not in (_anchor(t) or {})
    assert r.anchor_watch(t.anchor) is None


def test_the_first_drop_after_a_restart_has_its_time(tmp_path) -> None:
    r, t, at = _sampled(tmp_path)
    for now in (0.0, 16.0):
        at(now)
    _drop(t, None)
    at(17.0)
    watch = r.anchor_watch(t.anchor)
    assert watch is not None and watch["droppedAt"] is not None


def test_an_anchor_left_far_behind_is_forgotten(tmp_path) -> None:
    t, _, path = _restarted(tmp_path, 55.95)
    assert _anchor(t) == {}
    assert not path.exists()


@pytest.mark.parametrize(("body", "expected"), [
    ({"plugins": [{"id": "anchoralarm", "enabled": True}]}, True),
    ({"plugins": [{"id": "anchoralarm", "enabled": False}]}, False),
    ({"plugins": [{"id": "kip", "enabled": True}]}, False),
    ({"message": "what?"}, None),
    (None, None),
])
def test_asking_signalk_whether_the_plugin_is_on(body, expected) -> None:
    import asyncio
    import threading
    from http.server import BaseHTTPRequestHandler, HTTPServer

    from mivnav.signalk.service import _plugin_on

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:  # noqa: N802
            self.send_response(200 if body is not None else 404)
            self.end_headers()
            self.wfile.write(json.dumps(body).encode())

        def log_message(self, *args: Any) -> None:
            pass

    server = HTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        url = f"http://127.0.0.1:{server.server_address[1]}/signalk/v2/features"
        assert asyncio.run(_plugin_on(url, "anchoralarm")) is expected
    finally:
        server.shutdown()
        server.server_close()
