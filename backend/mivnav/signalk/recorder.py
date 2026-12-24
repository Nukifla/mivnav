# SPDX-License-Identifier: GPL-2.0-only
"""Feeds the last hour's :class:`~mivnav.signalk.history.History` and the
:class:`~mivnav.signalk.anchor_watch.AnchorWatch` from the tracker, once per
publish tick on the SignalK service's own thread.

Lives on the ``Runtime``, not on the service: adding a dashboard value edits
the SignalK config, which rebuilds the service, and must not cost the hour.
Hence its own lock — for a moment the old and the new service both feed it.

A value counts once per REPORT (its arrival stamp changed), never because it
is still the latest one: that is what keeps a dead sensor out.
"""

from __future__ import annotations

import logging
import math
import threading
import time
from collections.abc import Callable
from datetime import UTC, datetime
from pathlib import Path
from typing import TYPE_CHECKING, Any

from mivnav.signalk import anchor_watch
from mivnav.signalk.anchor_watch import AnchorWatch, metres
from mivnav.signalk.history import STEP_S, History

if TYPE_CHECKING:
    from mivnav.signalk.anchor import AnchorState
    from mivnav.signalk.model import Vessel

log = logging.getLogger(__name__)

#: Same meaning (and number) as ``model.STALE_AFTER``, which cannot be
#: imported here without a cycle; pinned equal by a test.
FRESH_S = 10.0

#: A remembered anchor further off than any chain reaches has been raised.
RECALL_WITHIN_M = 200.0

#: The depth tile's order of preference: the first live one leads.
_DEPTHS = (
    ("depthBelowSurfaceM", "depth_below_surface_m"),
    ("depthBelowTransducerM", "depth_below_transducer_m"),
    ("depthBelowKeelM", "depth_below_keel_m"),
)


class Recorder:
    def __init__(
        self, path: Path | None = None, *, clock: Callable[[], float] = time.monotonic
    ) -> None:
        #: Resolved on each use: tests point XDG at a tmp dir after import.
        self._path = path
        self._clock = clock
        self._lock = threading.Lock()
        self._history = History()
        self._watch = AnchorWatch()
        self._loaded = False
        self._sample_failing = False
        self._url: str | None = None
        self._save_failing = False
        #: Reading → the arrival stamp last counted.
        self._counted: dict[str, float] = {}
        #: When the plugin last measured the distance / the boat last had a fix.
        self._radius_mono = -math.inf
        self._fix_mono = -math.inf

    @property
    def path(self) -> Path:
        return self._path or anchor_watch.default_path()

    def bind(self, url: str | None) -> None:
        """Which SignalK the values come from now. Another box may be another
        boat, so its hour starts empty; off, or the same one, keeps it."""
        with self._lock:
            if url is not None and self._url is not None and url != self._url:
                self._history.clear()
            self._url = url or self._url

    # -- writing (the service's thread) --------------------------------------

    def sample(self, own: Vessel | None, anchor: AnchorState, now: float) -> None:
        """``now`` is the wall clock the tracker stamps arrivals with. Never
        raises: this only observes, and the alarms ride the same thread."""
        try:
            self._sample(own, anchor, now)
        except Exception:  # noqa: BLE001
            if not self._sample_failing:
                log.exception("recording the dashboard history failed")
            self._sample_failing = True

    def _sample(self, own: Vessel | None, anchor: AnchorState, now: float) -> None:
        with self._lock:
            mono = self._clock()
            if not self._loaded:
                self._loaded = True
                self._watch.restore(anchor_watch.load(self.path))
            if own is not None:
                self._wind_dir(own, now, mono)
            if anchor.silent and anchor.at is None and own is not None and own.has_fix:
                self._recall(own, anchor)
            if anchor.raise_settled(now) and self._watch.observe(
                anchor.at, anchor.known, now, mono
            ):
                self._history.forget("anchor")
                self._radius_mono = -math.inf
                # A distance measured to the old anchor is not one to this.
                self._counted["radius"] = anchor.radius_reports
            if own is not None:
                self._values(own, now, mono)
                self._distance(own, anchor, mono)

    def _recall(self, own: Vessel, anchor: AnchorState) -> None:
        """After a restart the plugin does not mention an anchor that is down
        with no alarm set; our own record does."""
        at = self._watch.at
        if at is None:
            return
        assert own.lat is not None and own.lng is not None
        if metres(at, (own.lat, own.lng)) <= RECALL_WITHIN_M:
            anchor.recall(*at)
        else:
            self._watch.forget()

    def _new(self, name: str, stamp: float | None) -> bool:
        if stamp is None or self._counted.get(name) == stamp:
            return False
        self._counted[name] = stamp
        return True

    def _values(self, own: Vessel, now: float, mono: float) -> None:
        h = self._history
        if self._new("sog", own.motion_at.get("sogMs")) and _ok(own.sog_ms):
            h.add("sog", own.sog_ms, mono)
        if self._new("hdg", own.motion_at.get("headingDeg")) and _ok(own.heading_deg):
            h.add("hdg", own.heading_deg, mono)
        tws, aws = own.seen_at.get("twsMs"), own.seen_at.get("awsMs")
        if self._new("tws", tws) and _ok(own.tws_ms):
            h.add("tws", own.tws_ms, mono)
            self._watch.wind(own.tws_ms)
        if self._new("aws", aws) and _ok(own.aws_ms):
            h.add("aws", own.aws_ms, mono)
            # At anchor the two are the same wind; many boats only have this.
            if tws is None or now - tws >= FRESH_S:
                self._watch.wind(own.aws_ms)
        for wire, attr in _DEPTHS:
            stamp, value = own.seen_at.get(wire), getattr(own, attr)
            if stamp is None or now - stamp >= FRESH_S or not _ok(value):
                continue
            if self._new(wire, stamp):
                h.add("depth", value, mono)
                self._watch.depth(value, mono)
            break

    def _wind_dir(self, own: Vessel, now: float, mono: float) -> None:
        """True wind direction = heading + true wind angle, both live."""
        turned = own.motion_at.get("headingDeg")
        if not self._new("twd", own.seen_at.get("twaDeg")) or turned is None:
            return
        if now - turned < FRESH_S and _ok(own.heading_deg) and _ok(own.twa_deg):
            self._watch.wind_dir((own.heading_deg + own.twa_deg) % 360.0, mono)

    def _distance(self, own: Vessel, anchor: AnchorState, mono: float) -> None:
        """How far out the boat is: the plugin's own measurement while it
        gives one, else (alarm not armed) from the fix. Neither without a
        live fix — a distance from a dead GPS is not a distance."""
        new_fix = self._new("fix", own.position_seen_at) and own.has_fix
        if new_fix:
            self._fix_mono = mono
        new_radius = self._new("radius", anchor.radius_reports)
        if anchor.at is None or mono - self._fix_mono >= FRESH_S:
            return
        value: float | None = None
        if new_radius and _ok(anchor.radius_m):
            self._radius_mono = mono
            value = anchor.radius_m
        elif new_fix and mono - self._radius_mono >= FRESH_S:
            assert own.lat is not None and own.lng is not None
            value = metres(anchor.at, (own.lat, own.lng))
        if _ok(value):
            self._history.add("anchor", value, mono)
            self._watch.distance(value, mono)

    # -- reading -------------------------------------------------------------

    def anchor_watch(self, anchor: AnchorState) -> dict[str, Any] | None:
        with self._lock:
            return self._watch.wire(anchor.at)

    def history(self, minutes: int) -> dict[str, Any]:
        with self._lock:
            mono, now = self._clock(), time.time()
            series, end = self._history.read(minutes, mono)
        to = datetime.fromtimestamp(now - (mono - end), UTC)
        return {"step_s": STEP_S, "to": to.isoformat(timespec="seconds"), "series": series}

    # -- disk (never under the service's lock) ---------------------------------

    def save_if_due(self, *, force: bool = False) -> None:
        with self._lock:
            mono = self._clock()
            if not self._watch.due(mono, force=force):
                return
            payload = self._watch.take(mono)
        try:
            anchor_watch.save(self.path, payload)
        except OSError as e:
            # A full or read-only card: the record lives on in RAM, and the
            # next change tries again. Said once, not once a minute.
            if not self._save_failing:
                log.warning("could not save the anchor record to %s: %s", self.path, e)
            self._save_failing = True
        else:
            self._save_failing = False

    def close(self) -> None:
        self.save_if_due(force=True)


def _ok(value: float | None) -> bool:
    return value is not None and math.isfinite(value)
