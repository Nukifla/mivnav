// Keeps the live data coming, whatever happens to the worker that fetches it.
// A worker that crashes or goes quiet is replaced; one that can't start, or
// keeps failing, is done without: the same engine then runs right here.
//
// The worker watches the server; `tick` watches the worker. So the "server
// unreachable" alarm never depends on the worker being alive to raise it.

import { createEngine, PING_INTERVAL_MS, type Engine, type LiveMessage } from "./engine";
import type { FromWorker, ToWorker } from "./live.worker";
import type { LiveState } from "./state";

/** A worker quiet this long is replaced. Sooner than the alarm's usual 5 s,
 * so a hiccup we can mend is mended before it alarms. */
export const WORKER_DEAD_MS = 2 * PING_INTERVAL_MS;
/** This many failures within `FAIL_WINDOW_MS`, and we stop using workers. */
const FAIL_LIMIT = 3;
const FAIL_WINDOW_MS = 60_000;
/** After a late tick, answers may be queued behind it: look again this soon. */
const RECHECK_MS = 250;

export interface WorkerLike {
  postMessage(message: ToWorker): void;
  terminate(): void;
  onmessage: ((e: MessageEvent<FromWorker>) => void) | null;
  onerror: ((e: ErrorEvent) => void) | null;
  onmessageerror: ((e: MessageEvent) => void) | null;
}

export interface LiveHostOptions {
  url: string;
  open: (url: string) => WebSocket;
  now: () => number;
  setInterval: (fn: () => void, ms: number) => unknown;
  clearInterval: (handle: unknown) => void;
  /** Makes the worker; null runs everything here. May throw. */
  spawn: (() => WorkerLike) | null;
  /** What this thread holds now: a new engine carries on from it, so nothing
   * is redrawn and no ship's age starts over. */
  current: () => { state: LiveState; down: number | null };
  apply: (message: LiveMessage) => void;
  /** The worker has not answered since `at`; null once it does. */
  silentSince: (at: number | null) => void;
  /** The connection went with the worker, at `at`. */
  lost: (at: number) => void;
}

export interface LiveHost {
  /** See `Engine.wake`. */
  wake(): void;
  dispose(): void;
}

export function createLiveHost(o: LiveHostOptions): LiveHost {
  let local: Engine | null = null;
  let worker: WorkerLike | null = null;
  let heard = false; // has this worker ever spoken
  let run = 0; // which "start" its patches count from; older ones are void
  let awaitingSince: number | null = null;
  let lastTick = o.now();
  let failures: number[] = [];
  let recheck: ReturnType<typeof setTimeout> | undefined;

  const runHere = () => {
    const { state, down } = o.current();
    let engine: Engine | null = null;
    let early = false;
    local = engine = createEngine({
      url: o.url,
      open: o.open,
      now: o.now,
      setInterval: o.setInterval,
      clearInterval: o.clearInterval,
      state,
      down,
      post: (message) => {
        try {
          o.apply(message);
        } finally {
          if (engine) engine.ack();
          else early = true; // spoke while still being made
        }
      },
    });
    if (early) engine.ack();
  };

  const hire = (w: WorkerLike) => {
    const { state, down } = o.current();
    w.postMessage({ t: "start", run: ++run, url: o.url, state, down });
  };

  const letGo = () => {
    const w = worker;
    worker = null;
    awaitingSince = null;
    if (!w) return;
    w.onmessage = w.onerror = w.onmessageerror = null;
    w.terminate();
  };

  const failed = (w: WorkerLike) => {
    if (w !== worker) return;
    const now = o.now();
    const since = awaitingSince ?? now;
    const started = heard;
    letGo();
    if (local) return; // it was only a spare
    o.lost(since);
    failures = [...failures.filter((t) => now - t < FAIL_WINDOW_MS), now];
    if (!started || failures.length >= FAIL_LIMIT) runHere();
    else start();
  };

  const start = () => {
    let w: WorkerLike;
    try {
      w = o.spawn!();
    } catch {
      runHere();
      return;
    }
    worker = w;
    heard = false;
    w.onmessage = (e) => {
      if (w !== worker) return;
      const m = e.data;
      heard = true;
      awaitingSince = null;
      if (m.t === "hello") {
        // Slow to load, and we began without it: hand the job over now.
        if (local) {
          local.dispose();
          local = null;
          hire(w);
        }
        return;
      }
      if (local) return;
      o.silentSince(null);
      if (m.t !== "live" || m.run !== run) return;
      try {
        o.apply(m);
      } finally {
        w.postMessage({ t: "ack" });
      }
    };
    w.onerror = (e) => {
      e.preventDefault?.();
      failed(w);
    };
    w.onmessageerror = () => failed(w);
    // Not waiting for "hello": while the app boots this thread is busy, and
    // the answer to it would hold up the first connection.
    hire(w);
    awaitingSince = o.now();
    w.postMessage({ t: "ping" });
  };

  const judge = () => {
    if (!worker || local || awaitingSince === null) return;
    const quiet = o.now() - awaitingSince;
    if (quiet >= PING_INTERVAL_MS) o.silentSince(awaitingSince);
    if (quiet < WORKER_DEAD_MS) return;
    if (heard) failed(worker);
    else {
      // Still loading, perhaps on a slow link. Start without it, but let it
      // finish: "hello" takes over.
      worker.postMessage({ t: "stop" });
      o.silentSince(null);
      o.lost(awaitingSince);
      awaitingSince = null;
      runHere();
    }
  };

  const tick = () => {
    const now = o.now();
    const gap = now - lastTick;
    lastTick = now;
    if (!worker || local) return;
    // Frozen or in the background: silence then says nothing about the worker.
    if (gap > 3 * PING_INTERVAL_MS) awaitingSince = null;
    if (awaitingSince === null) {
      awaitingSince = now;
      worker.postMessage({ t: "ping" });
    } else if (gap > 1.5 * PING_INTERVAL_MS) {
      clearTimeout(recheck);
      recheck = setTimeout(judge, RECHECK_MS);
    } else judge();
  };

  const timer = o.spawn ? o.setInterval(tick, PING_INTERVAL_MS) : undefined;
  if (o.spawn) start();
  else runHere();

  return {
    wake() {
      if (local) return local.wake();
      if (!worker) return;
      worker.postMessage({ t: "wake" });
      // Some phones kill a worker in the background without a word: start
      // counting its silence from now.
      if (!heard) return;
      awaitingSince = lastTick = o.now();
      worker.postMessage({ t: "ping" });
    },
    dispose() {
      if (o.spawn) o.clearInterval(timer);
      clearTimeout(recheck);
      letGo();
      local?.dispose();
      local = null;
    },
  };
}
