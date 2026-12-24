import { describe, expect, test } from "bun:test";
import { createMotion, type AnimationHandle, type MotionEnv } from "./motion";
import { SPRING, springAt } from "./spring";

interface FakeAnim extends AnimationHandle {
  frames: Record<string, string[]> & { offset: number[] };
  duration: number;
  easing: string;
  cancelled: boolean;
}

/** A browser with a clock moved by hand, and animations that only remember. */
function fakeBrowser(still = false, canEase = true) {
  let now = 1000;
  let timers: { at: number; cb: () => void }[] = [];
  let frames: ((t: number) => void)[] = [];
  const anims: FakeAnim[] = [];
  let holds = 0;
  const env: MotionEnv = {
    canEase,
    now: () => now,
    still: () => still,
    animate(_el, keyframes, timing, startTime) {
      const a: FakeAnim = {
        frames: keyframes as unknown as FakeAnim["frames"],
        duration: timing.duration as number,
        easing: timing.easing as string,
        cancelled: false,
        startTime,
        onfinish: null,
        cancel: () => void (a.cancelled = true),
      };
      anims.push(a);
      return a;
    },
    after(ms, cb) {
      const timer = { at: now + ms, cb };
      timers.push(timer);
      return () => void (timers = timers.filter((t) => t !== timer));
    },
    nextFrame(cb) {
      frames.push(cb);
      return () => void (frames = frames.filter((f) => f !== cb));
    },
    hold() {
      holds++;
      return () => void holds--;
    },
  };
  return {
    env,
    anims,
    live: () => anims.filter((a) => !a.cancelled),
    holds: () => holds,
    leftovers: () => timers.length + frames.length,
    frame() {
      const due = frames;
      frames = [];
      due.forEach((f) => f(now));
    },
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

function element() {
  return { style: {} as Record<string, string> } as unknown as HTMLElement;
}
const slide = (v: number) => ({ transform: `translateY(${v}px)` });
const px = (css: string | undefined) => Number(/\((.*)px\)/.exec(css ?? "")![1]);
/** Straight lines through points, as the browser joins them. */
function along(at: number[], values: number[], f: number): number {
  const i = Math.max(1, at.findIndex((o) => o >= f));
  const k = (f - at[i - 1]!) / (at[i]! - at[i - 1]!);
  return values[i - 1]! + k * (values[i]! - values[i - 1]!);
}
/** What the screen shows: the animation if there is one, else the style. */
function shown(el: HTMLElement, a: FakeAnim | undefined, now: number): number {
  if (!a || a.cancelled) return px(el.style.transform);
  let f = Math.min(1, Math.max(0, (now - (a.startTime as number)) / a.duration));
  if (a.easing !== "linear") {
    const stops = a.easing.slice(7, -1).split(", ").map((s) => s.split(" "));
    f = along(stops.map((s) => parseFloat(s[1]!) / 100), stops.map((s) => Number(s[0])), f);
  }
  return along(a.frames.offset, a.frames.transform!.map(px), f);
}

describe("motion", () => {
  test("set writes every track at once and does not animate", () => {
    const b = fakeBrowser();
    const m = createMotion(0, SPRING.sheet, b.env);
    const [one, two] = [element(), element()];
    m.track(one, slide);
    m.track(two, (v) => ({ opacity: v / 100 }));
    m.set(40);
    expect(one.style.transform).toBe("translateY(40px)");
    expect(two.style.opacity).toBe("0.4");
    expect(b.anims.length).toBe(0);
    expect(m.value()).toBe(40);
  });

  test("a release runs to the end, rests, and leaves nothing behind", async () => {
    const b = fakeBrowser();
    const m = createMotion(0, SPRING.sheet, b.env);
    const el = element();
    const rests: number[] = [];
    m.track(el, slide);
    m.onRest((v) => rests.push(v));
    const done = m.to(300);
    expect(m.moving()).toBe(true);
    expect(b.holds()).toBe(1);
    expect(el.style.willChange).toBe("transform");
    b.pass(2000); // no finish event at all: a hidden tab
    await done;
    expect(m.moving()).toBe(false);
    expect(rests).toEqual([300]);
    expect(el.style.transform).toBe("translateY(300px)");
    expect(el.style.willChange).toBe("");
    expect(b.live().length + b.holds()).toBe(0);
    b.frame();
    expect(b.leftovers()).toBe(0);
  });

  test("grabbing stops exactly where the screen is", async () => {
    const b = fakeBrowser();
    const m = createMotion(0, SPRING.sheet, b.env);
    const el = element();
    m.track(el, slide);
    const done = m.to(800);
    b.pass(90);
    const before = shown(el, b.anims[0], b.env.now());
    const v = m.grab();
    await done; // resolves on interruption
    expect(Math.abs(v - before)).toBeLessThan(0.5);
    expect(px(el.style.transform)).toBeCloseTo(v, 6);
    expect(b.live().length + b.holds()).toBe(0);
    expect(m.target()).toBe(v);
  });

  for (const canEase of [true, false]) {
    test(`the browser gets the same curve (${canEase ? "easing" : "keyframes only"})`, () => {
      const maps: ((v: number) => number)[] = [
        (v) => v,
        (v) => Math.min(v, 300), // a kink
        (v) => v * v * 0.001,
        (v) => 400 * Math.sin(v / 200),
      ];
      // Forward, a throw past the end, and one that returns to where it began.
      for (const [from, to, velocity] of [[0, 800, 0], [500, 0, -9000], [200, 200, 5000]] as const) {
        const b = fakeBrowser(false, canEase);
        const m = createMotion(from, SPRING.card, b.env);
        const els = maps.map((f) => {
          const el = element();
          m.track(el, (v) => ({ transform: `translateY(${f(v)}px)` }));
          return el;
        });
        void m.to(to, { velocity });
        const anims = [...b.anims];
        while (m.moving()) {
          els.forEach((el, i) => {
            const off = Math.abs(shown(el, anims[i], b.env.now()) - maps[i]!(m.value()));
            // Without easing a kink between two moments gets cut: a frame's share at 9000 px/s.
            expect(off).toBeLessThan(canEase || i === 0 ? 1.5 : 12);
          });
          b.pass(3);
        }
      }
    });
  }

  test("a new target mid-flight keeps position and speed", () => {
    const b = fakeBrowser();
    const m = createMotion(0, SPRING.sheet, b.env);
    const el = element();
    m.track(el, slide);
    void m.to(800);
    b.pass(80);
    const before = { x: m.value(), v: m.velocity() };
    const seen = shown(el, b.anims[0], b.env.now());
    expect(before.v).toBeGreaterThan(1000);
    void m.to(0);
    expect(m.value()).toBeCloseTo(before.x, 6);
    expect(m.velocity()).toBeCloseTo(before.v, 6);
    expect(Math.abs(shown(el, b.anims[1], b.env.now()) - seen)).toBeLessThan(0.5);
    // Carries on past the turning point before coming back.
    b.pass(10);
    expect(m.value()).toBeGreaterThan(before.x);
    expect(b.live().length).toBe(1);
    expect(b.holds()).toBe(1);
  });

  test("the finger's speed is used", () => {
    const b = fakeBrowser();
    const m = createMotion(100, SPRING.sheet, b.env);
    void m.to(0, { velocity: 2000 });
    b.pass(8);
    expect(m.value()).toBeCloseTo(springAt(100, 0, 2000, SPRING.sheet, 0.008).x, 9);
  });

  test("asking again for the same place does not restart", () => {
    const b = fakeBrowser();
    const m = createMotion(0, SPRING.sheet, b.env);
    m.track(element(), slide);
    const first = m.to(100);
    b.pass(50);
    expect(m.to(100)).toBe(first);
    expect(b.anims.length).toBe(1);
  });

  test("a track that joins late shares the clock and the samples", () => {
    const b = fakeBrowser();
    const m = createMotion(0, SPRING.sheet, b.env);
    const [one, two] = [element(), element()];
    m.track(one, slide);
    void m.to(500);
    b.pass(70);
    m.track(two, slide);
    const [a, c] = b.anims;
    expect(c!.startTime).toBe(a!.startTime);
    expect(c!.frames).toEqual(a!.frames);
    expect(two.style.willChange).toBe("transform");
  });

  test("nothing seen yet when the first frame is late: starts there instead", () => {
    const b = fakeBrowser();
    const m = createMotion(0, SPRING.sheet, b.env);
    m.track(element(), slide);
    void m.to(500);
    b.pass(200);
    b.frame();
    expect(b.env.now() - (b.anims[0]!.startTime as number)).toBe(8);
    expect(m.value()).toBeLessThan(20);
    b.pass(2000);
    expect(m.moving()).toBe(false);
  });

  test("reduced motion jumps, and still reports rest", async () => {
    const b = fakeBrowser(true);
    const m = createMotion(0, SPRING.sheet, b.env);
    const el = element();
    const rests: number[] = [];
    m.track(el, slide);
    m.onRest((v) => rests.push(v));
    const done = m.to(300);
    expect(el.style.transform).toBe("translateY(300px)");
    await done;
    expect(rests).toEqual([300]);
    expect(b.anims.length).toBe(0);
  });

  test("already there: rests without animating", async () => {
    const b = fakeBrowser();
    const m = createMotion(5, SPRING.sheet, b.env);
    let rests = 0;
    m.onRest(() => rests++);
    await m.to(5);
    expect(rests).toBe(1);
    expect(m.moving()).toBe(false);
  });

  test("constant properties are not animated", () => {
    const b = fakeBrowser();
    const m = createMotion(0, SPRING.sheet, b.env);
    m.track(element(), (v) => ({ transform: `translateY(${v}px)`, opacity: 1 }));
    m.track(element(), () => ({ opacity: 0.5 }));
    void m.to(100);
    expect(b.anims.length).toBe(1);
    expect(Object.keys(b.anims[0]!.frames).sort()).toEqual(["offset", "transform"]);
  });

  test("removing a track or disposing mid-flight lets go of everything", async () => {
    const b = fakeBrowser();
    const m = createMotion(0, SPRING.sheet, b.env);
    const [one, two] = [element(), element()];
    const stop = m.track(one, slide);
    m.track(two, slide);
    const done = m.to(400);
    b.pass(60);
    const v = m.value();
    stop();
    expect(px(one.style.transform)).toBeCloseTo(v, 6);
    expect(one.style.willChange).toBe("");
    expect(b.live().length).toBe(1);
    m.dispose();
    await done;
    expect(b.live().length + b.holds() + b.leftovers()).toBe(0);
    expect(two.style.willChange).toBe("");
  });

  test("a finger that is never released gives its layers back", () => {
    const b = fakeBrowser();
    const m = createMotion(0, SPRING.sheet, b.env);
    const el = element();
    m.track(el, slide);
    m.set(1); // a single jump is no movement
    expect(el.style.willChange ?? "").toBe("");
    b.pass(500);
    m.grab();
    for (let i = 0; i < 100; i++) {
      b.pass(16);
      m.set(i);
    }
    expect(el.style.willChange).toBe("transform");
    b.pass(1100);
    expect(el.style.willChange).toBe("");
    expect(b.leftovers()).toBe(0);
  });

  test("two motions on one element keep each other's layer", () => {
    const b = fakeBrowser();
    const el = element();
    const m = createMotion(0, SPRING.sheet, b.env);
    const n = createMotion(0, SPRING.sheet, b.env);
    m.track(el, slide);
    n.track(el, (v) => ({ opacity: v }));
    void m.to(100);
    void n.to(1);
    m.set(3);
    m.dispose();
    expect(el.style.willChange).toBe("opacity");
    b.pass(2000);
    expect(el.style.willChange).toBe("");
  });

  test("a rest listener may start the next movement, or throw", () => {
    const b = fakeBrowser();
    const m = createMotion(0, SPRING.sheet, b.env);
    const quiet = console.error;
    console.error = () => {};
    m.onRest(() => {
      throw new Error("listener");
    });
    m.onRest((v) => void (v === 10 && m.to(0)));
    void m.to(10);
    b.pass(1000);
    expect(m.target()).toBe(0);
    b.pass(2000);
    console.error = quiet;
    expect(m.value()).toBe(0);
    expect(b.holds()).toBe(0);
  });

  test("a track that throws cannot keep the gate shut", () => {
    const b = fakeBrowser();
    const m = createMotion(0, SPRING.sheet, b.env);
    let broken = false;
    m.track(element(), (v) => {
      if (broken) throw new Error("track");
      return slide(v);
    });
    broken = true;
    expect(() => m.to(100)).toThrow("track");
    expect(() => b.pass(2000)).toThrow("track");
    expect(b.holds()).toBe(0);
    expect(m.moving()).toBe(false);
  });
});

describe("refresh", () => {
  test("at rest it writes again; under way it runs on with new keyframes", () => {
    const b = fakeBrowser();
    const m = createMotion(0, SPRING.sheet, b.env);
    const el = { style: {} as Record<string, string> } as unknown as HTMLElement;
    let size = 10;
    m.track(el, (v) => ({ transform: `translateY(${v - size}px)` }));
    size = 20;
    m.refresh();
    expect(el.style.transform).toBe("translateY(-20px)");
    void m.to(100);
    b.pass(50);
    const [at, old] = [m.value(), b.live()[0]!];
    size = 30;
    m.refresh();
    expect(m.value()).toBe(at);
    expect(old.cancelled).toBe(true);
    expect(b.live().length).toBe(1);
    expect(b.live()[0]!.startTime).toBe(old.startTime);
    expect(b.live()[0]!.frames.transform![0]).toBe("translateY(-30px)");
    expect(el.style.transform).toBe("translateY(70px)");
    m.dispose();
  });
});
