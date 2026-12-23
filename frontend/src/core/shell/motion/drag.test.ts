import { afterEach, describe, expect, test } from "bun:test";
import { motionBusy } from "./busy";
import {
  bindDrag,
  decideDrag,
  longPress,
  project,
  touchActionFor,
  withoutSlop,
  type DragConfig,
  type DragInfo,
} from "./drag";

const room = (r: Partial<Record<"up" | "down" | "left" | "right", number>>) => ({
  up: 0,
  down: 0,
  left: 0,
  right: 0,
  ...r,
});

describe("decideDrag", () => {
  const base = { slop: 8, room: null } as const;
  test("waits inside the slop, takes its own axis, leaves the other", () => {
    expect(decideDrag({ ...base, axis: "y", dx: 3, dy: 7 })).toBe("wait");
    expect(decideDrag({ ...base, axis: "y", dx: 3, dy: 9 })).toBe("take");
    expect(decideDrag({ ...base, axis: "y", dx: 12, dy: 9 })).toBe("leave");
    expect(decideDrag({ ...base, axis: "x", dx: -12, dy: 9 })).toBe("take");
    expect(decideDrag({ ...base, axis: "both", dx: 6, dy: 6 })).toBe("take");
  });

  test("scrolling content goes first, until it has nowhere left to go", () => {
    const pull = { ...base, axis: "y", dx: 0, dy: 20 } as const;
    expect(decideDrag({ ...pull, room: room({ up: 50 }) })).toBe("leave");
    expect(decideDrag({ ...pull, room: room({ down: 50 }) })).toBe("take");
    expect(decideDrag({ ...pull, dy: -20, room: room({ down: 50 }) })).toBe("leave");
    expect(decideDrag({ ...pull, dy: -20, room: room({ down: 0.6 }) })).toBe("take");
    const swipe = { ...base, axis: "x", dx: -20, dy: 0 } as const;
    expect(decideDrag({ ...swipe, room: room({ right: 9 }) })).toBe("leave");
    expect(decideDrag({ ...swipe, room: room({ left: 9 }) })).toBe("take");
  });
});

test("withoutSlop keeps the direction and only what is beyond", () => {
  expect(withoutSlop(0, 20, 8)).toEqual({ dx: 0, dy: 12 });
  expect(withoutSlop(-3, 0, 8)).toEqual({ dx: 0, dy: 0 });
});

test("project", () => {
  expect(project(100, 1000)).toBe(220);
  expect(project(100, -500, 200)).toBe(0);
});

test("touch-action leaves the other axis, or both around scrolling content", () => {
  expect(touchActionFor("x", false)).toBe("pan-y");
  expect(touchActionFor("y", false)).toBe("pan-x");
  expect(touchActionFor("both", false)).toBe("none");
  expect(touchActionFor("y", true)).toBe("pan-x pan-y");
});

/** Enough of a page for the wiring: real events, no layout. */
function page() {
  const win = new EventTarget() as unknown as Window & { document: { hidden: boolean } };
  (win as { document: unknown }).document = { hidden: false };
  const make = (extra: object = {}) => {
    const el = new EventTarget() as unknown as HTMLElement;
    return Object.assign(el, {
      style: {},
      isConnected: true,
      ownerDocument: { defaultView: win },
      captured: false,
      setPointerCapture() {
        (el as unknown as { captured: boolean }).captured = true;
      },
      hasPointerCapture: () => false,
      releasePointerCapture() {},
      ...extra,
    }) as unknown as HTMLElement;
  };
  let clock = 0;
  const event = (type: string, x: number, y: number, more: object = {}): PointerEvent => {
    const e = new Event(type, { cancelable: true });
    const fields = {
      pointerId: 1, pointerType: "touch", isPrimary: true, button: 0, buttons: 1,
      clientX: x, clientY: y, timeStamp: clock, detail: 1, ...more,
    };
    for (const [k, value] of Object.entries(fields)) {
      Object.defineProperty(e, k, { value, configurable: true });
    }
    return e as unknown as PointerEvent;
  };
  return {
    win,
    make,
    event,
    tick: (ms: number) => void (clock += ms),
    /** Press on `els`, innermost first, as bubbling would. */
    down(els: HTMLElement[], x: number, y: number, more?: object) {
      const e = event("pointerdown", x, y, more);
      win.dispatchEvent(e);
      for (const el of els) el.dispatchEvent(event("pointerdown", x, y, more));
    },
    send(type: string, x: number, y: number, more?: object) {
      const e = event(type, x, y, more);
      win.dispatchEvent(e);
      return e;
    },
  };
}

function recorder(cfg: Partial<DragConfig> = {}) {
  const log: string[] = [];
  const infos: DragInfo[] = [];
  const full: DragConfig = {
    axis: "y",
    onStart: () => void log.push("start"),
    onMove: (d) => void infos.push(d),
    onEnd: (d) => void (log.push("end"), infos.push(d)),
    onCancel: () => void log.push("cancel"),
    onTap: () => void log.push("tap"),
    ...cfg,
  };
  return { log, infos, cfg: full };
}

describe("bindDrag", () => {
  const unbind: (() => void)[] = [];
  afterEach(() => {
    unbind.splice(0).forEach((f) => f());
    expect(motionBusy()).toBe(false); // no path may leave the gate shut
  });
  const setup = (cfg?: Partial<DragConfig>) => {
    const p = page();
    const el = p.make();
    const r = recorder(cfg);
    unbind.push(bindDrag(el, r.cfg));
    return { ...p, el, ...r };
  };

  test("drag: starts without a jump, reports speed, ends once, swallows its click", () => {
    const t = setup();
    t.down([t.el], 0, 100);
    t.tick(8);
    t.send("pointermove", 0, 104);
    expect(t.log).toEqual([]);
    for (let y = 112; y <= 200; y += 8) {
      t.tick(8);
      t.send("pointermove", 0, y);
    }
    expect(motionBusy()).toBe(true);
    expect(t.infos[0]!.dy).toBe(4);
    t.send("pointerup", 0, 200);
    t.send("pointercancel", 0, 200);
    expect(t.log).toEqual(["start", "end"]);
    expect(t.infos.at(-1)!.dy).toBe(92);
    expect(t.infos.at(-1)!.vy).toBeCloseTo(1000, -1);
    expect(t.send("click", 0, 200).defaultPrevented).toBe(true);
    expect(t.send("click", 0, 200).defaultPrevented).toBe(false);
  });

  test("lifting off a little after the last move does not brake the throw", () => {
    const t = setup();
    t.down([t.el], 0, 0);
    for (let y = 40; y <= 80; y += 40) {
      t.tick(60);
      t.send("pointermove", 0, y);
    }
    t.tick(35);
    t.send("pointerup", 0, 80);
    expect(t.infos.at(-1)!.vy).toBeGreaterThan(600);
  });

  test("a finger that stops before letting go throws nothing", () => {
    const t = setup();
    t.down([t.el], 0, 0);
    for (let y = 20; y <= 100; y += 20) {
      t.tick(8);
      t.send("pointermove", 0, y);
    }
    t.tick(400);
    t.send("pointerup", 0, 100);
    expect(t.infos.at(-1)!.vy).toBe(0);
  });

  test("a tap stays a tap and keeps its click", () => {
    const t = setup();
    t.down([t.el], 0, 0);
    t.send("pointermove", 2, 3);
    t.send("pointerup", 2, 3);
    expect(t.log).toEqual(["tap"]);
    expect(t.send("click", 2, 3).defaultPrevented).toBe(false);
  });

  test("browser scroll, second finger, removed element, hidden page, unbind", () => {
    const ways: ((t: ReturnType<typeof setup>) => void)[] = [
      (t) => t.send("pointercancel", 0, 40),
      (t) => t.send("pointerdown", 90, 90, { pointerId: 2, isPrimary: false }),
      (t) => {
        (t.el as { isConnected: boolean }).isConnected = false;
        t.send("lostpointercapture", 0, 0);
      },
      (t) => {
        (t.win as { document: { hidden: boolean } }).document.hidden = true;
        t.send("visibilitychange", 0, 0);
      },
      () => unbind.pop()!(),
    ];
    for (const way of ways) {
      const t = setup();
      t.down([t.el], 0, 0);
      t.send("pointermove", 0, 40);
      way(t);
      t.send("pointermove", 0, 80);
      t.send("pointerup", 0, 80);
      expect(t.log).toEqual(["start", "cancel"]);
      expect(motionBusy()).toBe(false);
    }
  });

  test("an element that vanishes under a still finger lets go by itself", async () => {
    const t = setup();
    t.down([t.el], 0, 0);
    t.send("pointermove", 0, 40);
    (t.el as { isConnected: boolean }).isConnected = false;
    await Bun.sleep(260);
    expect(t.log).toEqual(["start", "cancel"]);
    expect(motionBusy()).toBe(false);
  });

  test("without onCancel the drag still ends, with no speed", () => {
    const t = setup({ onCancel: undefined });
    t.down([t.el], 0, 0);
    t.tick(8);
    t.send("pointermove", 0, 40);
    t.send("pointercancel", 0, 0);
    expect(t.log).toEqual(["start", "end"]);
    expect(t.infos.at(-1)).toMatchObject({ vx: 0, vy: 0, dy: 32 });
  });

  test("a throwing handler does not leave the gate shut", () => {
    const t = setup({
      onEnd: () => {
        throw new Error("handler");
      },
    });
    // Called directly: EventTarget would swallow the error and fail the run.
    let up = (_e: PointerEvent): void => {};
    const add = t.win.addEventListener.bind(t.win);
    t.win.addEventListener = ((type: string, fn: EventListener, o: boolean) => {
      if (type === "pointerup") up = fn as unknown as typeof up;
      add(type, fn, o);
    }) as typeof t.win.addEventListener;
    t.down([t.el], 0, 0);
    t.send("pointermove", 0, 40);
    expect(() => up(t.event("pointerup", 0, 40))).toThrow("handler");
    expect(motionBusy()).toBe(false);
  });

  test("something moving is caught on press, and letting go is not a tap", () => {
    const t = setup({ moving: () => true });
    t.down([t.el], 0, 50);
    expect(t.log).toEqual(["start"]);
    t.send("pointermove", 0, 51);
    expect(t.infos.at(-1)!.dy).toBe(1);
    t.send("pointerup", 0, 51);
    expect(t.log).toEqual(["start", "end"]);
    expect(t.send("click", 0, 51).defaultPrevented).toBe(true);
  });

  test("mouse: small slop, right button and touchOnly ignored, lost release noticed", () => {
    const mouse = { pointerType: "mouse" };
    const t = setup();
    t.down([t.el], 0, 0, { ...mouse, button: 2 });
    t.send("pointermove", 0, 50, mouse);
    expect(t.log).toEqual([]);
    t.down([t.el], 0, 0, mouse);
    t.send("pointermove", 0, 5, mouse);
    expect(t.log).toEqual(["start"]);
    t.send("pointermove", 0, 9, { ...mouse, buttons: 0 });
    expect(t.log).toEqual(["start", "cancel"]);

    const only = setup({ touchOnly: true });
    only.down([only.el], 0, 0, mouse);
    only.send("pointermove", 0, 50, mouse);
    expect(only.log).toEqual([]);
  });

  test("canStart and filter can refuse", () => {
    const t = setup({ canStart: ({ dy }) => dy < 0 });
    t.down([t.el], 0, 0);
    t.send("pointermove", 0, 20);
    t.send("pointermove", 0, -60);
    t.send("pointerup", 0, -60);
    expect(t.log).toEqual([]);
    const f = setup({ filter: () => false });
    f.down([f.el], 0, 0);
    f.send("pointerup", 0, 0);
    expect(f.log).toEqual([]);
  });

  test("nested: the inner one wins on the same axis, each keeps its own", () => {
    for (const [dx, dy, want] of [
      [0, 40, "inner"],
      [40, 0, "outer"],
    ] as const) {
      const p = page();
      const log: string[] = [];
      const [inner, outer] = [p.make(), p.make()];
      const cfg = (name: string, axis: "y" | "both") =>
        recorder({ axis, onStart: () => void log.push(name) }).cfg;
      unbind.push(bindDrag(inner, cfg("inner", "y")), bindDrag(outer, cfg("outer", "both")));
      p.down([inner, outer], 0, 0);
      p.send("pointermove", dx, dy);
      p.send("pointermove", dx * 2, dy * 2);
      p.send("pointerup", dx * 2, dy * 2);
      expect(log).toEqual([want]);
    }
  });

  test("long press uses up the tap but may go on as a drag", async () => {
    const t = setup();
    let held = 0;
    unbind.push(longPress(t.el, 10, () => held++));
    t.down([t.el], 0, 0);
    await Bun.sleep(25);
    expect(held).toBe(1);
    t.send("pointerup", 0, 0);
    expect(t.log).toEqual([]);
    expect(t.send("click", 0, 0).defaultPrevented).toBe(true);
    await Bun.sleep(5);

    t.down([t.el], 0, 0);
    await Bun.sleep(25);
    t.send("pointermove", 0, 30);
    t.send("pointerup", 0, 30);
    expect(held).toBe(2);
    expect(t.log).toEqual(["start", "end"]);
    await Bun.sleep(5);

    t.down([t.el], 0, 0);
    t.send("pointermove", 0, 30);
    await Bun.sleep(25);
    expect(held).toBe(2); // moved away in time
    t.send("pointerup", 0, 30);
  });
});
