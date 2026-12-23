// The gesture host on a pretend map: pointer events in, planner calls out.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Map as MLMap } from "maplibre-gl";
import { createRoot, createSignal } from "solid-js";
import { attachMarkDrop } from "../../../../../frontend/src/features/marks/longPress";
import type { PlannerCtx } from "../ctx";
import type { Place, PlanLeg, PlanStop } from "../types";
import { createPlannerUi } from "../ui";
import { attachGestures } from "./gestures";
import { HOLD_MS } from "./press";
import { fromScreen, toGeo, toScreen, toWorld, viewOf } from "./world";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let undo: (() => void)[] = [];
const g = globalThis as unknown as Record<string, unknown>;
let win: EventTarget;

beforeEach(() => {
  win = new EventTarget();
  for (const k of ["addEventListener", "removeEventListener"] as const) {
    const was = g[k];
    g[k] = (win[k] as (...a: unknown[]) => void).bind(win);
    undo.push(() => (g[k] = was));
  }
});
afterEach(() => {
  undo.reverse().forEach((f) => f());
  undo = [];
});

function setup(open = true) {
  const calls: string[] = [];
  const style = { cursor: "" };
  const box = Object.assign(new EventTarget(), { getBoundingClientRect: () => ({ left: 0, top: 0 }) });
  const canvas = Object.assign(new EventTarget(), { style });
  const listeners = new Map<string, Set<(e: unknown) => void>>();
  const center = { lng: 11, lat: 54 };
  const map = {
    pan: true,
    dragPan: { enable: () => (map.pan = true), disable: () => (map.pan = false) },
    getCanvas: () => canvas,
    getCanvasContainer: () => box,
    getZoom: () => 10,
    getCenter: () => center,
    project: () => ({ x: 400, y: 300 }),
    unproject: ([x, y]: [number, number]) => toGeo(fromScreen(viewOf(map as unknown as MLMap), { x, y })),
    on: (t: string, f: (e: unknown) => void) => void listeners.set(t, (listeners.get(t) ?? new Set()).add(f)),
    off: (t: string, f: (e: unknown) => void) => void listeners.get(t)?.delete(f),
  };
  const v = viewOf(map as unknown as MLMap);
  const geo = (x: number, y: number) => toGeo(fromScreen(v, { x, y }));
  const px = (p: { lng: number; lat: number }) => {
    const s = toScreen(v, toWorld(p));
    return `${Math.round(s.x)},${Math.round(s.y)}`;
  };
  const stop = (id: string, x: number, y: number, boat = false): PlanStop => ({ ...geo(x, y), id, name: id, boat, quiet: false, stayMin: 0 });
  const stops = [stop("a", 100, 300, true), stop("b", 700, 300)];
  const points = [geo(100, 300), geo(700, 300)];
  const legs: PlanLeg[] = [{ mode: "auto", state: "ok", ways: [{ points, nm: 1, approximate: [], checkManually: [] }], chosen: 0, points, nm: 1, approximate: [false], checkManually: [] }];
  const [isOpen, setOpen] = createSignal(open);
  const ui = createPlannerUi();
  ui.openRoute();
  const name = (p?: Place) => (p ? `${px(p)}${p.boat ? " boat" : ""}` : "");
  const planner = {
    open: isOpen,
    session: () => ({ kind: "plan" }),
    stops: () => stops,
    legs: () => legs,
    boatAt: () => geo(100, 300),
    timeline: () => null,
    depthAt: async () => 4.2,
    chooseWay: () => calls.push("way"),
    setRoute: () => calls.push("setRoute"),
    addStop: (p: Place, i: number | undefined, o?: object) => (calls.push(`add ${px(p)} ${i} ${JSON.stringify(o ?? {})}`), "n"),
    beginDrag: (t: object) => {
      calls.push(`begin ${"stop" in t ? t.stop : "leg"}`);
      return {
        stopId: "x",
        move: (p: Place) => calls.push(`move ${px(p)}`),
        end: (p?: Place) => calls.push(`end ${name(p)}`),
        cancel: () => calls.push("cancel"),
      };
    },
  };
  const ctx = {
    planner,
    ui,
    places: { nameAt: async () => "Rødvig", remember: () => {} },
    device: () => "phone",
  } as unknown as PlannerCtx;
  const quiet = new Proxy({}, { get: () => () => {} });
  const aim = { active: () => false, stop: () => {}, to: () => calls.push("aim") };
  const marks: string[] = [];
  createRoot((dispose) => {
    attachGestures(map as unknown as MLMap, ctx, {
      live: quiet as never,
      aim: aim as never,
      camera: { keep: () => calls.push("keep") },
      setOver: () => {},
    });
    // The marks feature beside it, as in the app: free while no mode is on.
    const off = attachMarkDrop(map as unknown as MLMap, (p) => marks.push(px(p)), () => !isOpen());
    undo.push(off, dispose);
  });
  const send = (type: string, x: number, y: number, o: { id?: number; mouse?: boolean; buttons?: number; button?: number } = {}) => {
    const e = Object.assign(new Event(type, { cancelable: true }), {
      clientX: x,
      clientY: y,
      pointerId: o.id ?? 1,
      pointerType: o.mouse ? "mouse" : "touch",
      button: o.button ?? 0,
      buttons: o.buttons ?? 0,
    });
    Object.defineProperty(e, "target", { value: canvas });
    if (type === "pointerdown" || type === "contextmenu" || (type === "pointermove" && o.mouse)) box.dispatchEvent(e);
    if (type !== "pointerdown") win.dispatchEvent(e);
    return e;
  };
  const touches = (type: string, x: number, y: number) =>
    box.dispatchEvent(Object.assign(new Event(type), { touches: type === "touchend" ? [] : [{ clientX: x, clientY: y }] }));
  return { calls, map, ui, send, touches, marks, setOpen, style };
}

describe("hands on the chart", () => {
  for (const mouse of [false, true])
    test(`a stop comes along with the ${mouse ? "mouse" : "finger"}`, () => {
      const h = setup();
      h.send("pointerdown", 700, 300, { mouse });
      expect(h.map.pan).toBe(false);
      h.send("pointermove", 710, 320, { mouse, buttons: 1 });
      h.send("pointermove", 750, 380, { mouse, buttons: 1 });
      h.send("pointerup", 750, 380, { mouse });
      expect(h.calls).toEqual(["begin b", "move 710,320", "move 750,380", "end 750,380"]);
      expect(h.map.pan).toBe(true);
    });

  test("the line is pulled anywhere", () => {
    const h = setup();
    h.send("pointerdown", 400, 306);
    h.send("pointermove", 400, 340);
    h.send("pointerup", 400, 340);
    expect(h.calls).toEqual(["begin leg", "move 400,340", "end 400,340"]);
  });

  test("the start leaves the boat, and dropped on it is the boat again", () => {
    const h = setup();
    h.send("pointerdown", 100, 300);
    h.send("pointermove", 160, 300);
    h.send("pointermove", 105, 302);
    h.send("pointerup", 105, 302);
    expect(h.calls.at(-1)).toBe("end 100,300 boat");
  });

  test("a second finger cancels, the pinch drags nothing", () => {
    const h = setup();
    h.send("pointerdown", 700, 300);
    h.send("pointermove", 720, 300);
    h.send("pointerdown", 300, 100, { id: 2 });
    h.send("pointermove", 740, 300);
    h.send("pointerup", 740, 300);
    h.send("pointerup", 300, 100, { id: 2 });
    expect(h.calls).toEqual(["begin b", "move 720,300", "cancel"]);
    expect(h.map.pan).toBe(true);
    // And the next single finger works again.
    h.send("pointerdown", 700, 300, { id: 3 });
    expect(h.map.pan).toBe(false);
  });

  test("Esc and a lost touch cancel; closing the planner too", () => {
    const h = setup();
    const grab = (id: number) => {
      h.calls.length = 0;
      h.send("pointerdown", 700, 300, { id });
      h.send("pointermove", 720, 300, { id });
    };
    grab(1);
    win.dispatchEvent(Object.assign(new Event("keydown", { cancelable: true }), { key: "Escape" }));
    expect(h.calls.at(-1)).toBe("cancel");
    h.send("pointerup", 720, 300);
    grab(2);
    h.send("pointercancel", 720, 300, { id: 2 });
    expect(h.calls.at(-1)).toBe("cancel");
    grab(3);
    h.setOpen(false);
    expect(h.calls.at(-1)).toBe("cancel");
    expect(h.map.pan).toBe(true);
  });

  test("taps select; a tap on the water lets go", () => {
    const h = setup();
    const tap = (x: number, y: number) => (h.send("pointerdown", x, y), h.send("pointerup", x, y));
    tap(700, 300);
    expect(h.ui.selection()).toEqual({ stop: "b" });
    tap(400, 300);
    expect(h.ui.selection()).toMatchObject({ leg: 0 });
    tap(400, 500);
    expect(h.ui.selection()).toBeNull();
    expect(h.calls).toEqual([]);
  });

  test("by hand every tap on the water is a straight leg", () => {
    const h = setup();
    h.ui.setByHand(true);
    h.send("pointerdown", 400, 500);
    h.send("pointerup", 400, 500);
    expect(h.calls).toEqual(['add 400,500 undefined {"quiet":true,"mode":"straight"}']);
  });

  test("with a route a hold only offers the point, with its name and depth", async () => {
    const h = setup();
    h.send("pointerdown", 400, 500);
    await sleep(HOLD_MS + 60);
    h.send("pointermove", 460, 520);
    h.send("pointerup", 460, 520);
    expect(h.calls).toEqual([]);
    expect(h.ui.selection()).toMatchObject({ point: { name: "Rødvig" }, depth: "4.2 m deep" });
    expect(h.marks).toEqual([]);
  });

  test("in Where to? a hold picks and follows the finger, one change when let go", async () => {
    const h = setup();
    h.ui.openSearch({ kind: "to" });
    h.send("pointerdown", 400, 500);
    await sleep(HOLD_MS + 60);
    h.send("pointermove", 460, 520);
    expect(h.calls).toEqual(["aim", "aim"]);
    h.send("pointerup", 460, 520);
    expect(h.calls).toEqual(["aim", "aim", "keep", "setRoute"]);
  });

  test("right click: where and on what, for the menu; the next press closes it", async () => {
    const h = setup();
    expect(h.send("contextmenu", 400, 302, { mouse: true, button: 2 }).defaultPrevented).toBe(true);
    expect(h.ui.menu()).toMatchObject({ x: 400, y: 302, hit: { leg: 0 } });
    await sleep(1);
    expect(h.ui.menu()?.at.name).toBe("Rødvig");
    h.send("pointerdown", 400, 500, { mouse: true });
    expect(h.ui.menu()).toBeNull();
  });
});

describe("with the planner closed", () => {
  test("a hold drops a mark as ever: no route, no planner", async () => {
    const h = setup(false);
    h.send("pointerdown", 400, 500);
    h.touches("touchstart", 400, 500);
    await sleep(700);
    h.touches("touchend", 400, 500);
    h.send("pointerup", 400, 500);
    expect(h.marks).toEqual(["400,500"]);
    expect(h.calls).toEqual([]);
    expect(h.ui.selection()).toBeNull();
    expect(h.map.pan).toBe(true);
  });
  test("a press on where a stop would be is the chart's", () => {
    const h = setup(false);
    h.send("pointerdown", 700, 300);
    h.send("pointermove", 760, 300);
    h.send("pointerup", 760, 300);
    expect(h.calls).toEqual([]);
    expect(h.map.pan).toBe(true);
  });
});
