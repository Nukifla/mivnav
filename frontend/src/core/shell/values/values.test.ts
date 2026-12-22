import { describe, expect, test } from "bun:test";
import type { Instrument, Urgency } from "../../chrome/registry";
import { samples, linePath, areaPath } from "./draw";
import { NO_HISTORY, summary } from "./env";
import { ageText, readFace, spoken } from "./face";
import { emWidth, fitLines, fitNumber, fitText, isNumeric, shapeOf, SNUG, TIGHT, wrap } from "./fit";
import { beforeCircle, layoutOf } from "./layout";
import { createSlowQueue } from "./slow";
import type { InstrumentGraphics, ValueEnv } from "./types";

const env = (o: Partial<ValueEnv> = {}): ValueEnv => ({
  history: NO_HISTORY,
  linkAge: () => null,
  fixAge: () => null,
  busy: () => false,
  ...o,
});
const inst = (graphics: InstrumentGraphics | undefined, want: Urgency = "none", o: Partial<Instrument> = {}): Instrument => ({
  id: "x",
  short: "X",
  label: "X",
  band: "rail",
  maxUrgency: "alarm",
  urgency: () => want,
  read: () => ({ value: "8.4", unit: "m" }),
  graphics,
  ...o,
});
const depth: InstrumentGraphics = { read: () => ({ value: "8.4", unit: "m" }) };

describe("readFace", () => {
  test("a live value has no age", () => {
    expect(readFace(inst(depth), env())).toEqual({ value: "8.4", unit: "m", lines: false, missing: false, age: null, urgency: "" });
  });

  test("a value that is not there right now is a dash, whatever it would say", () => {
    const lost = inst(undefined, "alarm", { when: () => false, read: () => ({ value: "LOST" }) });
    expect(readFace(lost, env())).toMatchObject({ value: "—", missing: true, urgency: "" });
    expect(readFace({ ...lost, when: () => true }, env()).value).toBe("LOST");
  });

  test("a dead link makes every value old, and the oldest reason counts", () => {
    expect(readFace(inst(depth), env({ linkAge: () => 14 })).age).toBe(14);
    expect(readFace(inst(depth, "none", { staleAge: () => 60 }), env({ linkAge: () => 14 })).age).toBe(60);
    expect(readFace(inst(depth, "none", { staleAge: () => 0 }), env()).age).toBe(0);
  });

  test("a value from the fix is old when the fix is; others are not", () => {
    const e = env({ fixAge: () => 9 });
    expect(readFace(inst({ ...depth, needsFix: true }, "notice"), e)).toMatchObject({ age: 9, urgency: "" });
    expect(readFace(inst(depth), e).age).toBeNull();
  });

  test("somebody else's alarm outlives the fix its number came from", () => {
    const anchor: InstrumentGraphics = { read: () => ({ value: "52", unit: "of 45 m", fromFix: true }) };
    expect(readFace(inst(anchor, "alarm"), env({ fixAge: () => 9 }))).toMatchObject({ age: 9, urgency: "alarm" });
  });

  test("old values are never urgent", () => {
    expect(readFace(inst(depth, "alarm"), env({ linkAge: () => 3 })).urgency).toBe("");
    expect(readFace(inst(depth, "alarm", { staleAge: () => 3 }), env()).urgency).toBe("");
  });

  test("urgency goes through the registry's limit", () => {
    expect(readFace(inst(depth, "alarm"), env()).urgency).toBe("alarm");
    expect(readFace(inst(depth, "alarm", { maxUrgency: "notice" }), env()).urgency).toBe("notice");
    expect(readFace(inst(depth, "alarm", { maxUrgency: "none" }), env()).urgency).toBe("");
  });

  test("a value the user added is never urgent, whatever it claims", () => {
    for (const u of ["notice", "alarm"] as const) expect(readFace(inst(depth, u), env(), true).urgency).toBe("");
  });

  test("an accepted alarm needs the registry's notice first", () => {
    const g = { ...depth, seen: () => true };
    expect(readFace(inst(g, "notice"), env()).urgency).toBe("seen");
    expect(readFace(inst(g, "none"), env()).urgency).toBe("");
    expect(readFace(inst(g, "alarm"), env()).urgency).toBe("alarm");
  });

  test("nothing is one dash, without an age", () => {
    for (const value of ["", "—", "– –", "– –:– –"])
      expect(readFace(inst({ read: () => ({ value, unit: "m" }) }), env({ linkAge: () => 5 }))).toMatchObject({ value: "—", unit: "", missing: true, age: null });
    expect(readFace(inst({ read: () => null }), env()).missing).toBe(true);
    expect(readFace(inst({ lines: () => null }), env()).missing).toBe(true);
  });

  test("without a face of its own, the instrument's reading", () => {
    expect(readFace(inst(undefined, "none", { read: () => ({ value: "249", unit: "°T" }) }), env())).toMatchObject({ value: "249°", unit: "T" });
    expect(readFace(inst(undefined, "none", { read: () => ({ value: "0", state: "null" }) }), env()).missing).toBe(true);
  });
});

test("ages and what a screen reader says", () => {
  expect([0, 59, 60, 3599, 3600, 172_800].map(ageText)).toEqual(["0 s", "59 s", "1 min", "59 min", "1 h", "2 d"]);
  const say = (g: InstrumentGraphics, e = env(), u: Urgency = "none") => spoken("Depth", readFace(inst(g, u), e));
  expect(say(depth)).toBe("Depth 8.4 metres");
  expect(say(depth, env({ linkAge: () => 60 }))).toBe("Depth 8.4 metres, 1 minute old");
  expect(say(depth, env(), "alarm")).toBe("Depth 8.4 metres, alarm");
  expect(say({ read: () => null })).toBe("Depth, no data");
});

describe("fitting", () => {
  test("digits all share one shape", () => {
    expect(shapeOf("18.4")).toBe(shapeOf("91.0"));
    expect(isNumeric("−135°")).toBe(true);
    expect(isNumeric("08:57")).toBe(true);
    expect(isNumeric("Stby")).toBe(false);
  });

  test("a number and its unit stay inside the room at every length", () => {
    for (const v of ["8", "88.8", "10504.25"])
      for (const room of [50, 73, 129]) {
        const fs = fitNumber(v, "nm", room, 46, { em: 0.4, gapEm: 0.14 });
        const w = fs * (emWidth(v, 600, TIGHT) + 0.14 + emWidth("nm", 500) * 0.4);
        if (fs > 8) expect(w).toBeLessThanOrEqual(room);
        expect(fs).toBeLessThanOrEqual(46);
      }
  });

  test("words wrap whole, and nothing is lost", () => {
    const t = fitText("Store Færder fyr nordvest", 140, 62, 34, 13);
    expect(t.cut).toBe(false);
    expect(t.lines.join(" ")).toBe("Store Færder fyr nordvest");
    for (const l of t.lines) expect(emWidth(l, 600, SNUG) * t.size).toBeLessThanOrEqual(140);
  });

  test("text far too long ends in dots, inside the room", () => {
    const t = fitText("word ".repeat(80), 60, 40, 20, 9);
    expect(t.cut).toBe(true);
    expect(t.lines.at(-1)).toEndWith("…");
    for (const l of t.lines) expect(emWidth(l, 600, SNUG) * t.size).toBeLessThanOrEqual(60.5);
  });

  test("a single endless word is broken rather than cut off", () => {
    expect(wrap("x".repeat(50), 5).join("")).toBe("x".repeat(50));
    expect(wrap("", 5)).toEqual([""]);
  });

  test("a position's two lines take the size of the longer", () => {
    const l = ["08°00.006′S", "170°59.400′W"];
    const fs = fitLines(l, 73, 60, 14, 5);
    expect(emWidth(l[1], 600, SNUG) * fs).toBeLessThanOrEqual(73);
  });
});

test("layout leaves every part inside its card", () => {
  const boxes = [["shelf", "S", 88, 100, 0], ["shelf", "S", 72, 70, 0], ["card", "S", 161, 118, 0], ["card", "M", 332, 118, 0], ["card", "L", 332, 246, 0], ["pull", "L", 330, 218, 0], ["card", "S", 147, 101, 1], ["card", "M", 301, 101, 1], ["card", "L", 301, 210, 1], ["pull", "L", 300, 176, 1]] as const;
  for (const [form, size, w, h, fine] of boxes)
    for (const round of [false, true])
      for (const drawing of [false, true]) {
        const l = layoutOf({ form, size, w, h, fine: !!fine, round, drawing, facts: true, right: 0, lines: false });
        const at = `${form} ${size} ${w} round=${round} drawing=${drawing}`;
        expect(l.room, at).toBeGreaterThan(40);
        expect(l.x + l.room, at).toBeLessThanOrEqual(w);
        expect(l.x + l.labelRoom, at).toBeLessThanOrEqual(w);
        expect(l.labelRoom, at).toBeGreaterThan(40);
        if (drawing) {
          expect(l.art.x, at).toBeGreaterThanOrEqual(0);
          expect(l.art.x + l.art.w, at).toBeLessThanOrEqual(w);
          expect(l.art.y + l.art.h, at).toBeLessThanOrEqual(h);
        }
      }
  expect(beforeCircle(100, 50, 40, 0, 5)).toBe(Infinity);
  expect(beforeCircle(100, 50, 40, 40, 60)).toBe(60);
});

describe("trend lines", () => {
  test("the live value ends the line, and leading gaps are dropped", () => {
    expect(samples([null, 1, null, 2], 3, false)).toEqual([1, null, 2, 3]);
    expect(samples([], undefined, false)).toEqual([]);
  });
  test("a course through north does not jump", () => {
    expect(samples([350, 10], 20, true)).toEqual([350, 370, 380]);
  });
  test("a gap in the data is a gap in the line", () => {
    const id = (n: number) => n;
    expect(linePath([1, 2, null, 3, 4], id, id).match(/M/g)).toHaveLength(2);
    expect(areaPath([1, 2, null, 3, 4], id, id, 9).match(/M/g)).toHaveLength(2);
    expect(linePath([], id, id)).toBe("");
  });

  test("the summary is worked out once per new sample", () => {
    let v = 0;
    let reads = 0;
    const e = env({ history: { stepS: 10, version: () => v, read: () => (reads++, [1, 2, 3, null, 4, 5, 9]) } });
    expect(summary(e, "sog")).toEqual({ min: 1, max: 9, avg: 4 });
    summary(e, "sog");
    expect(reads).toBe(1);
    v++;
    summary(e, "sog");
    expect(reads).toBe(2);
    expect(summary(env(), "sog")).toBeNull();
  });
});

describe("slow queue", () => {
  const rig = () => {
    let t = 0;
    let busy = false;
    const todo: { at: number; cb: () => void }[] = [];
    const q = createSlowQueue({ now: () => t, busy: () => busy, frame: (cb) => todo.push({ at: t + 16, cb }), later: (cb, ms) => todo.push({ at: t + ms, cb }) });
    return {
      q,
      busy: (b: boolean) => (busy = b),
      spend: (ms: number) => (t += ms),
      run(ms: number) {
        const end = t + ms;
        for (;;) {
          todo.sort((a, b) => a.at - b.at);
          if (!todo[0] || todo[0].at > end) break;
          const j = todo.shift()!;
          t = Math.max(t, j.at);
          j.cb();
        }
        t = Math.max(t, end);
      },
    };
  };

  test("at most twice a second, however often it is asked", () => {
    const r = rig();
    let n = 0;
    const job = r.q(() => n++, () => true);
    for (let i = 0; i < 100; i++) job.kick(), r.run(20);
    expect(n).toBeGreaterThanOrEqual(3);
    expect(n).toBeLessThanOrEqual(5);
  });

  test("waits while something moves, then draws", () => {
    const r = rig();
    let n = 0;
    r.busy(true);
    r.q(() => n++, () => true).kick();
    r.run(1000);
    expect(n).toBe(0);
    r.busy(false);
    r.run(300);
    expect(n).toBe(1);
  });

  test("off screen or disposed: no drawing", () => {
    const r = rig();
    let n = 0;
    r.q(() => n++, () => false).kick();
    const gone = r.q(() => n++, () => true);
    gone.kick();
    gone.dispose();
    r.run(1000);
    expect(n).toBe(0);
  });

  test("many slow drawings are spread over frames", () => {
    const r = rig();
    let n = 0;
    for (let i = 0; i < 6; i++) r.q(() => (n++, r.spend(1.5)), () => true).kick();
    r.run(17);
    expect(n).toBe(2);
    r.run(200);
    expect(n).toBe(6);
  });
});
