/**
 * "Is anything moving?" Work that can wait (value repaints, layout) asks here,
 * so it never lands in the middle of a movement. Alarms must not use this.
 */

/** A hold older than this is taken for a leak and ignored. */
const STALE_MS = 30_000;
const DEFAULT_WAIT_MS = 500;

export interface BusyEnv {
  now(): number;
  after(ms: number, cb: () => void): () => void;
}

export interface BusyGate {
  beginMotion(): () => void;
  motionBusy(): boolean;
  whenCalm(cb: () => void, maxWaitMs?: number): () => void;
}

/** One gate per app; a factory only so tests can drive the clock. */
export function createBusyGate(env: BusyEnv): BusyGate {
  const holds = new Map<object, number>();
  const waiting = new Set<() => void>();
  let flushing = false;

  const motionBusy = (): boolean => {
    if (holds.size === 0) return false;
    const oldest = env.now() - STALE_MS;
    for (const [key, since] of holds) if (since < oldest) holds.delete(key);
    return holds.size > 0;
  };

  // One task later, not in the release itself: the last frame gets out first,
  // and a drag that turns into an animation never looks calm in between.
  const flushSoon = (): void => {
    if (flushing || waiting.size === 0) return;
    flushing = true;
    env.after(0, () => {
      flushing = false;
      for (const run of [...waiting]) {
        if (motionBusy()) return; // one of them started a movement
        if (waiting.has(run)) run();
      }
    });
  };

  return {
    motionBusy,
    beginMotion() {
      const key = {};
      holds.set(key, env.now());
      return () => {
        if (holds.delete(key) && holds.size === 0) flushSoon();
      };
    },
    whenCalm(cb, maxWaitMs = DEFAULT_WAIT_MS) {
      if (!motionBusy()) {
        cb();
        return () => {};
      }
      let stopTimer = (): void => {};
      const cancel = (): void => {
        waiting.delete(run);
        stopTimer();
      };
      const run = (): void => {
        cancel();
        try {
          cb();
        } catch (err) {
          console.error(err); // must not keep the others waiting
        }
      };
      waiting.add(run);
      stopTimer = env.after(Math.min(maxWaitMs, STALE_MS), run);
      return cancel;
    },
  };
}

const gate = createBusyGate({
  now: () => performance.now(),
  after: (ms, cb) => {
    const id = setTimeout(cb, ms);
    return () => clearTimeout(id);
  },
});

/** Marks a movement as running; call the result when it ends (twice is fine). */
export const beginMotion = gate.beginMotion;
export const motionBusy = gate.motionBusy;
/** Runs `cb` now if nothing moves, else when it stops or after `maxWaitMs`,
 * whichever is first. Returns a cancel. */
export const whenCalm = gate.whenCalm;
