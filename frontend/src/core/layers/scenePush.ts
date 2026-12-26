// Per-frame coalescing, dedup and a target-rate throttle for the SignalK push.
// Without these, ~73 targets put 73% of scripting time under
// `socket.onmessage`.
// Apart from the canvas/DOM-touching `signalkShips.ts` so it is unit-testable
// directly.

import type { Map as MLMap } from "maplibre-gl";
import type { FeatureCollection } from "geojson";
import { whenCalm } from "../shell/motion/busy";

/**
 * Minimum interval between two pushes of the big target source, in ms. ~2.5 Hz:
 * AIS targets move slowly, and it is longer than the 300ms MapLibre symbol
 * fade, so a fade always finishes before the next push.
 */
export const AIS_TARGET_THROTTLE_MS = 400;

/** How a frame is scheduled. Injected in tests for a deterministic frame. */
export type FrameScheduler = (cb: () => void) => void;

/** requestAnimationFrame where there is one (the browser), a macrotask where
 * there is not. */
export const defaultScheduler: FrameScheduler = (cb) => {
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(cb);
  else setTimeout(cb, 0);
};

/**
 * A millisecond clock. Injected in tests to control the throttle without real
 * time.
 */
export type Clock = () => number;

/** performance.now where there is one, Date.now otherwise. */
export const defaultClock: Clock = () =>
  typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();

/** Schedules `cb` to run after `ms`. Injected in tests to fire the trailing
 * target flush deterministically. */
export type TimerScheduler = (cb: () => void, ms: number) => void;

/** setTimeout, the only production timer we need. */
export const defaultTimer: TimerScheduler = (cb, ms) => {
  setTimeout(cb, ms);
};

/** The sliver of `GeoJSONSource` a push needs. */
export interface DataSource {
  setData(data: FeatureCollection): void;
}

/**
 * What one frame draws, built once per frame from the latest state: the two
 * sources (absent while a style reload is mid-flight) and the collections to
 * put in them, plus an optional side effect (the SAR rotor start/stop).
 */
export interface ScenePayload {
  own: DataSource | undefined;
  tgt: DataSource | undefined;
  /**
   * The small CPA-figure source, deduped independently of `tgt`: it changes at
   * own-ship (GPS) rate while `tgt` changes only at AIS rate. Optional so unit
   * doubles can omit it.
   */
  cpa?: DataSource | undefined;
  ownData: FeatureCollection;
  /** This and `cpaData` may be getters: they are read only when pushed. */
  tgtData: FeatureCollection;
  cpaData?: FeatureCollection;
  /** Which targets are a danger now. A change is never held back. */
  danger?: () => string;
  after?: () => void;
}

interface PushState {
  /** A frame is already scheduled; the next call only replaces `produce`. */
  scheduled: boolean;
  /** The latest producer to run; the last write wins. Kept (not nulled) after a
   * flush so the trailing target timer can re-run it for the freshest snapshot. */
  produce: (() => ScenePayload) | null;
  /** The last GeoJSON actually pushed, for the dedup skip. `undefined` after an
   * `invalidateScenePush` (a style reload emptied the source) forces a refill. */
  lastOwn?: string;
  lastTgt?: string;
  lastCpa?: string;
  /** The other boats and CPA figures still to be pushed from the last frame. */
  rest?: ScenePayload;
  /** A push of `rest` is waiting for the shell to stop moving. */
  waiting: boolean;
  lastDanger?: string;
  /** The danger set changed and is not on the chart yet: do not wait. */
  urgent: boolean;
  /** Clock time of the last target `setData`; the throttle measures from here. */
  tgtFlushAt: number;
  /** A trailing target flush is already scheduled: don't stack another. */
  tgtTrailing: boolean;
  clock: Clock;
  timer: TimerScheduler;
}

const states = new WeakMap<MLMap, PushState>();

/**
 * Forget the last-pushed GeoJSON so the next flush refills the sources even
 * when unchanged. Called when a style reload re-creates the sources empty;
 * otherwise the chart stays bare until something next moves. Also resets the
 * target throttle so the refill isn't deferred.
 */
export function invalidateScenePush(map: MLMap): void {
  const s = states.get(map);
  if (s) {
    s.lastOwn = undefined;
    s.lastTgt = undefined;
    s.lastCpa = undefined;
    // Its sources are gone; pushing it would mark the data as drawn.
    s.rest = undefined;
    s.lastDanger = undefined;
    s.tgtFlushAt = Number.NEGATIVE_INFINITY; // refill on the next push, undeferred
  }
}

/** Run the latest producer. Own ship is pushed every call. The other boats and
 * the CPA figures give way to a shell movement (at most `whenCalm`'s 500 ms),
 * unless the set of dangerous boats changed: that shows at once. */
function flush(s: PushState): void {
  const p = s.produce;
  if (!p) return;
  const payload = p();
  if (!payload.own || !payload.tgt) return; // sources gone (mid style reload)

  const ownJson = JSON.stringify(payload.ownData);
  if (ownJson !== s.lastOwn) {
    payload.own.setData(payload.ownData);
    s.lastOwn = ownJson;
  }

  s.rest = payload;
  const danger = payload.danger?.();
  if (danger !== s.lastDanger) s.urgent = true;
  s.lastDanger = danger;
  if (s.urgent) {
    pushRest(s);
    return;
  }
  if (s.waiting) return; // the wait picks up this newer payload
  s.waiting = true;
  whenCalm(() => {
    s.waiting = false;
    pushRest(s);
  });
}

/**
 * Push the CPA figures and, rate limited to one push per
 * `AIS_TARGET_THROTTLE_MS`, the big target source. A push landing inside the
 * window arms a single trailing timer that flushes the latest snapshot at the
 * boundary.
 */
function pushRest(s: PushState): void {
  const payload = s.rest;
  s.rest = undefined;
  if (!payload?.tgt) return;

  // Deduped on its own key: on an own-ship-only move this is the only source
  // that changes, so the big `tgt` source below skips.
  if (payload.cpa && payload.cpaData) {
    const cpaJson = JSON.stringify(payload.cpaData);
    if (cpaJson !== s.lastCpa) {
      payload.cpa.setData(payload.cpaData);
      s.lastCpa = cpaJson;
    }
  }

  const tgtJson = JSON.stringify(payload.tgtData);
  if (tgtJson !== s.lastTgt) {
    const now = s.clock();
    if (now - s.tgtFlushAt >= AIS_TARGET_THROTTLE_MS) {
      // Leading edge: enough time has passed, push now.
      payload.tgt.setData(payload.tgtData);
      s.lastTgt = tgtJson;
      s.tgtFlushAt = now;
      s.urgent = false;
    } else if (!s.tgtTrailing) {
      // Inside the window: arm one trailing flush at the boundary, re-running
      // the latest producer.
      s.tgtTrailing = true;
      const wait = AIS_TARGET_THROTTLE_MS - (now - s.tgtFlushAt);
      s.timer(() => {
        s.tgtTrailing = false;
        flush(s);
      }, wait);
    }
  } else {
    s.urgent = false;
  }

  payload.after?.();
}

/**
 * Queue a scene push, coalesced to at most one build + push per frame, deduped
 * against the last-drawn collections, target source throttled per
 * `AIS_TARGET_THROTTLE_MS`. `produce` runs at most once per frame, on the
 * latest call's closure, so a superseded delta is never built.
 * `scheduler`/`clock`/`timer` are injectable so tests can drive frames and
 * timing.
 */
export function scheduleScenePush(
  map: MLMap,
  produce: () => ScenePayload,
  scheduler: FrameScheduler = defaultScheduler,
  clock: Clock = defaultClock,
  timer: TimerScheduler = defaultTimer,
): void {
  let s = states.get(map);
  if (!s) {
    // -Infinity so the very first target push is always past the window.
    s = {
      scheduled: false,
      produce: null,
      tgtFlushAt: Number.NEGATIVE_INFINITY,
      tgtTrailing: false,
      waiting: false,
      urgent: false,
      clock,
      timer,
    };
    states.set(map, s);
  } else {
    // Production always passes the same defaults; tests re-inject theirs.
    s.clock = clock;
    s.timer = timer;
  }
  s.produce = produce;
  if (s.scheduled) return;
  s.scheduled = true;
  const state = s;
  scheduler(() => {
    state.scheduled = false;
    flush(state);
  });
}
