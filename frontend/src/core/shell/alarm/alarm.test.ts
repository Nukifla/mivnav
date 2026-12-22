import { describe, expect, test } from "bun:test";
import { createRoot, createSignal } from "solid-js";
import { coreFeatures, defineFeature } from "../../chrome/feature";
import { createRegistry, type Instrument } from "../../chrome/registry";
import { alarmLayout, alarmPose } from "./layout";
import { accept, anchorSeverity, collisionSeverity, depthSeverity, judge, rank, type Firing, type Marks } from "./state";
import { plainTitle, useAlarms } from "./useAlarms";

const worse = (was: number, now: number) => now - was >= 1 - 1e-9;

describe("clearly worse", () => {
  test("another vessel's course", () => {
    const at = collisionSeverity(0.15, 4);
    expect(worse(at, collisionSeverity(0.15, 1.5))).toBe(false); // only time passing
    expect(worse(at, collisionSeverity(0.12, 3))).toBe(false);
    expect(worse(at, collisionSeverity(0.09, 3))).toBe(true); // 40% closer
    expect(worse(at, collisionSeverity(0.15, 0.9))).toBe(true); // last minute
    expect(worse(collisionSeverity(0.05, 3), collisionSeverity(0.04, 3))).toBe(false);
    expect(worse(collisionSeverity(0.05, 3), collisionSeverity(0.02, 3))).toBe(true);
    expect(worse(at, collisionSeverity(0.4, 3))).toBe(false);
  });
  test("less water, further from the anchor", () => {
    expect(worse(depthSeverity(2.4), depthSeverity(2.1))).toBe(false);
    expect(worse(depthSeverity(2.4), depthSeverity(2.0))).toBe(true);
    expect(worse(anchorSeverity(52), anchorSeverity(61))).toBe(false);
    expect(worse(anchorSeverity(52), anchorSeverity(62))).toBe(true);
  });
});

describe("who still has to answer", () => {
  const f = (o: Partial<Firing> = {}): Firing => ({ id: "x", subject: "", acceptedThere: false, sound: true, severity: 0, ...o });
  const none: Marks = new Map();
  test("nothing changed gives the same object back", () => {
    const a = judge(none, [f()]);
    expect(judge(a, [f()])).toBe(a);
  });
  test("slow steps add up from when it was accepted", () => {
    let m = accept(judge(none, [f()]), "x", 0);
    for (const s of [0.4, 0.8]) m = judge(m, [f({ severity: s })]);
    expect(m.get("x")!.accepted).toBe(true);
    m = judge(m, [f({ severity: 1 })]);
    expect(m.get("x")).toMatchObject({ accepted: false, worse: true });
  });
  test("accepted on another screen, then worse, asks here", () => {
    let m = judge(judge(none, [f()]), [f({ acceptedThere: true, sound: false })]);
    expect(m.get("x")).toMatchObject({ accepted: true, asked: true });
    m = judge(m, [f({ acceptedThere: true, sound: false, severity: 2 })]);
    expect(m.get("x")).toMatchObject({ accepted: false, worse: true, asked: true });
    m = judge(m, [f({ acceptedThere: true, sound: false, severity: 2 })]);
    expect(m.get("x")!.accepted).toBe(false); // the old answer does not count for the new danger
  });
  test("raised anew by the source", () => {
    const m = judge(judge(none, [f({ acceptedThere: true })]), [f()]);
    expect(m.get("x")!.accepted).toBe(false);
  });
  test("over and back again is a new alarm; another ship too", () => {
    const m = accept(judge(none, [f({ subject: "a" })]), "x|a", 0);
    expect(judge(judge(m, []), [f({ subject: "a" })]).get("x|a")!.accepted).toBe(false);
    const two = judge(m, [f({ subject: "b" })]);
    expect(two.get("x|b")!.accepted).toBe(false);
    expect(judge(two, [f({ subject: "a" })]).get("x|a")!.accepted).toBe(true);
  });
  test("an unknown severity never brings it back or drops the mark", () => {
    let m = accept(judge(none, [f()]), "x", null);
    m = judge(m, [f({ severity: null })]);
    m = judge(m, [f({ severity: 7 })]); // first number seen after: the start of the scale
    expect(m.get("x")!.accepted).toBe(true);
  });
  test("order", () => {
    expect([rank({ id: "mob.alarm", critical: true }), rank({ id: "a", critical: true }), rank({ id: "a", critical: false })]).toEqual([0, 1, 2]);
  });
});

function boat(o: { alarmSound?: boolean } = {}) {
  const [on, setOn] = createSignal({ depth: false, mob: false, seen: false });
  const [depth, setDepth] = createSignal(2.4);
  const calls: string[] = [];
  const beeps: [boolean, boolean | undefined][] = [];
  const base = { short: "", label: "", band: "rail", maxUrgency: "alarm", read: () => ({ value: "" }) } as const;
  const reg = createRegistry(
    coreFeatures([
      defineFeature({
        id: "t",
        instruments: [
          {
            ...base, id: "env.depth", urgency: () => (on().depth ? (on().seen ? "notice" : "alarm") : "none"),
            alertText: () => ["⚠ SHALLOW", `${depth()} m`], alertSound: () => !on().seen,
            onAck: () => void calls.push("ack"), onMute: () => void calls.push("mute"), muteS: 120, graphics: { seen: () => on().seen } as never,
          },
          { ...base, id: "mob.alarm", urgency: () => (on().mob ? "alarm" : "none"), alertText: () => ["⚠ MAN OVERBOARD", "30 m"], alertCritical: true, alertSound: () => true },
        ] as Instrument[],
      }),
    ]),
  );
  return createRoot((dispose) => ({
    dispose, setOn, setDepth, calls, beeps,
    a: useAlarms({ reg, alarmSound: () => !!o.alarmSound, siren: { set: (x: boolean, k?: boolean) => void beeps.push([x, k]), dispose() {} } as never, looks: { "env.depth": { severity: () => depthSeverity(depth()), worse: "less water" } } }),
  }));
}
const last = <T>(x: readonly T[]) => x[x.length - 1];

describe("useAlarms", () => {
  test("starts, sounds, is said; accepting silences it and tells the source", () => {
    const b = boat();
    expect([b.a.rows().length, last(b.beeps)![0]]).toEqual([0, false]);
    b.setOn({ depth: true, mob: false, seen: false });
    expect([b.a.rows().length, b.a.unaccepted(), last(b.beeps)![0], b.a.spoken()]).toEqual([1, true, true, "SHALLOW. 2.4 m"]);
    const row = b.a.rows()[0]!;
    row.accept();
    expect([row.accepted(), b.a.unaccepted(), last(b.beeps)![0], b.calls]).toEqual([true, false, false, ["ack"]]);
    b.setDepth(2.2);
    expect([row.detail(), row.accepted(), b.a.rows()[0] === row]).toEqual(["2.2 m", true, true]);
    b.dispose();
  });
  test("it stays as a strip once the source has the answer, and comes back with sound", () => {
    const b = boat();
    b.setOn({ depth: true, mob: false, seen: false });
    const row = b.a.rows()[0]!;
    row.accept();
    b.setOn({ depth: true, mob: false, seen: true });
    expect([b.a.rows()[0] === row, row.accepted()]).toEqual([true, true]);
    b.setDepth(1.9);
    expect([row.accepted(), row.worse(), last(b.beeps)![0], b.a.spoken()]).toEqual([false, "less water", true, "SHALLOW, less water. 1.9 m"]);
    row.accept();
    expect([last(b.beeps)![0], b.calls]).toEqual([false, ["ack"]]);
    b.setOn({ depth: false, mob: false, seen: false });
    expect(b.a.rows().length).toBe(0);
    b.setOn({ depth: true, mob: false, seen: false });
    expect([b.a.unaccepted(), last(b.beeps)![0]]).toEqual([true, true]);
    b.dispose();
  });
  test("mute keeps the card but not the sound, and worse breaks it", () => {
    const b = boat();
    b.setOn({ depth: true, mob: false, seen: false });
    const row = b.a.rows()[0]!;
    row.mute();
    expect([row.quiet(), row.accepted(), last(b.beeps)![0], b.calls]).toEqual([true, false, false, ["mute"]]);
    row.accept();
    b.setDepth(1.5);
    expect([row.quiet(), last(b.beeps)![0]]).toEqual([false, true]);
    b.dispose();
  });
  test("man overboard comes first, keeps the other row, and rings the hard sound", () => {
    const b = boat();
    b.setOn({ depth: true, mob: false, seen: false });
    const depth = b.a.rows()[0]!;
    depth.accept();
    b.setOn({ depth: true, mob: true, seen: false });
    expect(b.a.rows().map((r) => r.key)).toEqual(["mob.alarm", "env.depth"]);
    expect([b.a.rows()[1] === depth, last(b.beeps)]).toEqual([true, [true, true]]);
    b.a.rows()[0]!.accept();
    expect([b.a.unaccepted(), b.a.rows().length, last(b.beeps)![0]]).toEqual([false, 2, false]);
    b.dispose();
  });
});

test("titles lose their emoji, not their words", () => {
  expect([plainTitle("⚠ SHALLOW"), plainTitle("⚓ ANCHOR DRAGGING"), plainTitle("⚠️ X"), plainTitle("3 m")]).toEqual(["SHALLOW", "ANCHOR DRAGGING", "X", "3 m"]);
});

test("a long plain alarm gets a taller card; a strip keeps the number that matters", () => {
  const text = { title: "GNSS LOST", worse: "", face: null };
  const at = (detail: string) => alarmLayout({ w: 340, pc: false, waiting: false, text: { ...text, detail } }).card;
  expect(at("word ".repeat(40))).toBeGreaterThan(at("short") + 40);
  const face = { icon: { kind: "dial", deg: 0 }, title: "A very long name of a ship indeed", value: { v: "0.15", u: "nm CPA" }, big: { v: "3:57", label: "" } } as const;
  const g = alarmLayout({ w: 340, pc: false, waiting: false, text: { title: "", detail: "", worse: "", face } });
  expect(g.valueX).not.toBeNull();
  expect(g.valueX! + 50).toBeLessThan(340);
  expect(alarmPose.title(g, 0).transform.replace(/-?[\d.]+/g, "#")).toBe(alarmPose.title(g, 1).transform.replace(/-?[\d.]+/g, "#"));
});
