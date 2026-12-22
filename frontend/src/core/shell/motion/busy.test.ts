import { describe, expect, test } from "bun:test";
import { createBusyGate } from "./busy";

/** A clock moved by hand; timers fire in order as it passes them. */
function fakeClock() {
  let now = 0;
  let timers: { at: number; cb: () => void }[] = [];
  return {
    env: {
      now: () => now,
      after(ms: number, cb: () => void) {
        const timer = { at: now + ms, cb };
        timers.push(timer);
        return () => void (timers = timers.filter((t) => t !== timer));
      },
    },
    pending: () => timers.length,
    pass(ms: number) {
      const end = now + ms;
      for (;;) {
        const next = timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!next) break;
        timers = timers.filter((t) => t !== next);
        now = Math.max(now, next.at);
        next.cb();
      }
      now = end;
    },
  };
}

function setup() {
  const clock = fakeClock();
  const log: string[] = [];
  return { clock, log, gate: createBusyGate(clock.env), say: (s: string) => () => void log.push(s) };
}

describe("busy gate", () => {
  test("calm: runs at once", () => {
    const { gate, log, say } = setup();
    gate.whenCalm(say("a"));
    expect(log).toEqual(["a"]);
  });

  test("counts, and releasing twice counts once", () => {
    const { gate } = setup();
    const a = gate.beginMotion();
    const b = gate.beginMotion();
    a();
    a();
    expect(gate.motionBusy()).toBe(true);
    b();
    expect(gate.motionBusy()).toBe(false);
  });

  test("runs once when everything has stopped, leaving no timer", () => {
    const { gate, clock, log, say } = setup();
    const end = gate.beginMotion();
    gate.whenCalm(say("a"));
    clock.pass(100);
    expect(log).toEqual([]);
    end();
    clock.pass(1);
    expect(log).toEqual(["a"]);
    expect(clock.pending()).toBe(0);
    clock.pass(1000);
    expect(log).toEqual(["a"]);
  });

  test("a drag handing over to an animation is not calm in between", () => {
    const { gate, clock, log, say } = setup();
    const drag = gate.beginMotion();
    gate.whenCalm(say("a"));
    drag();
    const spring = gate.beginMotion();
    clock.pass(10);
    expect(log).toEqual([]);
    spring();
    clock.pass(1);
    expect(log).toEqual(["a"]);
  });

  test("never waits longer than asked", () => {
    const { gate, clock, log, say } = setup();
    gate.beginMotion();
    gate.whenCalm(say("default"));
    gate.whenCalm(say("short"), 50);
    clock.pass(49);
    expect(log).toEqual([]);
    clock.pass(1);
    expect(log).toEqual(["short"]);
    clock.pass(450);
    expect(log).toEqual(["short", "default"]);
  });

  test("cancel works before calm and after", () => {
    const { gate, clock, log, say } = setup();
    const end = gate.beginMotion();
    const cancel = gate.whenCalm(say("a"));
    cancel();
    end();
    clock.pass(1000);
    cancel();
    expect(log).toEqual([]);
  });

  test("a forgotten hold expires", () => {
    const { gate, clock } = setup();
    gate.beginMotion();
    clock.pass(29_000);
    expect(gate.motionBusy()).toBe(true);
    clock.pass(2_000);
    expect(gate.motionBusy()).toBe(false);
  });

  test("a callback that starts a movement holds back the rest", () => {
    const { gate, clock, log, say } = setup();
    const end = gate.beginMotion();
    gate.whenCalm(() => {
      log.push("a");
      gate.beginMotion();
    });
    gate.whenCalm(say("b"));
    end();
    clock.pass(1);
    expect(log).toEqual(["a"]);
    clock.pass(500);
    expect(log).toEqual(["a", "b"]);
  });
});
