# SPDX-License-Identifier: GPL-2.0-only
"""Keeps the whole map ready for this boat, ahead of any route.

Where a boat can go, and the network of ways there, takes seconds to work out
for a trip's part of the map and a moment to read. So it is worked out for
every square of the map in the background and kept beside it
(``chartcore/src/routing/mesh/ready.rs``): again when the boat, its settings,
the charts or the code change, and first round where the boat is.

Reading it takes a moment too, more than that on a Raspberry Pi for a long
trip. So as much of the map round the boat as memory allows is kept open
(:func:`.mesh_plan.keep_home`): a trip there waits for nothing but its search.

A few squares at a time, each time in a child process (:mod:`.ready_child`)
of low priority: routes go first, and its memory is gone afterwards.
"""

from __future__ import annotations

import json
import logging
import os
import signal
import subprocess
import sys
import threading
import time
from collections.abc import Callable
from pathlib import Path

import chartcore
from mivnav.memory import trim_heap

from . import memguard
from .boat import boat_draft, draft_from_signalk, for_draft
from .chart_map import ChartMap, File, Square, apart, current
from .geo import Point
from .memguard import SERVER_RESERVE
from .mesh_plan import MeshUnavailable, boat_and_taste, keep_home, let_go, map_key, open_charts

log = logging.getLogger(__name__)

_CHILD = Path(__file__).with_name("ready_child.py")
TICK_S = 5.0
#: So many bytes of squares at a time, those round them included. More is less
#: work in all, and more memory at once: about so many times that.
BLOCK_BYTES = 160 << 20
MEMORY_PER_BYTE = 6
MEMORY_LEAST = 200 << 20
#: And no farther apart than so many squares: work is done for the box round
#: them all, empty or not.
BLOCK_WIDE = 48
#: A child that takes longer than this hangs.
BLOCK_TIMEOUT_S = 900.0
#: SignalK is given so long to say how deep the boat is before the default counts.
DRAFT_WAIT_S = 120.0
#: Open, with the boat's water on it, a square takes so many times what it does on disk.
HOME_MEMORY_PER_BYTE = 2.4
#: The map kept open may take this part of the free memory, and is let go of
#: when less than so much is left.
HOME_SHARE = 0.65
HOME_LEAST_FREE = 500 << 20
MAX_HOME_BYTES = 1536 << 20
#: Then so long before the next try, and between looks whether more fits by now:
#: at least so many times as much, or it is not worth opening it all again.
HOME_RETRY_S = 900.0
HOME_GROWN = 1.1
#: It is opened anew when the boat is this many squares from where it was then.
HOME_MOVED = 2


def next_block(here: ChartMap, missing: set[Square], home: Square) -> tuple[set, set]:
    """Which squares to do next, and all to open for it: the one nearest to
    ``home`` and what else fits round it."""

    first = min(missing, key=lambda s: (apart(s, home), s))
    wanted: set[Square] = set()
    opened: set[Square] = set()
    size = 0
    for s in sorted(missing, key=lambda s: (apart(s, first), s)):
        round_ = {(s[0] + dx, s[1] + dy) for dx in (-1, 0, 1) for dy in (-1, 0, 1)}
        new = (round_ & here.squares.keys()) - opened
        more = sum(here.squares[n][1] for n in new)
        if wanted and (size + more > BLOCK_BYTES or apart(s, first) > BLOCK_WIDE):
            break
        wanted.add(s)
        opened |= new
        size += more
    return wanted, opened


class ReadyMaker:
    def __init__(
        self,
        config: Callable[[], object],
        service: Callable[[], object | None],
        signalk: Callable[[], object] | None,
        wait: Callable[[], bool],
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._config = config
        self._service = service
        self._signalk = signalk
        #: Something else needs the machine: a build, an install.
        self._wait = wait
        self._clock = clock
        self._started = clock()
        self._halt = threading.Event()
        self._thread: threading.Thread | None = None
        self._child: subprocess.Popen | None = None
        self._lock = threading.Lock()
        #: The map and boat last looked at, and what was still to do then.
        self._for: tuple | None = None
        self._missing: set[Square] = set()
        #: Of those, what could not be done.
        self._failed: set[Square] = set()
        #: The map kept open: for which map and boat, round which square.
        self._open_for: tuple | None = None
        self._open_at: Square | None = None
        self._open_files: list[File] = []
        self._no_home_until = 0.0
        self._grow_after = 0.0
        self.state = "not started"

    def start(self) -> None:
        with self._lock:
            if self._thread is None and not self._halt.is_set():
                self._thread = threading.Thread(
                    target=self._loop, name="mivnav-routing-ready", daemon=True
                )
                self._thread.start()

    def close(self) -> None:
        self._halt.set()
        with self._lock:
            child = self._child
        if child is not None and child.poll() is None:
            _kill(child)

    def _loop(self) -> None:
        wait = TICK_S
        while not self._halt.wait(wait):
            try:
                # Straight on while there is something to do.
                wait = 0.1 if self.step() else TICK_S
            except Exception:  # noqa: BLE001 — the thread must not die
                log.exception("routing: getting the map ready failed")
                wait = 60.0

    def _say(self, text: str) -> bool:
        if text != self.state:
            log.info("routing map: %s", text)
        self.state = text
        return False

    def step(self) -> bool:
        """Do some squares, if any are to be done. ``False``: nothing to do now."""
        config = self._config()
        cfg = config.routing
        if cfg.engine != "mesh" or cfg.artifact_catzoc_allowance_mode != "off":
            return self._say("not used")
        if self._wait():
            return self._say("waiting for a chart install or a build")
        ocharts = self._service()
        if ocharts is None:
            return self._say("waiting for the charts")
        signalk = self._signalk() if self._signalk is not None else None
        draft_m = cfg.default_draft_m
        if signalk is not None:
            known = draft_from_signalk(signalk)
            early = self._clock() - self._started < DRAFT_WAIT_S
            if known is None and not cfg.safety_depth_m and early:
                return self._say("waiting for the boat's draft")
            draft_m = boat_draft(None, signalk, cfg)
        cfg = for_draft(cfg, draft_m)
        boat = boat_and_taste(cfg, draft_m + cfg.under_keel_margin_m)
        try:
            key = map_key(ocharts, config.data_root)
        except MeshUnavailable as e:
            return self._say(f"locked ({e})")
        here = current(ocharts, config.data_root, key)
        if not here.squares:
            return self._say("no map yet")
        told = (here, json.dumps(boat, sort_keys=True))
        if self._for is None or told[0] is not self._for[0] or told[1] != self._for[1]:
            self._failed = set()
            self._look(here, boat, key)
            self._for = told
        todo = self._missing - self._failed
        at = self._where(signalk, here)
        if self._keep_open(here, boat, key, at, told, todo):
            open_charts(ocharts, config.data_root)
            return True
        if not todo:
            left = f", but for {len(self._failed)} squares" if self._failed else ""
            return self._say(f"all {len(here.squares)} squares ready{left}")
        wanted, opened = next_block(here, todo, at)
        size = sum(here.squares[s][1] for s in opened)
        room = memguard.snapshot().available
        need = MEMORY_LEAST + size * MEMORY_PER_BYTE
        if room is not None and room - SERVER_RESERVE.bytes() < need:
            return self._say(f"waiting for {need >> 20} MB of free memory")
        self._say(f"getting {len(todo)} of {len(here.squares)} squares ready")
        failed = self._run([here.squares[s][0] for s in opened], wanted, boat, key)
        if self._halt.is_set():
            return False
        if failed:
            log.warning("routing map: %d squares not made ready: %s", len(wanted), failed)
        self._look(here, boat, key, wanted)
        self._failed |= wanted & self._missing
        return True

    def _keep_open(
        self,
        here: ChartMap,
        boat: dict,
        key: bytes | None,
        at: Square,
        told: tuple,
        todo: set[Square],
    ) -> bool:
        """See to the map kept open round the boat. ``True`` when it was opened."""
        free = memguard.snapshot().available
        is_open = chartcore.mesh_has_home()
        if is_open and free is not None and free < HOME_LEAST_FREE:
            if not let_go():
                return False
            log.info("routing map: closed, only %d MB of memory left", free >> 20)
            trim_heap("routing map")
            self._no_home_until = self._clock() + HOME_RETRY_S
            return False
        known = self._open_for
        same = known is not None and known[0] is told[0] and known[1] == told[1]
        near = is_open and same and self._open_at and apart(self._open_at, at) < HOME_MOVED
        # Getting squares ready takes memory too: only after that is it known
        # how much of the map fits.
        if near and (todo or self._clock() < self._grow_after):
            return False
        if self._clock() < self._no_home_until:
            return False
        size = {file: bytes_ for file, bytes_ in here.squares.values()}
        taken = sum(size.get(file, 0) for file in self._open_files) if is_open else 0
        most = MAX_HOME_BYTES
        if free is not None:
            # What the one now open takes is free then, if it is in memory.
            free += max(0, int(taken * HOME_MEMORY_PER_BYTE) - memguard.own_swap())
            room = (free - SERVER_RESERVE.bytes()) * HOME_SHARE
            most = min(most, int(room / HOME_MEMORY_PER_BYTE))
        files = here.round_boat(at, most)
        if not files or not {here.squares[s][0] for s in todo}.isdisjoint(files):
            return False
        if is_open and same and files == self._open_files:
            self._open_at = at
            self._grow_after = self._clock() + HOME_RETRY_S
            return False
        if near and sum(size[file] for file in files) < taken * HOME_GROWN:
            self._grow_after = self._clock() + HOME_RETRY_S
            return False
        t0 = self._clock()
        try:
            if not keep_home((files, key), boat, max(1, (os.cpu_count() or 2) // 2)):
                return False
        except ValueError as e:
            log.warning("routing map: not kept open: %s", e)
            self._no_home_until = self._clock() + HOME_RETRY_S
            return False
        trim_heap("routing map")
        self._open_for, self._open_at, self._open_files = told, at, files
        log.info(
            "routing map: %d of %d squares open round the boat (%.1fs)",
            len(files),
            len(here.squares),
            self._clock() - t0,
        )
        return True

    def _look(
        self, here: ChartMap, boat: dict, key: bytes | None, only: set[Square] | None = None
    ) -> None:
        some = sorted(here.squares.keys() if only is None else only)
        files = [(here.squares[s][0], s) for s in some]
        found = chartcore.mesh_not_ready(files, chartcore.MeshBoat(**boat), key=key)
        self._missing = {some[i] for i in found} | (self._missing - set(some) if only else set())

    def _where(self, signalk, here: ChartMap) -> Square:
        own = (signalk.snapshot().get("self") or {}) if signalk is not None else {}
        lat, lon = own.get("lat"), own.get("lng", own.get("lon"))
        if isinstance(lat, (int, float)) and isinstance(lon, (int, float)):
            p = Point(lat, lon)
            return chartcore.mesh_squares(p.lon, p.lat, p.lon, p.lat)[0]
        # The most detailed water: where people sail.
        return max(here.squares, key=lambda s: (here.squares[s][1], s))

    def _run(self, files: list, wanted: set[Square], boat: dict, key: bytes | None) -> str | None:
        """Why not, if it fails."""
        job = {
            "squares": sorted([str(path), id_, seq] for path, id_, seq in files),
            "wanted": sorted(wanted),
            "boat": boat,
            "key_hex": key.hex() if key is not None else None,
        }
        # Half the machine is always left alone.
        threads = str(max(1, (os.cpu_count() or 2) // 2))
        child = subprocess.Popen(
            [sys.executable, "-I", str(_CHILD)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
            start_new_session=True,
            env={**os.environ, "RAYON_NUM_THREADS": threads},
        )
        with self._lock:
            self._child = child
        if self._halt.is_set():
            _kill(child)
        try:
            out, _ = child.communicate(json.dumps(job) + "\n", timeout=BLOCK_TIMEOUT_S)
        except subprocess.TimeoutExpired:
            _kill(child)
            child.communicate()
            return "it took too long"
        finally:
            with self._lock:
                self._child = None
        try:
            return json.loads(out).get("error")
        except ValueError:
            return f"it ended with {child.returncode}"


def _kill(child: subprocess.Popen) -> None:
    try:
        os.killpg(child.pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        pass

