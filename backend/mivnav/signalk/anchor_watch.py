# SPDX-License-Identifier: GPL-2.0-only
"""What has happened since the anchor went down: furthest out, most wind,
least depth, where the wind was. The snapshot's ``anchorWatch``.

OBSERVES ONLY. The anchor alarm belongs to SignalK's anchoralarm plugin;
nothing here is read by it, or by any alarm of ours.

One record belongs to one anchor POSITION. A new position (a new drop, or
the anchor moved on the chart) starts a new record; a raise ends it. The
record is kept in ``$XDG_STATE_HOME/mivnav/anchor-watch.json`` so a restart
at anchor does not lose the night, and is only picked up again if SignalK
reports the anchor in the same place.
"""

from __future__ import annotations

import json
import logging
import math
import os
import tempfile
from collections import deque
from dataclasses import asdict, dataclass
from datetime import UTC, datetime
from pathlib import Path
from statistics import median
from typing import Any

from mivnav.signalk.history import circular_mean, round_direction

log = logging.getLogger(__name__)

#: Positions closer than this are the same anchor (float noise in a
#: republished position); moving it on purpose by less changes nothing.
SAME_ANCHOR_M = 1.0
#: New extremes reach the disk at most this often. A drop and a raise are
#: written at once.
SAVE_EVERY_S = 60.0
#: The wind direction at the drop is the mean over this long before it (the
#: boat is still turning), or the first one reported this soon after.
DROP_WIND_S = 30.0

_M_PER_DEG = 111_320.0


def metres(a: tuple[float, float], b: tuple[float, float]) -> float:
    """Between two ``(lat, lng)``, equirectangular — the same formula as the
    anchor card's, and good to centimetres at these distances."""
    dy = (a[0] - b[0]) * _M_PER_DEG
    dlng = (a[1] - b[1] + 180.0) % 360.0 - 180.0
    return math.hypot(dy, dlng * _M_PER_DEG * math.cos(math.radians(a[0])))


def default_path() -> Path:
    state_home = Path(os.environ.get("XDG_STATE_HOME", Path.home() / ".local" / "state"))
    return state_home / "mivnav" / "anchor-watch.json"


@dataclass
class Record:
    lat: float
    lng: float
    #: ISO 8601 UTC, or ``None`` when the anchor was already down when we
    #: first heard of it: we do not know, and "now" would be a wrong answer.
    dropped_at: str | None = None
    furthest_m: float | None = None
    most_wind_ms: float | None = None
    least_depth_m: float | None = None
    wind_dir_at_drop_deg: float | None = None

    @property
    def at(self) -> tuple[float, float]:
        return self.lat, self.lng

    def wire(self) -> dict[str, Any]:
        return {
            "droppedAt": self.dropped_at,
            "furthestM": self.furthest_m,
            "mostWindMs": self.most_wind_ms,
            "leastDepthM": self.least_depth_m,
            "windDirAtDropDeg": self.wind_dir_at_drop_deg,
        }


class _Steady:
    """The median of the last few readings, so one wild fix or echo cannot
    become the night's extreme. Three readings before it says anything."""

    MIN = 3
    #: Readings this far apart are not a run.
    GAP_S = 30.0

    def __init__(self, window_s: float) -> None:
        self._window_s = window_s
        self._readings: deque[tuple[float, float]] = deque()

    def add(self, value: float, mono: float) -> float | None:
        r = self._readings
        if r and mono - r[-1][0] > self.GAP_S:
            r.clear()
        r.append((mono, value))
        while len(r) > self.MIN and mono - r[0][0] > self._window_s:
            r.popleft()
        return median(v for _, v in r) if len(r) >= self.MIN else None

    def clear(self) -> None:
        self._readings.clear()


class AnchorWatch:
    """Not thread-safe by itself: :class:`~mivnav.signalk.recorder.Recorder`
    owns the lock. ``mono`` is a monotonic clock, in seconds."""

    def __init__(self) -> None:
        self._record: Record | None = None
        #: Was the anchor's state known a moment ago? Only then is a new
        #: position a drop we SAW, with a time to it.
        self._known = False
        self._dropped_mono: float | None = None
        self._distance = _Steady(3.0)
        self._depth = _Steady(5.0)
        self._wind_dirs: deque[tuple[float, float]] = deque()
        self._unsaved = False
        self._urgent = False
        self._saved_mono = -math.inf

    def restore(self, record: Record | None) -> None:
        self._record = record

    @property
    def at(self) -> tuple[float, float] | None:
        """``(lat, lng)`` of the anchor the record is about."""
        return self._record.at if self._record is not None else None

    def forget(self) -> None:
        if self._record is not None:
            self._start(None)

    def observe(
        self, at: tuple[float, float] | None, confirmed: bool, now: float, mono: float
    ) -> bool:
        """Take in where SignalK says the anchor is (``None`` = up).
        ``confirmed`` = it has said so on this connection; until then there
        is nothing to conclude. True when the record began or ended."""
        if not confirmed:
            self._known = False
            return False
        saw_it, self._known = self._known, True
        if at is None:
            if self._record is None:
                return False
            self._start(None)
            return True
        if self._record is not None and metres(self._record.at, at) <= SAME_ANCHOR_M:
            return False
        record = Record(*at)
        self._start(record)
        if saw_it:
            record.dropped_at = datetime.fromtimestamp(now, UTC).isoformat(timespec="seconds")
            self._dropped_mono = mono
            recent = [d for t, d in self._wind_dirs if mono - t <= DROP_WIND_S]
            if recent:
                record.wind_dir_at_drop_deg = round_direction(circular_mean(recent))
        return True

    def _start(self, record: Record | None) -> None:
        self._record = record
        self._dropped_mono = None
        self._distance.clear()
        self._depth.clear()
        self._unsaved = self._urgent = True

    # -- readings, each called once per NEW report ---------------------------

    def distance(self, value: float, mono: float) -> None:
        steady = self._distance.add(value, mono)
        if self._record is not None and steady is not None:
            self._extreme("furthest_m", steady, max)

    def depth(self, value: float, mono: float) -> None:
        steady = self._depth.add(value, mono)
        if self._record is not None and steady is not None:
            self._extreme("least_depth_m", steady, min)

    def wind(self, value: float) -> None:
        if self._record is not None:
            self._extreme("most_wind_ms", value, max)

    def wind_dir(self, deg: float, mono: float) -> None:
        self._wind_dirs.append((mono, deg))
        while mono - self._wind_dirs[0][0] > DROP_WIND_S:
            self._wind_dirs.popleft()
        r = self._record
        if (
            r is not None
            and r.wind_dir_at_drop_deg is None
            and self._dropped_mono is not None
            and mono - self._dropped_mono <= DROP_WIND_S
        ):
            r.wind_dir_at_drop_deg = round_direction(deg % 360.0)
            self._unsaved = True

    def _extreme(self, attr: str, value: float, pick: Any) -> None:
        # Rounded before comparing: the snapshot is sent on every change, and
        # nobody needs a message per centimetre.
        value = round(value, 1)
        old = getattr(self._record, attr)
        new = value if old is None else pick(old, value)
        if new != old:
            setattr(self._record, attr, new)
            self._unsaved = True

    # -- reading -------------------------------------------------------------

    def wire(self, at: tuple[float, float] | None) -> dict[str, Any] | None:
        """The snapshot's ``anchorWatch`` for the anchor at ``at`` — ``None``
        while it is up, or while SignalK has not said where it is."""
        if self._record is None or at is None or metres(self._record.at, at) > SAME_ANCHOR_M:
            return None
        return self._record.wire()

    def due(self, mono: float, *, force: bool = False) -> bool:
        return self._unsaved and (
            force or self._urgent or mono - self._saved_mono >= SAVE_EVERY_S
        )

    def take(self, mono: float) -> dict[str, Any] | None:
        """What to write now (``None`` = remove the file); marks it saved."""
        self._unsaved = self._urgent = False
        self._saved_mono = mono
        return asdict(self._record) if self._record is not None else None


# -- disk ----------------------------------------------------------------------


def load(path: Path) -> Record | None:
    """The saved record, or ``None`` when there is none or it is unreadable —
    a bad file costs the extremes, never the connection."""
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
        lat, lng = _num(raw["lat"]), _num(raw["lng"])
        if lat is None or lng is None:
            raise ValueError("no anchor position")
        dropped_at = raw.get("dropped_at")
        return Record(
            lat,
            lng,
            dropped_at=dropped_at if isinstance(dropped_at, str) else None,
            furthest_m=_num(raw.get("furthest_m")),
            most_wind_ms=_num(raw.get("most_wind_ms")),
            least_depth_m=_num(raw.get("least_depth_m")),
            wind_dir_at_drop_deg=_num(raw.get("wind_dir_at_drop_deg")),
        )
    except FileNotFoundError:
        return None
    except (OSError, ValueError, KeyError, TypeError, AttributeError) as e:
        log.warning("ignoring the unreadable anchor record at %s: %s", path, e)
        return None


def save(path: Path, payload: dict[str, Any] | None) -> None:
    if payload is None:
        path.unlink(missing_ok=True)
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}.")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as out:
            json.dump(payload, out, indent=2)
        os.replace(tmp, path)
    except BaseException:
        Path(tmp).unlink(missing_ok=True)
        raise


def _num(value: Any) -> float | None:
    if isinstance(value, int | float) and not isinstance(value, bool) and math.isfinite(value):
        return float(value)
    return None
