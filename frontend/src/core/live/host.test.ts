/** The worker around the live data: replaced when it dies, done without when
 * it can't run, and never the reason an alarm is missed. The fake worker runs
 * the real engine, with the copy `postMessage` makes on both sides. */

import { describe, expect, test } from "bun:test";
import { createEffect, createRoot } from "solid-js";
import { anchorWatch, createSignalK, hasSelf, pathField, PING_INTERVAL_MS, selfField, type SignalKState } from "../signalk";
import { createEngine, type Engine } from "./engine";
import { WORKER_DEAD_MS, type WorkerLike } from "./host";
import type { FromWorker, ToWorker } from "./live.worker";

class FakeSocket {
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  readyState = 0;
  closed = false;
  send(data: string) {
    if (data === "ping") this.onmessage?.({ data: "pong" });
  }
  close() {
    this.closed = true;
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  deliver(snapshot: unknown) {
    this.onmessage?.({ data: JSON.stringify(snapshot) });
  }
}

const BOAT = { lng: 12.6, lat: 55.9, headingDeg: 90, sogMs: 3 };
const A = { id: "a", lng: 12.7, lat: 56, name: "Kraka" };
const B = { id: "b", lng: 12.8, lat: 56 };
const snap = (over: object = {}) => ({ status: "connected", self: BOAT, targets: [A, B], ...over });

function harness(opts: { spawn?: "ok" | "throws" | "slow"; hold?: boolean } = {}) {
  let t = 1_000_000;
  const sockets: FakeSocket[] = [];
  const timers = new Set<() => void>();
  const open = () => {
    const s = new FakeSocket();
    sockets.push(s);
    return s as unknown as WebSocket;
  };
  const addTimer = (fn: () => void) => {
    timers.add(fn);
    return fn;
  };
  const dropTimer = (h: unknown) => void timers.delete(h as () => void);

  class FakeWorker implements WorkerLike {
    onmessage: WorkerLike["onmessage"] = null;
    onerror: WorkerLike["onerror"] = null;
    onmessageerror: WorkerLike["onmessageerror"] = null;
    engine: Engine | null = null;
    dead = false; // goes silent, as when killed for memory
    loaded = opts.spawn !== "slow";
    queue: ToWorker[] = [];
    live = 0;
    heldAcks = 0;
    send(m: FromWorker) {
      if (!this.dead) this.onmessage?.({ data: structuredClone(m) } as MessageEvent<FromWorker>);
    }
    load() {
      this.loaded = true;
      // Answers to "hello" land behind what is already queued.
      for (const m of this.queue.splice(0)) this.postMessage(m);
      this.send({ t: "hello" });
    }
    postMessage(raw: ToWorker) {
      const m = structuredClone(raw);
      if (this.dead) return;
      if (!this.loaded) return void this.queue.push(m);
      if (m.t === "ping") return this.send({ t: "pong" });
      if (m.t === "wake") return this.engine?.wake();
      if (m.t === "ack") return opts.hold ? void this.heldAcks++ : this.engine?.ack();
      this.engine?.dispose();
      this.engine = null;
      if (m.t === "stop") return;
      this.engine = createEngine({
        ...m,
        open,
        now: () => t,
        setInterval: addTimer,
        clearInterval: dropTimer,
        post: (message) => {
          this.live++;
          this.send({ t: "live", run: m.run, ...message });
        },
      });
    }
    /** Killed without a word: no more messages, no more timers. */
    die() {
      this.dead = true;
      this.engine?.dispose();
    }
    terminate() {
      this.die();
    }
  }

  const workers: FakeWorker[] = [];
  let state!: SignalKState;
  const dispose = createRoot((dispose) => {
    state = createSignalK({
      url: "ws://boat/x",
      open,
      worker: () => {
        if (opts.spawn === "throws") throw new Error("no workers here");
        const w = new FakeWorker();
        workers.push(w);
        // As a real one: nothing happens until the current code is done.
        if (w.loaded) {
          w.loaded = false;
          queueMicrotask(() => w.dead || w.load());
        }
        return w;
      },
      now: () => t,
      setInterval: addTimer,
      clearInterval: dropTimer,
    });
    return dispose;
  });
  const settle = () => new Promise<void>((r) => setTimeout(r, 0));
  const advance = async (ms: number, step = PING_INTERVAL_MS) => {
    for (let left = ms; left > 0; left -= step) {
      t += Math.min(step, left);
      for (const fn of [...timers]) fn();
      await settle();
    }
  };
  return { state, workers, sockets, advance, settle, now: () => t, dispose, timers };
}

describe("through a worker", () => {
  test("a snapshot arrives whole, and what did not change keeps its object", async () => {
    const { state, sockets, settle, dispose } = harness();
    await settle();
    sockets[0].open();
    sockets[0].deliver(snap());
    expect(state.linkDownSince()).toBeNull();
    expect(state.status()).toBe("connected");
    const [own, a, b] = state.vessels();
    const self = state.self();
    const targets = state.targets();

    sockets[0].deliver(snap({ targets: [A, { ...B, lat: 56.1 }] }));
    expect(state.self()).toBe(self);
    expect(state.vessels()[0]).toBe(own);
    expect(state.vessels()[1]).toBe(a);
    expect(state.vessels()[2]).not.toBe(b);
    expect(state.vessels()[2].lat).toBe(56.1);
    expect(state.targets()[0]).toBe(targets[0]);
    dispose();
  });

  test("status and ships change in one step", async () => {
    const { state, sockets, settle, dispose } = harness();
    await settle();
    const seen: string[] = [];
    const stop = createRoot((d) => {
      createEffect(() => seen.push(`${state.status()} ${state.vessels().length} ${state.self() !== null}`));
      return d;
    });
    sockets[0].open();
    sockets[0].deliver(snap());
    expect(seen).toEqual(["connecting 0 false", "connected 3 true"]);
    stop();
    dispose();
  });

  test("a busy screen gets one step to the latest picture, not a queue", async () => {
    const { state, workers, sockets, settle, dispose } = harness({ hold: true });
    await settle();
    sockets[0].open(); // the first message; its ack is held back
    expect(workers[0].live).toBe(1);
    for (let i = 1; i <= 5; i++) sockets[0].deliver(snap({ self: { ...BOAT, sogMs: i } }));
    expect(workers[0].live).toBe(1);
    workers[0].engine!.ack();
    expect(workers[0].live).toBe(2);
    expect(state.self()?.sogMs).toBe(5);
    dispose();
  });
});

describe("when the worker fails", () => {
  test("a silent death still counts as a lost server, from the first unanswered question", async () => {
    const { state, workers, sockets, settle, advance, now, dispose } = harness();
    await settle();
    sockets[0].open();
    sockets[0].deliver(snap());
    await advance(PING_INTERVAL_MS);
    workers[0].die();
    await advance(PING_INTERVAL_MS); // asks
    const asked = now();
    expect(state.linkDownSince()).toBeNull();
    await advance(PING_INTERVAL_MS);
    expect(state.linkDownSince()).toBe(asked);
    // The boat's last picture stays up, but no longer as a live one.
    await advance(WORKER_DEAD_MS - PING_INTERVAL_MS);
    expect(workers).toHaveLength(2);
    expect(state.status()).toBe("connecting");
    expect(state.self()).toEqual(BOAT);
    expect(state.linkDownSince()).toBe(asked); // until the new one has the server
    dispose();
  });

  test("its replacement carries on: same objects, same ages", async () => {
    const { state, workers, sockets, settle, advance, dispose } = harness();
    await settle();
    sockets[0].open();
    sockets[0].deliver(snap());
    const before = state.vessels();
    await advance(PING_INTERVAL_MS);
    workers[0].onerror!({} as ErrorEvent);
    expect(state.status()).toBe("connecting");
    await settle();
    expect(sockets).toHaveLength(2);
    sockets[1].open();
    sockets[1].deliver(snap());
    expect(state.status()).toBe("connected");
    expect(state.linkDownSince()).toBeNull();
    expect(state.vessels()).toBe(before);
    dispose();
  });

  test("no workers at all: the same thing runs here", async () => {
    const { state, sockets, dispose } = harness({ spawn: "throws" });
    sockets[0].open();
    sockets[0].deliver(snap());
    expect(state.vessels()).toHaveLength(3);
    dispose();
    expect(sockets[0].closed).toBe(true);
  });

  test("one that fails while loading is not tried again", async () => {
    const { state, workers, sockets, dispose } = harness({ spawn: "slow" });
    workers[0].onerror!({} as ErrorEvent);
    expect(workers).toHaveLength(1);
    sockets[0].open();
    sockets[0].deliver(snap());
    expect(state.vessels()).toHaveLength(3);
    dispose();
  });

  test("three crashes in a minute: no more workers", async () => {
    const { state, workers, sockets, settle, dispose } = harness();
    for (let i = 0; i < 3; i++) {
      await settle();
      workers[i].onerror!({} as ErrorEvent);
    }
    await settle();
    expect(workers).toHaveLength(3);
    sockets.at(-1)!.open();
    sockets.at(-1)!.deliver(snap());
    expect(state.status()).toBe("connected");
    dispose();
  });

  test("one that loads slowly is not waited for, and takes over when ready", async () => {
    const { state, workers, sockets, settle, advance, dispose } = harness({ spawn: "slow" });
    await advance(WORKER_DEAD_MS);
    expect(sockets).toHaveLength(1); // dialled from here meanwhile
    sockets[0].open();
    sockets[0].deliver(snap());
    const before = state.vessels();
    expect(before).toHaveLength(3);

    workers[0].load();
    await settle();
    expect(sockets[0].closed).toBe(true);
    // Handing over is not losing the server.
    expect(state.linkDownSince()).toBeNull();
    expect(state.status()).toBe("connected");
    const s = sockets.at(-1)!;
    s.open();
    s.deliver(snap({ targets: [A] }));
    expect(state.vessels()).toHaveLength(2);
    expect(state.vessels()[1]).toBe(before[1]);
    dispose();
  });

  test("a takeover whose dial hangs is a lost server", async () => {
    const { state, workers, sockets, settle, advance, dispose } = harness({ spawn: "slow" });
    await advance(WORKER_DEAD_MS);
    sockets[0].open();
    workers[0].load();
    await settle();
    expect(state.linkDownSince()).toBeNull();
    await advance(PING_INTERVAL_MS);
    expect(state.linkDownSince()).not.toBeNull();
    dispose();
  });

  test("waking from a long sleep blames nobody", async () => {
    const { state, workers, sockets, settle, advance, dispose } = harness();
    await settle();
    sockets[0].open();
    await advance(PING_INTERVAL_MS);
    await advance(10 * 60_000, 10 * 60_000);
    expect(state.linkDownSince()).toBeNull();
    expect(workers).toHaveLength(1);
    dispose();
  });

  test("disposal stops the worker, the socket and the timers", async () => {
    const { workers, sockets, timers, settle, dispose } = harness();
    await settle();
    dispose();
    expect(workers[0].dead).toBe(true);
    expect(sockets[0].closed).toBe(true);
    expect(timers.size).toBe(0);
  });
});

describe("single values", () => {
  test("a reader of one field runs only when that field changes", async () => {
    const { state, sockets, settle, dispose } = harness();
    await settle();
    const runs = { sog: 0, volt: 0, has: 0 };
    let sog: number | undefined;
    const stop = createRoot((d) => {
      createEffect(() => (runs.sog++, (sog = selfField(state, "sogMs"))));
      createEffect(() => (runs.volt++, pathField(state, "volt")));
      createEffect(() => (runs.has++, hasSelf(state)));
      return d;
    });
    sockets[0].open();
    sockets[0].deliver(snap({ paths: { volt: { value: 12 }, tank: { value: 1 } } }));
    expect(sog).toBe(3);
    expect(runs).toEqual({ sog: 2, volt: 2, has: 2 });
    sockets[0].deliver(snap({ self: { ...BOAT, headingDeg: 95 }, paths: { volt: { value: 12 }, tank: { value: 2 } } }));
    expect(runs).toEqual({ sog: 2, volt: 2, has: 2 });
    sockets[0].deliver(snap({ self: { ...BOAT, sogMs: 4 } }));
    expect(sog).toBe(4);
    expect(pathField(state, "volt")).toBeUndefined();
    sockets[0].deliver(snap({ self: null }));
    expect(sog).toBeUndefined();
    expect(hasSelf(state)).toBe(false);
    stop();
    dispose();
  });

  test("work on a hand-made state too", () => {
    const state = { self: () => BOAT, paths: () => ({ volt: { value: 12 } }) } as unknown as SignalKState;
    expect(selfField(state, "sogMs")).toBe(3);
    expect(pathField(state, "volt")).toEqual({ value: 12 });
    expect(hasSelf(state)).toBe(true);
    expect(anchorWatch(state)).toBeNull();
  });

  test("the anchor watch comes through, null when the anchor is up", async () => {
    const { state, sockets, settle, dispose } = harness();
    await settle();
    sockets[0].open();
    const watch = { droppedAt: "2026-12-22T00:00:00Z", furthestM: 31, mostWindMs: 9, leastDepthM: 5, windDirAtDropDeg: 340 };
    sockets[0].deliver(snap({ anchorWatch: watch }));
    expect(anchorWatch(state)).toEqual(watch);
    sockets[0].deliver(snap({ anchorWatch: null }));
    expect(anchorWatch(state)).toBeNull();
    dispose();
  });

  test("buddies are marked, and an unmoved buddy keeps its object", async () => {
    const { state, sockets, settle, dispose } = harness();
    await settle();
    sockets[0].open();
    const mate = { ...A, mmsi: "219000001" };
    state.setBuddies(new Map([["219000001", { nickname: "Mads" }]]));
    sockets[0].deliver(snap({ targets: [mate, B] }));
    const marked = state.vessels()[1];
    expect(marked).toMatchObject({ buddy: true, buddyNickname: "Mads" });
    sockets[0].deliver(snap({ targets: [mate, { ...B, lat: 57 }] }));
    expect(state.vessels()[1]).toBe(marked);
    dispose();
  });
});
