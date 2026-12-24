import { expect, test } from "bun:test";
import { createRoot, createSignal } from "solid-js";
import { createSignalK, type SignalKState } from "../../core/signalk";
import type { AnchorFeedback } from "./client";
import { createAnchorLook, createAnchorNav } from "./navSource";

const tick = () => new Promise((r) => setTimeout(r, 0));

function make(start: Record<string, unknown> = { lat: 58, lng: 10, maxRadiusM: 45, currentRadiusM: 31, bearingTrueDeg: 315 }) {
  const [anchor, setAnchor] = createSignal<any>(start, { equals: false });
  const [status, setStatus] = createSignal("connected");
  const [age, setAge] = createSignal<number | null>(null);
  const [feedback, setFeedback] = createSignal<AnchorFeedback | null>(null);
  const sent: number[] = [];
  const moved: (number | null)[] = [];
  const answers: ((r: { status: string; message?: string }) => void)[] = [];
  const signalk = {
    anchor, status, self: () => ({ lat: 58.00028, lng: 10, headingDeg: 350, twaDeg: 20 }),
    fixAge: () => null, fixLost: () => false, gnssSettings: () => ({ delay_s: 15 }),
  } as unknown as SignalKState;
  const env = { linkAge: () => null, fixAge: age };
  return createRoot((dispose) => ({
    dispose, sent, moved, answers, setAnchor, setStatus, setAge, setFeedback,
    look: createAnchorLook(signalk, env),
    nav: createAnchorNav({
      signalk, env, now: () => 1e12, maxSeenM: () => 34, placeOnChart: (m) => moved.push(m),
      controller: { feedback, setRadius: (m: number) => (sent.push(m), new Promise((r) => answers.push(r as never))), raise: async () => (sent.push(-1), { status: "ok" }) } as never,
      history: { stepS: 10, version: () => 0, read: () => [1, null, 2] },
    }),
  }));
}

test("quick taps add up, go out one at a time, and only the newest follows", async () => {
  const t = make();
  await tick();
  t.nav.step(5);
  t.nav.step(5);
  t.nav.step(5);
  expect([t.sent, t.nav.wantedM()]).toEqual([[50], 60]);
  t.answers[0]!({ status: "ok" });
  await tick();
  expect(t.sent).toEqual([50, 60]);
  t.answers[1]!({ status: "ok" });
  await tick();
  expect(t.nav.wantedM()).toBe(60); // still SignalK's to confirm
  t.setAnchor((a: any) => ({ ...a, maxRadiusM: 60 }));
  await tick();
  expect(t.nav.wantedM()).toBeNull();
  t.dispose();
});

test("a refused limit is not shown as wanted", async () => {
  const t = make();
  await tick();
  t.nav.step(-5);
  t.answers[0]!({ status: "unreachable" });
  await tick();
  expect([t.nav.wantedM(), t.nav.limitM()]).toEqual([null, 45]);
  t.setFeedback({ label: "Alarm at 40 m", kind: "unreachable", message: "No answer." } as AnchorFeedback);
  expect(t.nav.message()).toEqual({ text: "Alarm at 40 m did not work. No answer.", tone: "alarm" });
  t.nav.dismissMessage();
  expect(t.nav.message()).toBeNull();
  t.dispose();
});

test("while dropping −5/+5 only change the choice", async () => {
  const t = make({ lat: 58, lng: 10, dropping: true });
  await tick();
  expect([t.nav.dropping(), t.nav.limitM()]).toEqual([true, null]);
  const m = t.nav.hereM()!;
  t.nav.step(5);
  expect([t.sent.length, t.nav.hereM()]).toEqual([0, m + 5]);
  t.nav.setHere();
  expect(t.sent).toEqual([m + 5]);
  t.dispose();
});

test("no record from the server: dashes, but the distance still shows", async () => {
  const t = make();
  expect([t.nav.mostWindMs(), t.nav.leastDepthM(), t.nav.windShiftDeg(), t.nav.droppedMs()]).toEqual([null, null, null, null]);
  expect(t.nav.furthestM()).toBe(34);
  expect(t.nav.outM()!).toBeGreaterThan(20);
  t.dispose();
});

test("a lost GPS makes the numbers old and leaves the alarm alone", async () => {
  const alarm = { state: "emergency", id: "a", sound: true };
  const t = make({ lat: 58, lng: 10, maxRadiusM: 45, currentRadiusM: 52, alarm });
  expect([t.nav.dragging(), t.nav.stale(), t.look.severity!()]).toEqual([true, null, 5.2]);
  t.setAge(14);
  expect([t.nav.dragging(), t.nav.active(), t.nav.stale()?.why]).toEqual([true, true, "gps"]);
  expect([t.look.severity!(), t.look.face!()?.old]).toEqual([null, true]);
  t.dispose();
});

test("the record comes with the real stream", () => {
  const socket = { readyState: 1, send() {}, close() {}, onopen: null, onmessage: null as ((e: { data: string }) => void) | null, onclose: null, onerror: null };
  createRoot((dispose) => {
    const signalk = createSignalK({ url: "ws://x", open: () => socket as unknown as WebSocket });
    const nav = createAnchorNav({
      signalk, env: { linkAge: () => null, fixAge: () => null }, now: () => 1e12, maxSeenM: () => 34,
      controller: { feedback: () => null } as never, history: { stepS: 10, version: () => 0, read: () => [] },
    });
    const anchorWatch = { furthestM: 36, mostWindMs: 10, leastDepthM: null, droppedAt: "2026-06-01T10:00:00Z", windDirAtDropDeg: 355 };
    const say = (more: object) => socket.onmessage!({ data: JSON.stringify({ status: "connected", self: { lat: 58.00028, lng: 10, headingDeg: 350, twaDeg: 20 }, vessels: [], anchor: { lat: 58, lng: 10, maxRadiusM: 45 }, ...more }) });
    say({ anchorWatch });
    expect(nav.active()).toBe(true);
    expect([nav.furthestM(), nav.mostWindMs(), nav.leastDepthM(), nav.windShiftDeg(), nav.droppedMs()]).toEqual([36, 10, null, 15, Date.parse("2026-06-01T10:00:00Z")]);
    say({ anchorWatch: null });
    expect([nav.furthestM(), nav.mostWindMs()]).toEqual([34, null]);
    dispose();
  });
});

test("moving it keeps the limit, also one just asked for; none stays none", async () => {
  const t = make();
  await tick();
  t.nav.move();
  t.nav.step(5);
  t.nav.move();
  expect(t.moved).toEqual([45, 50]);
  t.dispose();
  const out = make({ lat: 58, lng: 10 });
  await tick();
  out.nav.move();
  expect(out.moved).toEqual([null]);
  out.dispose();
});
