// Building a card costs a few milliseconds on a slow machine, so a page of them
// is spread out: a few a frame while somebody is looking, otherwise in idle
// time and never during a movement.

import { motionBusy } from "../motion";

const FRAME_BUDGET_MS = 3;
const BUSY_RETRY_MS = 150;

export interface BuildQueue {
  /** Replaces an earlier job with the same key. */
  add(key: object, run: () => void, seen: () => boolean): void;
  drop(key: object): void;
  /** Something came into view: what it still lacks goes first. */
  kick(): void;
  dispose(): void;
}

export interface QueueEnv {
  now(): number;
  frame(cb: () => void): () => void;
  idle(cb: (left: () => number) => void): () => void;
  busy(): boolean;
}

const browserEnv: QueueEnv = {
  now: () => performance.now(),
  frame(cb) {
    const id = requestAnimationFrame(cb);
    return () => cancelAnimationFrame(id);
  },
  idle(cb) {
    if (typeof requestIdleCallback === "function") {
      const id = requestIdleCallback((d) => cb(() => d.timeRemaining()), { timeout: 1000 });
      return () => cancelIdleCallback(id);
    }
    const id = setTimeout(() => cb(() => 0), 50); // Safari
    return () => clearTimeout(id);
  },
  busy: motionBusy,
};

export function createBuildQueue(env: QueueEnv = browserEnv): BuildQueue {
  const jobs = new Map<object, { run: () => void; seen: () => boolean }>();
  let stop: (() => void) | undefined;
  let inFrame = false;

  const take = (key: object): void => {
    const j = jobs.get(key);
    jobs.delete(key);
    try {
      j?.run();
    } catch (err) {
      console.error(err); // one card must not stop the others
    }
  };
  const anySeen = (): boolean => [...jobs.values()].some((j) => j.seen());

  const plan = (): void => {
    if (!jobs.size) return;
    const urgent = anySeen();
    if (stop && (inFrame || !urgent)) return;
    stop?.();
    inFrame = urgent;
    stop = urgent ? env.frame(onFrame) : env.idle(onIdle);
  };
  const onFrame = (): void => {
    stop = undefined;
    const t0 = env.now();
    for (const [key, j] of [...jobs]) {
      if (!j.seen()) continue;
      take(key);
      if (env.now() - t0 >= FRAME_BUDGET_MS) break;
    }
    plan();
  };
  const onIdle = (left: () => number): void => {
    stop = undefined;
    if (env.busy()) {
      const id = setTimeout(() => {
        stop = undefined;
        plan();
      }, BUSY_RETRY_MS);
      stop = () => clearTimeout(id);
      return;
    }
    do {
      const [key] = jobs.keys();
      if (key) take(key);
    } while (jobs.size && left() > 6);
    plan();
  };

  return {
    add(key, run, seen) {
      jobs.set(key, { run, seen });
      plan();
    },
    drop: (key) => void jobs.delete(key),
    kick: plan,
    dispose() {
      stop?.();
      stop = undefined;
      jobs.clear();
    },
  };
}
