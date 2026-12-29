import { describe, expect, spyOn, test } from "bun:test";
import type { GeoPoint } from "../../../../core/chrome/geo";
import { PlanError, type NoWayKind, type RouterAnswer, type RouterQuestion, type WaySoFar } from "../../routing";
import { otherWayText } from "../parts/format";
import { answerFrom, createAsker, type Answer, type AskerDeps, type DragSource, type Question } from "./ask";

const q = (n: number): Question => ({ from: { lng: 0, lat: 0 }, to: { lng: n, lat: 0 }, boat: 0 });
const answer = (to: GeoPoint, extra: Partial<RouterAnswer> = {}): RouterAnswer => ({
  ways: [{ waypoints: [{ lng: 0, lat: 0 }, to], distanceNm: 1, approximateLegs: [false] }],
  warnings: [],
  liveUnavailable: false,
  ...extra,
});
const tick = (ms = 0): Promise<void> => new Promise((r) => setTimeout(r, ms));

test("both ways say what they are better at than the one shown beside them", () => {
  const way = (north: number, more = {}) => ({
    waypoints: [{ lng: 0, lat: 0 }, { lng: 0.5, lat: north }, { lng: 1, lat: 0 }],
    distanceNm: 1,
    approximateLegs: [false, false],
    checkManuallyLegs: [],
    checkReasons: [],
    ...more,
  });
  const ways = [
    way(0),
    way(0.001, { better: ["less_caution"], worse: ["less_traffic"] }), // hardly another way
    way(0.5, { better: ["less_shallow"], worse: ["shorter"] }),
  ];
  const a = answerFrom(answer({ lng: 1, lat: 0 }, { ways }));
  expect(a.ways.map((w) => w.gains)).toEqual([["shorter"], ["less_shallow"]]);
  expect(a.ways.map(otherWayText)).toEqual(["60.0 nm\nshorter", expect.stringMatching(/ nm\nless shallow$/)]);
});

/** A router that answers when told to. */
function router(deps: Partial<AskerDeps> = {}) {
  type Call = { q: RouterQuestion; ok(r?: Partial<RouterAnswer>): Promise<void>; no(e: unknown): Promise<void>; rough(w: WaySoFar): void; dropped: boolean };
  const calls: Call[] = [];
  let changes = 0;
  const asker = createAsker({
    marginM: () => 1,
    changed: () => void changes++,
    retryMs: 5,
    ask: (question, o) =>
      new Promise((yes, no) => {
        const c: Call = {
          q: question,
          ok: (r) => (yes(answer(question.to, r)), tick()),
          no: (e) => (no(e), tick()),
          rough: o.onRough,
          dropped: false,
        };
        o.signal.addEventListener("abort", () => {
          c.dropped = true;
          no(new DOMException("dropped", "AbortError"));
        });
        calls.push(c);
      }),
    ...deps,
  });
  const asked = (): string[] => calls.map((c) => `${c.q.live ? "live" : "full"} ${c.q.to.lng}`);
  return { asker, calls, asked, changes: () => changes };
}

/** A finger at `at.lng`. */
function finger() {
  const f = {
    at: 1,
    told: 0,
    got: [] as (Answer | null)[],
    source: {
      next: () => (f.told === f.at ? null : q((f.told = f.at))),
      answer: (_, a) => void f.got.push(a),
      rough: () => {},
    } as DragSource,
  };
  return f;
}

describe("the plan at rest", () => {
  test("a quick answer for every leg, then the full ones, one at a time", async () => {
    const r = router();
    r.asker.rest([q(1), q(2)]);
    expect(r.asked()).toEqual(["live 1"]);
    await r.calls[0]!.ok();
    expect(r.asker.best(q(1))!.state).toBe("ok");
    await r.calls[1]!.ok();
    await r.calls[2]!.ok();
    await r.calls[3]!.ok();
    expect(r.asked()).toEqual(["live 1", "live 2", "full 1", "full 2"]);
    r.asker.rest([q(2), q(1)]);
    expect(r.calls).toHaveLength(4);
  });

  test("a leg nobody wants any more is dropped, one still wanted goes on", async () => {
    const r = router();
    r.asker.rest([q(1)]);
    r.asker.rest([q(1), q(2)]);
    expect(r.calls[0]!.dropped).toBe(false);
    r.asker.rest([q(3)]);
    expect(r.calls[0]!.dropped).toBe(true);
    expect(r.asked()).toEqual(["live 1", "live 3"]);
    r.asker.stop();
    expect(r.calls[1]!.dropped).toBe(true);
    await tick();
    expect(r.asker.best(q(3))).toBeUndefined();
    expect(r.changes()).toBe(0);
  });

  test("shows the line so far until there is an answer", async () => {
    const r = router();
    r.asker.rest([q(1)]);
    r.calls[0]!.rough({ waypoints: [{ lng: 0.5, lat: 1 }], checked: false });
    expect(r.asker.rough(q(1))!.map((p) => p.lng)).toEqual([0, 0.5, 1]);
    await r.calls[0]!.ok();
    expect(r.asker.rough(q(1))).toBeUndefined();
  });

  test("slow to open its map, the router is waited for, and the line shows as it comes", async () => {
    const r = router({ liveTimeoutMs: 5 });
    r.asker.rest([q(1)]);
    await tick(20);
    expect([r.asker.failed(q(1)), r.calls[0]!.dropped, r.calls.length]).toEqual([undefined, false, 1]);
    r.calls[0]!.rough({ waypoints: [{ lng: 0.5, lat: 1 }], checked: false });
    expect(r.asker.rough(q(1))).toHaveLength(3);
    r.asker.stop();
  });

  test("a place picked while its route is looked for shows the line so far, then the next", async () => {
    const r = router();
    void r.asker.preview([q(1)]);
    r.calls[0]!.rough({ waypoints: [{ lng: 0.4, lat: 1 }], checked: false });
    expect(r.changes()).toBe(0);
    r.asker.rest([q(1)]);
    expect(r.asker.rough(q(1))![1]!.lng).toBe(0.4);
    r.calls[0]!.rough({ waypoints: [{ lng: 0.5, lat: 1 }], checked: false });
    expect(r.changes()).toBe(1);
    expect(r.asker.rough(q(1))![1]!.lng).toBe(0.5);
    expect(r.calls).toHaveLength(1);
    await r.calls[0]!.ok();
    expect(r.changes()).toBe(2);
    r.asker.stop();
  });

  test("no way needs no slower search, but a place on land does", async () => {
    const r = router();
    r.asker.rest([q(1), q(2)]);
    await r.calls[0]!.ok({ noWay: { kind: "end_shallow" } });
    await r.calls[1]!.ok({ noWay: { kind: "land" }, ways: [{ waypoints: [q(2).from, q(2).to], distanceNm: 1, approximateLegs: [true] }] });
    expect(r.asker.best(q(1))!.state).toBe("none");
    expect(r.asker.best(q(2))).toBeUndefined();
    expect(r.asked()).toEqual(["live 1", "live 2", "full 2"]);
    await r.calls[2]!.ok({ noWay: { kind: "land" } });
    expect(r.asker.best(q(2))!.state).toBe("ok");
    expect(r.calls).toHaveLength(3);
  });

  test("an older server does not know live: asked in full, once told", async () => {
    const r = router();
    r.asker.rest([q(1), q(2)]);
    await r.calls[0]!.no(new PlanError(422, "extra"));
    await r.calls[1]!.ok();
    expect(r.asked()).toEqual(["live 1", "full 1", "full 2"]);
  });

  test("only the full plan can tell: no quick one again", async () => {
    const r = router();
    r.asker.rest([q(1)]);
    await r.calls[0]!.ok({ liveUnavailable: true });
    expect(r.asker.best(q(1))).toBeUndefined();
    expect(r.asked()).toEqual(["live 1", "full 1"]);
  });

  test("no map yet: says why, keeps no answer, and asks again after a while", async () => {
    const r = router();
    r.asker.rest([q(1)]);
    const unable = { liveUnavailable: true, warnings: ["planned without the wind: none", "no map yet"] };
    await r.calls[0]!.ok(unable);
    await r.calls[1]!.ok(unable);
    expect(r.asker.failed(q(1))).toBe("no map yet");
    expect(r.asker.best(q(1))).toBeUndefined();
    await tick(15);
    expect(r.asked()).toEqual(["live 1", "full 1", "full 1"]);
    await r.calls[2]!.ok();
    expect(r.asker.failed(q(1))).toBeUndefined();
    expect(r.asker.best(q(1))?.state).toBe("ok");
    r.asker.stop();
  });

  test("no answer: says so, and asks again after a while", async () => {
    const err = spyOn(console, "error").mockImplementation(() => {});
    const r = router();
    r.asker.rest([q(1)]);
    await r.calls[0]!.no(new TypeError("Failed to fetch"));
    expect(r.asker.failed(q(1))).toBe("");
    await tick(15);
    expect(r.calls).toHaveLength(2);
    await r.calls[1]!.ok();
    expect(r.asker.failed(q(1))).toBeUndefined();
    // Pushed out by newer ones is not a failure.
    r.asker.rest([q(5)]);
    await r.calls[2]!.no(new PlanError(503, "busy"));
    expect(r.asker.failed(q(5))).toBeUndefined();
    await tick(150);
    expect(r.asked().at(-1)).toBe("live 5");
    err.mockRestore();
    r.asker.stop();
  });

  test("a router that stays busy is given up on for a while", async () => {
    const err = spyOn(console, "error").mockImplementation(() => {});
    const r = router();
    r.asker.rest([q(1)]);
    for (let i = 0; i < 3; i++) {
      expect(r.asker.failed(q(1))).toBeUndefined();
      await r.calls[i]!.no(new PlanError(503, "busy"));
      await tick(150);
    }
    expect(r.asker.failed(q(1))).toBe("");
    expect(r.calls.length).toBe(3);
    err.mockRestore();
    r.asker.stop();
  });

  test("leaves the boat to the server, learns what it needs, and asks again when that changed", async () => {
    const learned: unknown[] = [];
    const r = router({ learned: (...a) => void learned.push(a) });
    r.asker.rest([q(1)]);
    expect(Object.keys(r.calls[0]!.q).sort()).toEqual(["from", "live", "to"]);
    await r.calls[0]!.ok({ needM: 3, mastM: 14 });
    expect(learned).toEqual([[3, 14]]);
    r.asker.stop();
    expect(r.asker.best({ ...q(1), boat: 1 })).toBeUndefined();
  });
});

describe("a drag", () => {
  test("one request under way however fast the finger; then the newest place", async () => {
    const r = router();
    const f = finger();
    r.asker.rest([q(9)]);
    r.asker.drag(f.source);
    expect(r.calls[0]!.dropped).toBe(true);
    for (f.at = 2; f.at < 50; f.at++) r.asker.moved();
    expect(r.asked()).toEqual(["live 9", "live 1"]);
    await r.calls[1]!.ok();
    expect(r.asked().at(-1)).toBe("live 50");
    expect(f.got).toHaveLength(1);
    r.asker.stop();
  });

  test("a slow answer under the finger is given up on, but not once let go", async () => {
    const err = spyOn(console, "error").mockImplementation(() => {});
    const r = router({ liveTimeoutMs: 5 });
    const f = finger();
    r.asker.drag(f.source);
    await tick(20);
    expect([r.calls[0]!.dropped, f.got]).toEqual([true, [null]]);
    r.asker.drag(null);
    const g = finger();
    g.at = 3;
    r.asker.drag(g.source);
    r.asker.drag(null);
    r.asker.rest([q(3)]);
    await tick(20);
    expect(r.calls.at(-1)!.dropped).toBe(false);
    err.mockRestore();
    r.asker.stop();
  });

  test("let go: the request for just that place goes on, an answer of the drag is used again", async () => {
    const r = router();
    const f = finger();
    r.asker.drag(f.source);
    await r.calls[0]!.ok();
    f.at = 2;
    r.asker.moved();
    r.asker.drag(null);
    r.asker.rest([q(1), q(2)]);
    expect(r.asker.best(q(1))!.state).toBe("ok");
    expect(r.calls[1]!.dropped).toBe(false);
    await r.calls[1]!.ok();
    expect(r.asked()).toEqual(["live 1", "live 2", "full 1"]);
    r.asker.stop();
  });

  test("cancelled: its request is dropped and its answer goes nowhere", async () => {
    const r = router();
    const f = finger();
    r.asker.drag(f.source);
    r.asker.drag(null);
    r.asker.rest([]);
    expect(r.calls[0]!.dropped).toBe(true);
    await tick();
    expect(f.got).toEqual([]);
  });
});

describe("the place pointed at", () => {
  test("the newest wins, and goes before the plan at rest", async () => {
    const r = router();
    r.asker.rest([q(9)]);
    const one = r.asker.preview([q(1)]);
    const two = r.asker.preview([q(2)]);
    expect(await one).toBeNull();
    expect(r.asked()).toEqual(["live 9", "live 1", "live 2"]);
    await r.calls[2]!.ok();
    expect((await two)![0]!.state).toBe("ok");
    expect(r.asked().at(-1)).toBe("live 9");
    r.asker.stop();
  });
});

test("a place on land is asked for in full before the list says there is no way", async () => {
  const err = spyOn(console, "error").mockImplementation(() => {});
  const land = { noWay: { kind: "land" as const }, ways: [{ waypoints: [q(1).from, q(1).to], distanceNm: 1, approximateLegs: [true] }] };
  const r = router({ retryMs: 1000 });
  const found = r.asker.preview([q(1)]);
  await r.calls[0]!.ok(land);
  expect(r.asked()).toEqual(["live 1", "full 1"]);
  await r.calls[1]!.ok({ noWay: { kind: "land" } });
  expect((await found)![0]!.state).toBe("ok");
  // Really none: said, and not asked for ever.
  const none = r.asker.preview([q(2)]);
  await r.calls[2]!.ok(land);
  await r.calls[3]!.ok(land);
  expect((await none)![0]!.state).toBe("none");
  // No answer to the second question: not known, not "none".
  const unknown = r.asker.preview([q(3)]);
  await r.calls[4]!.ok(land);
  await r.calls[5]!.no(new Error("gone"));
  expect(await unknown).toEqual([null]);
  expect(r.calls).toHaveLength(6);
  r.asker.stop();
  err.mockRestore();
});

describe("is there a way", () => {
  const of = (approximateLegs: boolean[], kind?: NoWayKind, firstBend = 0.005): string => {
    const waypoints = [0, firstBend, 1].map((lng) => ({ lng, lat: 0 }));
    return answerFrom(
      answer(waypoints[2]!, { noWay: kind && { kind }, ways: [{ waypoints, distanceNm: 1, approximateLegs }] }),
    ).state;
  };

  test("not when no part is checked, or it does not get there", () => {
    expect(of([false, false])).toBe("ok");
    expect(of([true, true])).toBe("none");
    expect(of([false, true], "end_shallow")).toBe("none");
    expect(of([false, false], "no_way")).toBe("none");
  });
  test("yes when only the last piece, to a place nobody gets to, is not checked", () => {
    expect(of([false, true], "no_way")).toBe("ok");
  });
  test("yes to the water nearest to land, and out of the shallows the boat is in", () => {
    expect(of([false, true], "land")).toBe("ok");
    expect(of([true, false], "start_shallow")).toBe("ok");
    expect(of([true, false], "no_way")).toBe("ok");
    // But not across an island.
    expect(of([true, false], "no_way", 0.1)).toBe("none");
  });
});
