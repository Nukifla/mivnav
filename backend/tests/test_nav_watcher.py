# SPDX-License-Identifier: GPL-2.0-only
"""The nav watcher: adopt SignalK's course, and react to its arrival notifications by
advancing the followed route.

Drives a real :class:`~mivnav.features.route.watcher.NavWatcher` against a fake SignalK
service (a sequence of pushed snapshots) and the real route store:

- it reacts to an arrival with one lightweight advance, never a re-publish, and stops
  following (a full publish-``None``) at the last waypoint;
- it never acts on an arrival whose reported course does not match mivnav's own stored
  leg (another app may have set that course);
- it adopts an externally set SignalK course as the active leg;
- ``course_sync: false`` disables both;
- it re-subscribes when the connection is rebuilt (the ``None`` push), and forgets what
  it last observed;
- the store write and any publish happen on the watcher's worker thread, never on the
  SignalK listener thread.

:func:`~mivnav.features.route.publish.publish_active_leg` and
:func:`~mivnav.features.route.publish.advance_active_route` are spied: what matters here
is when the watcher calls each, and on which thread. The wire is tested in
``tests/test_course.py``. """

from __future__ import annotations

import logging
import threading
import time
from pathlib import Path
from typing import Any, Callable, Iterator

import pytest

from mivnav.features.route import watcher as watcher_module
from mivnav.features.route.publish import PublishResult
from mivnav.features.route.store import ActiveLeg
from mivnav.features.route.watcher import NavWatcher
from tests.conftest import isolated_runtime_at, memory_route_store

# A due-east, three-waypoint route near the equator.
ROUTE = {
    "name": "Passage",
    "waypoints": [
        {"id": "w1", "name": "Start", "lat": 0.0, "lon": 0.000},
        {"id": "w2", "name": "Middle", "lat": 0.0, "lon": 0.010},
        {"id": "w3", "name": "End", "lat": 0.0, "lon": 0.020},
    ],
}

OFF_SNAPSHOT: dict[str, Any] = {"status": "off"}


def snap(
    *,
    next: tuple[float, float] | None = None,
    prev: tuple[float, float] | None = None,
    arrival_circle: bool = False,
    perpendicular: bool = False,
) -> dict[str, Any]:
    """A snapshot carrying a SignalK course report
    (:class:`mivnav.signalk.model.Course`'s wire shape) and/or an arrival notification
    state (:class:`mivnav.signalk.model.Arrival`'s), which is all the watcher reads. """
    msg: dict[str, Any] = {"status": "connected"}
    course: dict[str, Any] = {}
    if next is not None:
        course["nextLat"], course["nextLng"] = next
    if prev is not None:
        course["prevLat"], course["prevLng"] = prev
    if course:
        msg["course"] = course
    msg["arrival"] = {"arrivalCircleEntered": arrival_circle, "perpendicularPassed": perpendicular}
    return msg


class FakeService:
    """The slice of :class:`SignalKService` the watcher uses: subscribe (with
    synchronous current-snapshot delivery), unsubscribe, and a way for the
    test to push later snapshots and the ``None`` close signal."""

    def __init__(self) -> None:
        self._listener: Callable[[dict[str, Any] | None], None] | None = None
        self.subscribes = 0
        self.unsubscribes = 0

    def subscribe(
        self, listener: Callable[[dict[str, Any] | None], None]
    ) -> Callable[[], None]:
        self.subscribes += 1
        self._listener = listener
        listener(OFF_SNAPSHOT)  # the real service delivers the snapshot at once

        def unsubscribe() -> None:
            self.unsubscribes += 1
            self._listener = None

        return unsubscribe

    def push(self, snapshot: dict[str, Any] | None) -> None:
        """Deliver a snapshot (or the ``None`` close signal) as the service thread
        would: on the caller's thread, where the watcher must not do its blocking
        work."""
        listener = self._listener
        if listener is not None:
            listener(snapshot)


def wait_until(predicate: Callable[[], bool], timeout: float = 5.0) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return
        time.sleep(0.005)
    raise AssertionError("condition never held")


class PublishSpy:
    """Records every `publish_active_leg` call and the thread it ran on.

    Returns a real :class:`PublishResult`, which the watcher reads. Set :attr:`result`
    to a failed one to drive its could-not-publish branch. """

    def __init__(self) -> None:
        self.calls: list[ActiveLeg | None] = []
        self.threads: list[str] = []
        self.result = PublishResult("cleared", "spy")

    def __call__(self, runtime: Any, active_leg: ActiveLeg | None) -> PublishResult:
        self.calls.append(active_leg)
        self.threads.append(threading.current_thread().name)
        return self.result


class AdvanceSpy:
    """Records every `advance_active_route` call and the thread it ran on. Returns a
    real :class:`PublishResult`, like :class:`PublishSpy`."""

    def __init__(self) -> None:
        self.count = 0
        self.threads: list[str] = []
        self.result = PublishResult("advanced", "spy")

    def __call__(self, runtime: Any) -> PublishResult:
        self.count += 1
        self.threads.append(threading.current_thread().name)
        return self.result


@pytest.fixture
def harness(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Iterator[Callable]:
    """Build ``(runtime, service, watcher, publish_spy, advance_spy)`` with
    the route saved, the fake service wired in, and both publish paths
    spied. ``course_sync`` on, tolerance 10 m, unless overridden."""
    created: list[NavWatcher] = []

    def build(course_sync: bool = True, match_tolerance_m: float = 10.0):
        runtime = isolated_runtime_at(tmp_path)  # SignalK disabled
        # This file is about threading, not the wire, so the store gets a dict instead
        # of an HTTP server. `_nearest_waypoint` reads the store's in-memory mirror
        # either way.
        runtime.routes = memory_route_store()[0]
        runtime.config.patch(
            {
                "nav": {
                    "course_sync": course_sync,
                    "course_match_tolerance_m": match_tolerance_m,
                }
            }
        )
        runtime.routes.save("r1", ROUTE)
        service = FakeService()
        # The watcher resolves the service through runtime.signalk(); shadow
        # the method so it never touches the (disabled) real Derived.
        runtime.signalk = lambda: service  # type: ignore[method-assign]
        publish_spy = PublishSpy()
        advance_spy = AdvanceSpy()
        monkeypatch.setattr(watcher_module, "publish_active_leg", publish_spy)
        monkeypatch.setattr(watcher_module, "advance_active_route", advance_spy)
        watcher = NavWatcher(runtime)
        created.append(watcher)
        return runtime, service, watcher, publish_spy, advance_spy

    yield build
    for w in created:
        w.stop()


def active_of(runtime: Any) -> tuple[str, str] | None:
    leg = runtime.routes.active()
    return (leg.route_id, leg.waypoint_id) if leg else None


# -- reacting to arrival -----------------------------------------------------


def test_an_arrival_notification_triggers_the_lightweight_advance(harness: Callable) -> None:
    runtime, service, watcher, publish_spy, advance_spy = harness()
    runtime.routes.set_active(ActiveLeg(route_id="r1", waypoint_id="w1"))
    watcher.start()
    wait_until(lambda: service.subscribes >= 1)

    # SignalK's course still agrees with the active leg (nextPoint == w1,
    # the just-arrived-at target), and it reports an arrival.
    service.push(snap(next=(0.0, 0.000), arrival_circle=True))
    wait_until(lambda: advance_spy.count >= 1)

    # The lightweight step, no full publish. The store moves to the next waypoint right
    # away (not only on the echo), so Next/Previous never step from a stale index.
    wait_until(lambda: active_of(runtime) == ("r1", "w2"))
    assert publish_spy.calls == []


def test_an_arrival_never_steers_on_to_a_point_on_land(harness: Callable) -> None:
    runtime, service, watcher, publish_spy, advance_spy = harness()
    points = [dict(w) for w in ROUTE["waypoints"]]
    points[2]["approximate"] = True
    runtime.routes.save("r1", {**ROUTE, "waypoints": points})
    runtime.routes.set_active(ActiveLeg(route_id="r1", waypoint_id="w2"))
    watcher.start()
    wait_until(lambda: service.subscribes >= 1)

    service.push(snap(next=(0.0, 0.010), arrival_circle=True))
    wait_until(lambda: publish_spy.calls == [None])  # the course is cleared
    assert active_of(runtime) is None
    assert advance_spy.count == 0


def test_an_advance_that_never_reached_signalk_is_logged_as_a_failure(
    harness: Callable, caplog
) -> None:
    # An arrival has no HTTP caller, so the log is the only place a failed advance
    # shows. It must not claim success when the PUT failed.
    runtime, service, watcher, publish_spy, advance_spy = harness()
    advance_spy.result = PublishResult("failed", "the SignalK server did not answer PUT")
    runtime.routes.set_active(ActiveLeg(route_id="r1", waypoint_id="w1"))
    watcher.start()
    wait_until(lambda: service.subscribes >= 1)

    with caplog.at_level(logging.DEBUG):
        service.push(snap(next=(0.0, 0.000), arrival_circle=True))
        wait_until(lambda: advance_spy.count >= 1)
        wait_until(lambda: any(r.levelno >= logging.WARNING for r in caplog.records))

    warnings = [r for r in caplog.records if r.levelno >= logging.WARNING]
    assert any("could NOT be advanced" in r.getMessage() for r in warnings)
    assert not any("reacted to a SignalK arrival" in r.getMessage() for r in caplog.records)


def test_perpendicular_passed_triggers_the_advance_too(harness: Callable) -> None:
    # Either notification counts as an arrival (circle or passing line); SignalK
    # computes both.
    runtime, service, watcher, publish_spy, advance_spy = harness()
    runtime.routes.set_active(ActiveLeg(route_id="r1", waypoint_id="w1"))
    watcher.start()
    wait_until(lambda: service.subscribes >= 1)

    service.push(snap(next=(0.0, 0.000), perpendicular=True))
    wait_until(lambda: advance_spy.count >= 1)


def test_the_echo_of_an_advance_is_a_no_op_on_the_store(harness: Callable) -> None:
    # The arrival writes the advanced leg itself; SignalK's echo of the new
    # nextPoint then matches what is already stored, so adoption does nothing.
    runtime, service, watcher, publish_spy, advance_spy = harness()
    runtime.routes.set_active(ActiveLeg(route_id="r1", waypoint_id="w1"))
    watcher.start()
    wait_until(lambda: service.subscribes >= 1)

    service.push(snap(next=(0.0, 0.000), arrival_circle=True))
    wait_until(lambda: active_of(runtime) == ("r1", "w2"))  # before any echo

    service.push(snap(next=(0.0, 0.010), prev=(0.0, 0.000), arrival_circle=False))
    time.sleep(0.05)
    assert active_of(runtime) == ("r1", "w2")
    assert publish_spy.calls == []  # still never a republish


def test_a_failed_advance_leaves_the_store_on_the_old_leg(harness: Callable) -> None:
    # SignalK still steers to w1 if the PUT never landed — so must mivnav.
    runtime, service, watcher, publish_spy, advance_spy = harness()
    advance_spy.result = PublishResult("failed", "no answer")
    runtime.routes.set_active(ActiveLeg(route_id="r1", waypoint_id="w1"))
    watcher.start()
    wait_until(lambda: service.subscribes >= 1)

    service.push(snap(next=(0.0, 0.000), arrival_circle=True))
    wait_until(lambda: advance_spy.count >= 1)
    time.sleep(0.05)
    assert active_of(runtime) == ("r1", "w1")


def test_an_arrival_never_clobbers_a_go_that_landed_meanwhile(harness: Callable) -> None:
    from mivnav.features.route.store import RouteStore

    runtime, *_ = harness()
    runtime.routes.set_active(ActiveLeg(route_id="r1", waypoint_id="w3"))
    store: RouteStore = runtime.routes
    moved = store.replace_active(
        ActiveLeg(route_id="r1", waypoint_id="w1"), ActiveLeg(route_id="r1", waypoint_id="w2")
    )
    assert moved is False
    assert active_of(runtime) == ("r1", "w3")


def test_stops_following_and_clears_at_the_last_waypoint(harness: Callable) -> None:
    runtime, service, watcher, publish_spy, advance_spy = harness()
    runtime.routes.set_active(ActiveLeg(route_id="r1", waypoint_id="w3"))
    watcher.start()
    wait_until(lambda: service.subscribes >= 1)

    service.push(snap(next=(0.0, 0.020), arrival_circle=True))  # arrived at the last mark
    wait_until(lambda: runtime.routes.active() is None)  # route complete
    wait_until(lambda: publish_spy.calls == [None])  # a full clear, not a lightweight step
    assert advance_spy.count == 0


def test_advances_all_the_way_through_and_completes(harness: Callable) -> None:
    runtime, service, watcher, publish_spy, advance_spy = harness()
    runtime.routes.set_active(ActiveLeg(route_id="r1", waypoint_id="w1"))
    watcher.start()
    wait_until(lambda: service.subscribes >= 1)

    service.push(snap(next=(0.0, 0.000), arrival_circle=True))
    wait_until(lambda: advance_spy.count == 1)
    service.push(snap(next=(0.0, 0.010), prev=(0.0, 0.000)))  # echo: w1 -> w2
    wait_until(lambda: active_of(runtime) == ("r1", "w2"))

    service.push(snap(next=(0.0, 0.010), prev=(0.0, 0.000), arrival_circle=True))
    wait_until(lambda: advance_spy.count == 2)
    service.push(snap(next=(0.0, 0.020), prev=(0.0, 0.010)))  # echo: w2 -> w3
    wait_until(lambda: active_of(runtime) == ("r1", "w3"))

    service.push(snap(next=(0.0, 0.020), prev=(0.0, 0.010), arrival_circle=True))
    wait_until(lambda: runtime.routes.active() is None)
    assert publish_spy.calls == [None]
    assert advance_spy.count == 2  # w1->w2, w2->w3; the last waypoint clears instead


def test_ignores_an_arrival_notification_whose_course_disagrees(harness: Callable) -> None:
    # mivnav follows w1, but SignalK's course points somewhere else (a second app took
    # over). An arrival about that course must not advance or clear mivnav's leg.
    runtime, service, watcher, publish_spy, advance_spy = harness()
    runtime.routes.set_active(ActiveLeg(route_id="r1", waypoint_id="w1"))
    watcher.start()
    wait_until(lambda: service.subscribes >= 1)

    service.push(snap(next=(5.0, 5.0), arrival_circle=True))
    time.sleep(0.1)
    assert active_of(runtime) == ("r1", "w1")
    assert advance_spy.count == 0
    assert publish_spy.calls == []


def test_arrival_with_nothing_followed_is_inert(harness: Callable) -> None:
    runtime, service, watcher, publish_spy, advance_spy = harness()
    watcher.start()
    wait_until(lambda: service.subscribes >= 1)

    # A course matching no known waypoint, so there is nothing to adopt either; this
    # isolates the arrival path's "nothing followed" guard.
    service.push(snap(next=(5.0, 5.0), arrival_circle=True))
    time.sleep(0.1)
    assert runtime.routes.active() is None
    assert advance_spy.count == 0
    assert publish_spy.calls == []


def test_arrival_fires_exactly_once_despite_a_burst(harness: Callable) -> None:
    # At 5 Hz many frames report the notification still active; exactly one advance must
    # result.
    runtime, service, watcher, publish_spy, advance_spy = harness()
    runtime.routes.set_active(ActiveLeg(route_id="r1", waypoint_id="w1"))
    watcher.start()
    wait_until(lambda: service.subscribes >= 1)

    for _ in range(20):
        service.push(snap(next=(0.0, 0.000), arrival_circle=True))
    wait_until(lambda: advance_spy.count >= 1)
    time.sleep(0.1)
    assert advance_spy.count == 1


def test_an_irrelevant_message_stream_never_publishes(harness: Callable) -> None:
    runtime, service, watcher, publish_spy, advance_spy = harness()
    runtime.routes.set_active(ActiveLeg(route_id="r1", waypoint_id="w1"))
    watcher.start()
    wait_until(lambda: service.subscribes >= 1)

    for _ in range(10):
        service.push(snap())  # no course, no arrival
    time.sleep(0.1)
    assert advance_spy.count == 0
    assert publish_spy.calls == []
    assert active_of(runtime) == ("r1", "w1")


def test_course_sync_off_disables_both_adoption_and_arrival_reaction(harness: Callable) -> None:
    runtime, service, watcher, publish_spy, advance_spy = harness(course_sync=False)
    runtime.routes.set_active(ActiveLeg(route_id="r1", waypoint_id="w1"))
    watcher.start()
    wait_until(lambda: service.subscribes >= 1)

    service.push(snap(next=(0.0, 0.000), arrival_circle=True))
    time.sleep(0.1)
    assert active_of(runtime) == ("r1", "w1")  # nothing reacted
    assert advance_spy.count == 0
    assert publish_spy.calls == []


def test_resubscribe_forgets_the_last_observed_arrival(harness: Callable) -> None:
    # After a rebuilt connection, the same still-active notification must be treated as
    # new.
    runtime, service, watcher, publish_spy, advance_spy = harness()
    runtime.routes.set_active(ActiveLeg(route_id="r1", waypoint_id="w1"))
    watcher.start()
    wait_until(lambda: service.subscribes >= 1)

    service.push(snap(next=(0.0, 0.000), arrival_circle=True))
    wait_until(lambda: advance_spy.count == 1)
    wait_until(lambda: active_of(runtime) == ("r1", "w2"))  # the arrival moved the store

    service.push(None)  # the connection is rebuilt
    wait_until(lambda: service.subscribes >= 2)

    # The still-active arrival, first seen on the fresh subscription (now
    # reported against the leg mivnav advanced to, as SignalK would).
    service.push(snap(next=(0.0, 0.010), prev=(0.0, 0.000), arrival_circle=True))
    wait_until(lambda: advance_spy.count == 2)


# -- read side: the active leg follows SignalK too --------------------------


def test_adopts_an_externally_set_course_that_matches_a_known_waypoint(harness: Callable) -> None:
    # Nothing followed locally, but SignalK reports a course to w2, set by another app.
    # mivnav adopts it as the active leg (a store write) and never publishes it.
    runtime, service, watcher, publish_spy, advance_spy = harness()
    watcher.start()
    wait_until(lambda: service.subscribes >= 1)

    service.push(snap(next=(0.0, 0.010)))  # w2
    wait_until(lambda: active_of(runtime) == ("r1", "w2"))
    time.sleep(0.05)
    assert publish_spy.calls == []  # adoption never republishes


def test_a_course_matching_no_known_waypoint_adopts_nothing(harness: Callable) -> None:
    runtime, service, watcher, publish_spy, advance_spy = harness()
    watcher.start()
    wait_until(lambda: service.subscribes >= 1)

    # Half a degree away from every waypoint on the only saved route.
    service.push(snap(next=(5.0, 5.0)))
    time.sleep(0.1)
    assert runtime.routes.active() is None  # nothing to adopt, nothing cleared either
    assert publish_spy.calls == []


def test_repeating_the_same_course_report_does_not_re_adopt(harness: Callable) -> None:
    # Edge-triggered: after a GO elsewhere, the same unchanged external report must not
    # be applied over it on the next frame.
    runtime, service, watcher, publish_spy, advance_spy = harness()
    watcher.start()
    wait_until(lambda: service.subscribes >= 1)

    course = snap(next=(0.0, 0.010))  # w2
    service.push(course)
    wait_until(lambda: active_of(runtime) == ("r1", "w2"))

    runtime.routes.set_active(ActiveLeg(route_id="r1", waypoint_id="w3"))
    for _ in range(10):
        service.push(course)  # the identical report, repeated
    time.sleep(0.1)
    assert active_of(runtime) == ("r1", "w3")  # the human's GO stands


def test_course_sync_off_restores_fully_manual_operation(harness: Callable) -> None:
    runtime, service, watcher, publish_spy, advance_spy = harness(course_sync=False)
    watcher.start()
    wait_until(lambda: service.subscribes >= 1)

    # An external course matching w2 must not be adopted with the override off.
    service.push(snap(next=(0.0, 0.010)))
    time.sleep(0.1)
    assert runtime.routes.active() is None


def test_resubscribe_forgets_the_last_observed_course(harness: Callable) -> None:
    # After a rebuilt connection, the same report must be treated as a change.
    runtime, service, watcher, publish_spy, advance_spy = harness()
    watcher.start()
    wait_until(lambda: service.subscribes >= 1)

    course = snap(next=(0.0, 0.010))  # w2
    service.push(course)
    wait_until(lambda: active_of(runtime) == ("r1", "w2"))

    # A human then GOes elsewhere, and the connection is rebuilt.
    runtime.routes.set_active(ActiveLeg(route_id="r1", waypoint_id="w3"))
    service.push(None)
    wait_until(lambda: service.subscribes >= 2)

    # The identical course, re-delivered on the fresh subscription's first
    # message, is treated as new information and re-adopted.
    service.push(course)
    wait_until(lambda: active_of(runtime) == ("r1", "w2"))


# -- rebuilt connection -------------------------------------------------------


def test_resubscribes_after_a_none_push(harness: Callable) -> None:
    runtime, service, watcher, publish_spy, advance_spy = harness()
    runtime.routes.set_active(ActiveLeg(route_id="r1", waypoint_id="w1"))
    watcher.start()
    wait_until(lambda: service.subscribes >= 1)

    # The service was rebuilt (config change): it pushes None.
    service.push(None)
    wait_until(lambda: service.subscribes >= 2)  # re-resolved and re-subscribed
    assert service.unsubscribes >= 1

    # And it is live again: an arrival on the fresh subscription still acts.
    service.push(snap(next=(0.0, 0.000), arrival_circle=True))
    wait_until(lambda: advance_spy.count >= 1)


# -- the non-blocking-listener contract -------------------------------------


def test_the_advance_happens_off_the_listener_thread(harness: Callable) -> None:
    runtime, service, watcher, publish_spy, advance_spy = harness()
    runtime.routes.set_active(ActiveLeg(route_id="r1", waypoint_id="w1"))
    watcher.start()
    wait_until(lambda: service.subscribes >= 1)

    caller = threading.current_thread().name
    service.push(snap(next=(0.0, 0.000), arrival_circle=True))  # the "listener" runs on this thread
    wait_until(lambda: advance_spy.count >= 1)

    assert advance_spy.threads == ["nav-watcher"]
    assert caller != "nav-watcher"


def test_the_store_write_and_publish_happen_off_the_listener_thread_at_route_end(
    harness: Callable,
) -> None:
    runtime, service, watcher, publish_spy, advance_spy = harness()
    runtime.routes.set_active(ActiveLeg(route_id="r1", waypoint_id="w3"))  # the last waypoint

    write_threads: list[str] = []
    real_set_active = runtime.routes.set_active

    def recording_set_active(active: Any) -> Any:
        write_threads.append(threading.current_thread().name)
        return real_set_active(active)

    runtime.routes.set_active = recording_set_active  # type: ignore[method-assign]

    watcher.start()
    wait_until(lambda: service.subscribes >= 1)

    caller = threading.current_thread().name
    service.push(snap(next=(0.0, 0.020), arrival_circle=True))
    wait_until(lambda: runtime.routes.active() is None)

    assert write_threads == ["nav-watcher"]
    assert publish_spy.threads == ["nav-watcher"]
    assert caller != "nav-watcher"


def test_start_and_stop_are_clean_and_idempotent(harness: Callable) -> None:
    runtime, service, watcher, publish_spy, advance_spy = harness()
    watcher.start()
    watcher.start()  # idempotent
    wait_until(lambda: service.subscribes >= 1)
    watcher.stop()
    watcher.stop()  # idempotent
    assert service.unsubscribes >= 1


# -- runtime isolation -------------------------------------------------------
#
# mivnav.api.app._lifespan starts a NavWatcher on `get_runtime()` directly when
# `app.dependency_overrides` has no entry for it, which happens if a fixture's teardown
# pops the override instead of restoring it. A Runtime built from the real
# $XDG_CONFIG_HOME would then run a real watcher thread that calls into later tests'
# spies.


def test_get_runtime_fallback_is_the_isolated_runtime_not_a_fresh_one(
    isolated_runtime, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """`get_runtime()`, called directly as app.py's lifespan does, must return the
    session's isolated Runtime and never build one from `$XDG_CONFIG_HOME`. That
    variable points at an empty decoy directory here, so a failing run can't touch the
    developer's config. """
    decoy_home = tmp_path / "decoy-config-home"
    decoy_home.mkdir()
    monkeypatch.setenv("XDG_CONFIG_HOME", str(decoy_home))

    from mivnav.api.deps import get_runtime

    assert get_runtime() is isolated_runtime, (
        "get_runtime() must be the session's isolated Runtime even when "
        "called directly — otherwise a test whose dependency_overrides "
        "bookkeeping drops the get_runtime key silently reaches past it"
    )
    assert not any(decoy_home.iterdir()), (
        "get_runtime() must not have built (and written into) a Runtime "
        "rooted at the decoy default path"
    )


# -- which waypoint a course report means ------------------------------------


def _reversed_copy() -> dict[str, Any]:
    return {
        "name": "Passage (reversed)",
        "waypoints": [
            {"id": f"x{i}", "lat": w["lat"], "lon": w["lon"]}
            for i, w in enumerate(reversed(ROUTE["waypoints"]))
        ],
    }


def test_a_reversed_copy_saved_later_does_not_steal_the_followed_leg(harness: Callable) -> None:
    runtime, service, watcher, publish_spy, advance_spy = harness()
    runtime.routes.set_active(ActiveLeg(route_id="r1", waypoint_id="w1"))
    runtime.routes.save("r2", _reversed_copy())  # newer, same coordinates
    watcher.start()
    wait_until(lambda: service.subscribes >= 1)

    service.push(snap(next=(0.0, 0.010), prev=(0.0, 0.000)))  # w1 -> w2
    wait_until(lambda: active_of(runtime) == ("r1", "w2"))
    time.sleep(0.05)
    assert active_of(runtime) == ("r1", "w2")


def test_with_nothing_followed_any_route_may_match(harness: Callable) -> None:
    runtime, *_ = harness()
    runtime.routes.save("r2", _reversed_copy())
    match = watcher_module._nearest_waypoint(runtime, watcher_module.Point(0.0, 0.010), 10.0)
    assert match is not None and match[0].id in {"r1", "r2"}


def test_a_match_on_another_route_is_used_when_the_followed_one_has_none(
    harness: Callable,
) -> None:
    runtime, *_ = harness()
    runtime.routes.save(
        "r2", {"name": "Elsewhere", "waypoints": [{"id": "e1", "lat": 1.0, "lon": 1.0}]}
    )
    match = watcher_module._nearest_waypoint(
        runtime,
        watcher_module.Point(1.0, 1.0),
        10.0,
        ActiveLeg(route_id="r1", waypoint_id="w1"),
    )
    assert match is not None and (match[0].id, match[1]) == ("r2", 0)


LOOP = {
    "name": "Loop",
    "waypoints": [
        {"id": "l0", "lat": 0.0, "lon": 0.000},
        {"id": "l1", "lat": 0.0, "lon": 0.010},
        {"id": "l2", "lat": 0.010, "lon": 0.010},
        {"id": "l3", "lat": 0.0, "lon": 0.000},  # back to the start
    ],
}


def test_a_closed_loop_adopts_its_last_point_not_its_first(harness: Callable) -> None:
    runtime, *_ = harness()
    runtime.routes.save("loop", LOOP)
    nearest = watcher_module._nearest_waypoint
    start = watcher_module.Point(0.0, 0.0)

    on_last_leg = ActiveLeg(route_id="loop", waypoint_id="l2")  # echo of the advance to l3
    match = nearest(runtime, start, 10.0, on_last_leg)
    assert match is not None and (match[0].id, match[1]) == ("loop", 3)

    at_last = ActiveLeg(route_id="loop", waypoint_id="l3")  # the echo of l3 itself
    match = nearest(runtime, start, 10.0, at_last)
    assert match is not None and match[1] == 3

    at_start = ActiveLeg(route_id="loop", waypoint_id="l0")  # GO at the start
    match = nearest(runtime, start, 10.0, at_start)
    assert match is not None and match[1] == 0


def test_a_closed_loop_completes_at_its_last_point(harness: Callable) -> None:
    runtime, service, watcher, publish_spy, advance_spy = harness()
    runtime.routes.save("loop", LOOP)
    runtime.routes.set_active(ActiveLeg(route_id="loop", waypoint_id="l2"))
    watcher.start()
    wait_until(lambda: service.subscribes >= 1)

    service.push(snap(next=(0.010, 0.010), arrival_circle=True))  # at l2
    wait_until(lambda: active_of(runtime) == ("loop", "l3"))
    service.push(snap(next=(0.0, 0.0), prev=(0.010, 0.010)))  # echo: l2 -> l3
    time.sleep(0.05)
    assert active_of(runtime) == ("loop", "l3")  # not l0

    service.push(snap(next=(0.0, 0.0), prev=(0.010, 0.010), arrival_circle=True))
    wait_until(lambda: runtime.routes.active() is None)  # route complete
    assert publish_spy.calls == [None]
