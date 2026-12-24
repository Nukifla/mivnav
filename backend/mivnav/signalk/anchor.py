# SPDX-License-Identifier: GPL-2.0-only
"""The anchor watch as SignalK's anchoralarm plugin reports it. Own-ship,
read-only: the plugin is the watcher (anchor.md Q1); mivnav only shows it.

Source-filtered on purpose. ``signalk-nmea2000-emitter-cannon`` writes its
own copy of the anchor alarm back onto ``notifications.navigation.anchor`` —
measured on the boat as a stale ``emergency`` beside the plugin's live
``normal``. Latest-delta-wins would show that echo as the current state, so
only updates whose ``$source`` is the plugin are folded in.
"""

from __future__ import annotations

import math
from collections import deque
from dataclasses import dataclass, field
from typing import Any

#: The plugin's id, which is also the ``$source`` it publishes under
#: (``app.handleMessage(plugin.id, …)``).
PLUGIN_SOURCE = "anchoralarm"

_DEG = 180.0 / math.pi

#: The GPS antenna's distance from the bow, metres — SignalK's own path for
#: it (vessel base data), the one the plugin itself reads. Own-ship, any
#: source: it is boat configuration, not the plugin's output.
FROM_BOW_PATH = "sensors.gps.fromBow"

#: The swing track: one own-ship fix per this many seconds while anchored,
#: for this long. Kept HERE, on the always-on server — the plugin's own
#: track is behind an admin-only route (signalk-server makes every plugin
#: route admin unless the plugin opts it down, and anchoralarm 2.0.1 does
#: not), and the History API's track collapses a stay at anchor to a point
#: by design (track.geometry.collapse_stays).
TRACK_EVERY_S = 10.0
TRACK_MAX = int(24 * 3600 / TRACK_EVERY_S)

#: While it watches, the plugin answers every own-ship fix. Fixes for this
#: long on a new connection without a word from it mean it watches nothing:
#: after a restart it resumes an armed anchor and says nothing of any other
#: (raised, or down with no radius yet — measured, anchoralarm 2.0.1).
SILENT_AFTER_S = 15.0
#: The plugin also says "raised" when SignalK shuts down, half a second
#: before the connection closes (measured). A raise is one only once the
#: connection has outlived it by this long.
RAISE_SETTLES_S = 5.0


def is_plugin_source(update: dict[str, Any]) -> bool:
    """Did this update come from the anchoralarm plugin? ``$source`` is the
    v1 stream's form; ``source.label`` is accepted too, for a server that
    sends the object form instead."""
    src = update.get("$source")
    if not isinstance(src, str):
        source = update.get("source")
        src = source.get("label") if isinstance(source, dict) else None
    return isinstance(src, str) and src.split(".", 1)[0] == PLUGIN_SOURCE


@dataclass
class Anchor:
    lat: float | None = None
    lng: float | None = None
    max_radius_m: float | None = None
    current_radius_m: float | None = None
    bearing_true_deg: float | None = None
    rode_length_m: float | None = None
    fudge_m: float | None = None
    #: `sensors.gps.fromBow` — not the plugin's, but what a drop needs to
    #: put the anchor at the bow rather than at the antenna.
    gps_from_bow_m: float | None = None
    #: The plugin's ``notifications.navigation.anchor`` value, reduced.
    alarm: dict[str, Any] | None = None
    #: True once the plugin has said anything.
    seen: bool = field(default=False, repr=False)
    #: Does SignalK list the plugin as switched on? ``None`` = not known.
    #: Needed because a plugin with a raised anchor says nothing at all.
    installed: bool | None = field(default=None, repr=False)

    def wire(self) -> dict[str, Any] | None:
        """``None`` = no plugin; without a position = anchor up."""
        if self.lat is None and not (self.seen if self.installed is None else self.installed):
            return None
        out: dict[str, Any] = {}
        for key, value in (
            ("lat", self.lat),
            ("lng", self.lng),
            ("maxRadiusM", self.max_radius_m),
            ("currentRadiusM", self.current_radius_m),
            ("bearingTrueDeg", self.bearing_true_deg),
            ("rodeLengthM", self.rode_length_m),
            ("fudgeM", self.fudge_m),
            ("gpsFromBowM", self.gps_from_bow_m),
            ("alarm", self.alarm),
        ):
            if value is not None:
                out[key] = value
        return out


def _number(value: Any) -> float | None:
    if isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value):
        return float(value)
    return None


def _set_position(anchor: Anchor, value: Any) -> None:
    # `null` is the plugin's "raised" — position and everything measured
    # against it go together, so a stale radius can't outlive its anchor.
    if not isinstance(value, dict):
        anchor.lat = anchor.lng = None
        anchor.current_radius_m = anchor.bearing_true_deg = None
        return
    lat, lng = _number(value.get("latitude")), _number(value.get("longitude"))
    if lat is not None and lng is not None:
        anchor.lat, anchor.lng = lat, lng


def _set_alarm(anchor: Anchor, value: Any) -> None:
    """Keep what the browser acts on: the state, the plugin's message, the
    notifications-API ``id`` (for a server-side ACK), whether it should make
    noise now (``method`` — the server drops ``sound`` once acknowledged),
    and whether it can still be acknowledged."""
    if not isinstance(value, dict) or not isinstance(value.get("state"), str):
        anchor.alarm = None
        return
    alarm: dict[str, Any] = {"state": value["state"]}
    if isinstance(value.get("message"), str):
        alarm["message"] = value["message"]
    if isinstance(value.get("id"), str):
        alarm["id"] = value["id"]
    method = value.get("method")
    # A missing method breaks the spec; read it as "visual + sound" so a
    # non-conforming server still alarms. `[]` is real: "acknowledged, quiet".
    alarm["sound"] = "sound" in method if isinstance(method, list) else True
    status = value.get("status")
    if isinstance(status, dict):
        alarm["acknowledged"] = status.get("acknowledged") is True
        alarm["canAcknowledge"] = status.get("canAcknowledge") is True
    anchor.alarm = alarm


def _setter(attr: str, scale: float = 1.0):
    def apply(anchor: Anchor, value: Any) -> None:
        n = _number(value)
        setattr(anchor, attr, None if n is None else n * scale)

    return apply


_HANDLERS = {
    "navigation.anchor.position": _set_position,
    "navigation.anchor.maxRadius": _setter("max_radius_m"),
    "navigation.anchor.currentRadius": _setter("current_radius_m"),
    "navigation.anchor.bearingTrue": _setter("bearing_true_deg", _DEG),
    "navigation.anchor.rodeLength": _setter("rode_length_m"),
    "navigation.anchor.fudgeFactor": _setter("fudge_m"),
    "notifications.navigation.anchor": _set_alarm,
}

_MAX_DEPTH = 4


class AnchorState:
    """Folds the plugin's own-ship deltas into one :class:`Anchor`. Same
    threading contract as :class:`~mivnav.signalk.model.CourseState`; the
    caller has already checked :func:`is_plugin_source`."""

    def __init__(self) -> None:
        self._anchor = Anchor()
        #: `(lng, lat, time_ms)`, oldest first — see :data:`TRACK_EVERY_S`.
        self._track: deque[tuple[float, float, float]] = deque(maxlen=TRACK_MAX)
        #: The anchor the track belongs to; a drop, move or raise starts afresh.
        self._track_for: tuple[float, float] | None = None
        #: Has the plugin said where the anchor is (or that it is up) on this
        #: connection? What was heard before an outage may be out of date.
        self.confirmed = False
        #: How many distances the plugin has reported: a count, so a repeat
        #: of the same distance still reads as a new report.
        self.radius_reports = 0
        #: Fixes keep coming and the plugin says nothing: it is not watching.
        self.silent = False
        self._fixes_since: float | None = None
        #: Where the anchor was before a raise that may be a shutdown.
        self._was_at: tuple[float, float] | None = None
        self._raise_seen: float | None = None

    @property
    def at(self) -> tuple[float, float] | None:
        """``(lat, lng)`` of the anchor, ``None`` while up or unknown."""
        a = self._anchor
        return (a.lat, a.lng) if a.lat is not None and a.lng is not None else None

    @property
    def radius_m(self) -> float | None:
        """The distance from the anchor as the plugin last measured it."""
        return self._anchor.current_radius_m

    @property
    def known(self) -> bool:
        """Is what this says about the anchor true now, on this connection?"""
        return self.confirmed or (self.silent and self._anchor.installed is True)

    def link_lost(self) -> None:
        self.confirmed = self.silent = False
        self._fixes_since = None
        if self._was_at is not None:  # not raised: SignalK was shutting down
            self.recall(*self._was_at)
            self._was_at = self._raise_seen = None

    def raise_settled(self, now: float) -> bool:
        """False while the last "raised" may still turn out to be SignalK
        shutting down. Needs calling now and then to notice time passing."""
        if self._was_at is None:
            return True
        if self._raise_seen is None:
            self._raise_seen = now
        if now - self._raise_seen < RAISE_SETTLES_S:
            return False
        self._was_at = self._raise_seen = None
        return True

    def set_installed(self, installed: bool | None) -> None:
        self._anchor.installed = installed

    def heard_fix(self, now: float) -> None:
        """An own-ship fix arrived. See :data:`SILENT_AFTER_S`: an anchor the
        plugin did not resume keeps its place but is shown as not watched."""
        self.raise_settled(now)
        if self.confirmed or self.silent:
            return
        if self._fixes_since is None:
            self._fixes_since = now
        elif now - self._fixes_since >= SILENT_AFTER_S:
            self.silent = True
            a = self._anchor
            a.max_radius_m = a.current_radius_m = a.bearing_true_deg = a.alarm = None

    def recall(self, lat: float, lng: float) -> None:
        """The anchor is still down at a place we remember and the plugin no
        longer mentions. Shown without an alarm until one is set."""
        self._anchor.lat, self._anchor.lng = lat, lng

    def apply(self, path: str, value: Any) -> None:
        self._apply(path, value, 0)

    def set_from_bow(self, value: Any) -> None:
        """``sensors.gps.fromBow``, from whichever source reports it. Does not
        mark the plugin as heard — only the plugin's own updates do."""
        self._anchor.gps_from_bow_m = _number(value)

    def record(self, lng: float, lat: float, now: float) -> None:
        """Offer one own-ship fix to the swing track. Kept only while the
        anchor is down, at most one per :data:`TRACK_EVERY_S`."""
        at = self.at
        if at != self._track_for:
            self._track.clear()
            self._track_for = at
        if at is None:
            return
        t_ms = now * 1000.0
        if self._track and t_ms - self._track[-1][2] < TRACK_EVERY_S * 1000.0:
            return
        self._track.append((lng, lat, t_ms))

    def track(self) -> list[list[float]]:
        """The swing track since the drop, ``[[lng, lat, time_ms], …]``, oldest
        first. Empty while the anchor is up."""
        a = self._anchor
        if a.lat is None or (a.lat, a.lng) != self._track_for:
            return []
        return [list(fix) for fix in self._track]

    def _apply(self, path: str, value: Any, depth: int) -> None:
        handler = _HANDLERS.get(path)
        if handler is not None:
            was = self.at
            handler(self._anchor, value)
            self._anchor.seen = True
            if path == "navigation.anchor.position":
                self.confirmed = True
                self.silent = False
                if self.at is not None:
                    self._was_at = self._raise_seen = None
                elif was is not None:
                    self._was_at, self._raise_seen = was, None
            elif path == "navigation.anchor.currentRadius":
                self.radius_reports += 1
            return
        # `navigation.anchor` delivered whole, as an object. Not the
        # notification: its value IS an object and is matched above.
        if isinstance(value, dict) and depth < _MAX_DEPTH:
            for key, child in value.items():
                if isinstance(key, str):
                    self._apply(f"{path}.{key}" if path else key, child, depth + 1)

    def snapshot(self) -> dict[str, Any] | None:
        return self._anchor.wire()
