import { describe, expect, test } from "bun:test";
import { createEffect, createRoot, createSignal } from "solid-js";
import type { Anchor, SignalKState, Vessel } from "../signalk";
import { createHistory, HistoryStore, parseHistory, readLive } from "./history";

describe("HistoryStore", () => {
  test("a step is the mean of its samples, a median for depth", () => {
    const s = new HistoryStore(0);
    for (const v of [2, 4]) s.add("sog", v);
    for (const v of [5, 5.2, 90]) s.add("depth", v);
    expect(s.roll(9.9)).toBe(0);
    expect(s.read("sog", 10)).toEqual([]);
    expect(s.roll(10)).toBe(1);
    expect(s.read("sog", 10)).toEqual([3]);
    expect(s.read("depth", 10)).toEqual([5.2]);
  });

  test("headings either side of north make north", () => {
    const s = new HistoryStore(0);
    for (const v of [350, 10]) s.add("hdg", v);
    s.roll(10);
    const [h] = s.read("hdg", 1);
    expect(Math.min(h!, 360 - h!)).toBeCloseTo(0, 6);
  });

  test("silence is a gap, never the last value again", () => {
    const s = new HistoryStore(0);
    s.add("sog", 3);
    expect(s.roll(40)).toBe(4);
    s.add("sog", null);
    s.roll(50);
    expect(s.read("sog", 10)).toEqual([3, null, null, null, null]);
  });

  test("never longer than an hour, even after a year asleep", () => {
    const s = new HistoryStore(0);
    for (let i = 1; i <= 400; i++) {
      s.add("sog", i);
      s.roll(i * 10);
    }
    expect(s.read("sog", 1000)).toHaveLength(360);
    expect(s.read("sog", 2)).toEqual([399, 400]);
    s.roll(3e7);
    expect(s.read("sog", 1000)).toHaveLength(360);
    expect(s.read("sog", 1000).every((v) => v === null)).toBe(true);
  });

  test("the server's record goes over ours, ours fills its gaps", () => {
    const s = new HistoryStore(0);
    for (const [i, v] of [1, 2, 3].entries()) {
      s.add("sog", v);
      s.roll((i + 1) * 10);
    }
    s.merge("sog", [7, 8, null, null, 9]);
    expect(s.read("sog", 9)).toEqual([7, 8, 1, 2, 9]);
    s.merge("sog", [null, 5]);
    expect(s.read("sog", 9)).toEqual([7, 8, 1, 2, 5]);
    s.merge("sog", [null, 6], false);
    expect(s.read("sog", 9)).toEqual([null, 6]);
  });
});

test("parseHistory takes only what is one", () => {
  expect(parseHistory({ step_s: 10, to: "x", series: { sog: [1, null, "2", Number.NaN], odd: 3 } })).toEqual({
    stepS: 10,
    series: { sog: [1, null, null, null] },
  });
  for (const bad of [null, "html", {}, { step_s: 0, series: {} }, { step_s: 10 }]) expect(parseHistory(bad)).toBeNull();
});

const BOAT: Vessel = { lng: 1, lat: 2, sogMs: 3, depthBelowSurfaceM: 8, awsMs: 5, headingDeg: 90 };

function harness(answers: (() => Response | Promise<Response>)[]) {
  let t = 0;
  let tick = () => {};
  const asked: string[] = [];
  const [self, setSelf] = createSignal<Vessel | null>(BOAT);
  const [down, setDown] = createSignal<number | null>(1);
  const [status, setStatus] = createSignal<"connected" | "connecting">("connected");
  const [fixAge, setFixAge] = createSignal<number | null>(null);
  const [anchor, setAnchor] = createSignal<Anchor | null>(null);
  const signalk = { self, linkDownSince: down, status, fixAge, anchor } as unknown as SignalKState;
  const made = createRoot((dispose) => {
    const history = createHistory({
      signalk,
      fetch: async (url) => {
        asked.push(url);
        return (answers.length > 1 ? answers.shift()! : answers[0])();
      },
      now: () => t,
      setInterval: (fn) => ((tick = fn), 1),
      clearInterval: () => (tick = () => {}),
    });
    return { history, dispose };
  });
  const settle = () => new Promise<void>((r) => setTimeout(r, 0));
  const run = async (s: number) => {
    for (let i = 0; i < s; i++) {
      t += 1000;
      tick();
    }
    await settle();
  };
  const jump = async (s: number) => {
    t += s * 1000;
    tick();
    await settle();
  };
  return { ...made, signalk, asked, settle, run, jump, setSelf, setDown, setStatus, setFixAge, setAnchor };
}
const answer = (series: object) => () => Response.json({ step_s: 10, to: "2026-12-22T00:00:00Z", series });
const missing = () => new Response("Not Found", { status: 404 });

describe("createHistory", () => {
  test("asks once per connect, then carries on from the live values", async () => {
    const h = harness([answer({ sog: [1, 2] })]);
    expect(h.asked).toEqual([]); // no server yet
    h.setDown(null);
    await h.settle();
    expect(h.asked).toEqual(["/api/values/history?minutes=60"]);
    expect(h.history.read("sog", 9)).toEqual([1, 2]);
    await h.run(21);
    expect(h.history.read("sog", 9)).toEqual([1, 2, 3, 3]);
    expect(h.history.read("depth", 9)).toEqual([8, 8]);
    expect(h.asked).toHaveLength(1);
    h.setDown(5);
    h.setDown(null);
    await h.settle();
    expect(h.asked).toHaveLength(2);
    h.dispose();
  });

  test("a reader hears of new steps, not of every sample", async () => {
    const h = harness([missing]);
    h.setDown(null);
    await h.settle();
    let runs = 0;
    const stop = createRoot((d) => {
      createEffect(() => (runs++, h.history.version("sog")));
      return d;
    });
    await h.run(9);
    expect(runs).toBe(1);
    await h.run(2);
    expect(runs).toBe(2);
    stop();
    h.dispose();
  });

  test("a server without it is left alone, and the live line still grows", async () => {
    const h = harness([missing]);
    h.setDown(null);
    await h.run(120);
    expect(h.asked).toHaveLength(1);
    expect(h.history.read("sog", 99)).toHaveLength(12);
    h.dispose();
  });

  test("an older server's web page is no history either", async () => {
    const h = harness([() => new Response("<!doctype html>", { status: 200 })]);
    h.setDown(null);
    await h.run(60);
    expect(h.asked).toHaveLength(1);
    h.dispose();
  });

  test("a failed request is tried again", async () => {
    const h = harness([() => Promise.reject(new Error("offline")), () => new Response("", { status: 502 }), answer({ sog: [7] })]);
    h.setDown(null);
    await h.settle();
    await h.run(31);
    expect(h.asked).toHaveLength(2);
    await h.run(31);
    expect(h.asked).toHaveLength(3);
    expect(h.history.read("sog", 99)).toContain(3);
    h.dispose();
  });

  test("an answer from before the link was lost is dropped", async () => {
    let answerNow!: (r: Response) => void;
    const h = harness([() => new Promise<Response>((r) => (answerNow = r))]);
    h.setDown(null);
    h.setDown(9);
    answerNow(answer({ sog: [1, 2] })());
    await h.settle();
    expect(h.history.read("sog", 9)).toEqual([]);
    h.dispose();
  });

  test("a dead link, a dead sensor and a dead GPS leave gaps", async () => {
    const h = harness([missing]);
    h.setDown(null);
    await h.settle();
    await h.run(10);
    h.setStatus("connecting");
    await h.run(10);
    h.setStatus("connected");
    h.setSelf({ ...BOAT, stale: { depthBelowSurfaceM: 10 } });
    await h.run(10);
    h.setSelf(BOAT);
    h.setFixAge(10);
    await h.run(11);
    // The sample taken as a step ends belongs to the next one, so the second
    // step still has one from before the link went; the third has none.
    expect(h.history.read("depth", 9)).toEqual([8, 8, null, 8]);
    expect(readLive(h.signalk)).toMatchObject({ sog: null, depth: 8, anchor: null });
    h.setSelf({ ...BOAT, stale: { depthBelowSurfaceM: 10 } });
    expect(readLive(h.signalk).depth).toBeNull();
    h.setStatus("connecting");
    expect(Object.values(readLive(h.signalk)).every((v) => v === null)).toBe(true);
    h.dispose();
  });

  test("with the alarm not armed, the distance is ours to measure", () => {
    const h = harness([missing]);
    h.setDown(null);
    h.setAnchor({ lat: 2.001, lng: 1 }); // the boat is at 2, 1
    expect(readLive(h.signalk).anchor).toBeCloseTo(111.32, 1);
    h.setAnchor({ lat: 2.001, lng: 1, currentRadiusM: 30 });
    expect(readLive(h.signalk).anchor).toBe(30);
    h.setFixAge(10);
    expect(readLive(h.signalk).anchor).toBeNull();
    h.setAnchor({ maxRadiusM: 30 }); // up
    h.setFixAge(null);
    expect(readLive(h.signalk).anchor).toBeNull();
    h.dispose();
  });

  test("back from sleep: a gap, and the server is asked for it", async () => {
    const h = harness([missing, answer({ sog: [5, 5, 5, 5, 5, 5, 5] })]);
    h.setDown(null);
    await h.settle();
    await h.run(10);
    await h.jump(60);
    expect(h.asked).toHaveLength(2);
    expect(h.history.read("sog", 99)).not.toContain(null);
    h.dispose();
  });

  test("another anchor starts its own line", async () => {
    const h = harness([missing]);
    h.setDown(null);
    await h.settle();
    h.setAnchor({ lat: 56, lng: 12, currentRadiusM: 30 });
    await h.run(21);
    expect(h.history.read("anchor", 1)).toEqual([30]);
    h.setAnchor({ lat: 56.000005, lng: 12, currentRadiusM: 30 }); // nudged
    expect(h.history.read("anchor", 1)).toEqual([30]);
    h.setAnchor({ lat: 56.1, lng: 12, currentRadiusM: 5 });
    expect(h.history.read("anchor", 1)).toEqual([]);
    expect(h.asked).toHaveLength(2);
    h.dispose();
  });
});
