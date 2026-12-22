// The chart is slid as a picture while dragged, and drawn normally otherwise.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { slidingPicture } from "./slidingPicture";

class LngLat {
  constructor(readonly lng: number, readonly lat: number) {}
}
class Camera {
  zoom = 10;
  bearing = 0;
  pitch = 0;
  center = new LngLat(10, 55);
  width = 400;
  height = 800;
  clone() {
    return Object.assign(new Camera(), this);
  }
  resize(w: number, h: number) {
    this.width = w;
    this.height = h;
  }
  setCenter(c: LngLat) {
    this.center = c;
  }
}

function setUp(opts: { custom?: { drawsStill?: boolean } } = {}) {
  const calls: string[] = [];
  const gl = new Proxy({ FRAMEBUFFER_COMPLETE: 1, checkFramebufferStatus: () => 1, getParameter: () => 8192 } as Record<string, unknown>, {
    get: (own, name: string) => own[name] ?? (/^[A-Z_0-9]+$/.test(name) ? name : () => (calls.push(name), {})),
  });
  const layer = (type: string, more = {}) => ({ type, isHidden: () => false, ...more });
  const layers: Record<string, ReturnType<typeof layer>> = { a: layer("background"), b: layer("background"), c: layer("background") };
  if (opts.custom) layers.own = layer("custom", { implementation: opts.custom });
  const chart: { layers: string[]; width: number; to: unknown }[] = [];
  let target: unknown = null;
  const bindFramebuffer = Object.create({ set: (fb: unknown) => void (target = fb) }) as { set(fb: unknown): void };
  const transform = new Camera();
  const style = {
    _loaded: true,
    _order: Object.keys(layers),
    _layers: layers,
    tileManagers: {},
    placement: { commitTime: 0 },
    pauseablePlacement: { isDone: () => true },
    _updateSources: (t: Camera) => void calls.push(`sources ${t.width}`),
    _updatePlacement: (t: Camera) => (calls.push(`labels ${t.width}`), false),
  };
  const painter = {
    context: { gl, setDirty() {}, clear() {}, bindFramebuffer },
    transform,
    width: 400,
    height: 800,
    pixelRatio: 1,
    setBaseState() {},
    render(st: typeof style) {
      bindFramebuffer.set(null); // "to the screen"
      chart.push({ layers: st._order, width: painter.width, to: target });
    },
  };
  const on: Record<string, (() => void)[]> = {};
  const state = { zooming: false };
  const map = {
    transform,
    painter,
    style,
    on: (e: string, f: () => void) => (on[e] ??= []).push(f),
    once: () => {},
    off: (e: string, f: () => void) => (on[e] = (on[e] ?? []).filter((x) => x !== f)),
    isZooming: () => state.zooming,
    isRotating: () => false,
    isMoving: () => true,
    triggerRepaint() {},
    _update: () => void calls.push("update"),
  };
  const undo = slidingPicture(map as never);
  const frame = () => {
    calls.length = chart.length = 0;
    style._updateSources(transform);
    style._updatePlacement(transform);
    painter.render(style);
    return { chart: [...chart], slid: calls.includes("drawArrays"), calls: [...calls] };
  };
  return { map, style, painter, transform, state, frame, undo, fire: (e: string) => (on[e] ?? []).forEach((f) => f()) };
}

describe("slidingPicture", () => {
  const was = globalThis.document;
  beforeEach(() => void ((globalThis as { document: unknown }).document ??= { visibilityState: "visible" }));
  afterEach(() => void ((globalThis as { document: unknown }).document = was));

  test("a chart not being dragged is drawn as ever", () => {
    const { frame } = setUp();
    const f = frame();
    expect(f.slid).toBe(false);
    expect(f.chart).toEqual([{ layers: ["a", "b", "c"], width: 400, to: null }]);
    expect(f.calls).toEqual(["sources 400", "labels 400"]);
  });

  test("dragged: the first frame draws it and makes a picture, the next ones slide", () => {
    const { frame, fire, painter, map, transform } = setUp();
    fire("dragstart");
    const first = frame();
    expect(first.chart[0]).toEqual({ layers: ["a", "b", "c"], width: 400, to: null });
    // The picture: larger than the screen, off screen, every layer once.
    const picture = first.chart.slice(1);
    expect(picture.flatMap((c) => c.layers)).toEqual(["a", "b", "c"]);
    expect(picture.every((c) => c.width === 800 && c.to !== null)).toBe(true);
    transform.center = new LngLat(10.01, 55);
    const second = frame();
    expect(second.slid).toBe(true);
    expect(second.chart.every((c) => c.to !== null)).toBe(true);
    expect([painter.width, map.transform === transform, painter.transform === transform]).toEqual([400, true, true]);
  });

  test("dragged off the picture: drawn, not a hole", () => {
    const { frame, fire, transform } = setUp();
    fire("dragstart");
    frame();
    transform.center = new LngLat(14, 55);
    const f = frame();
    expect(f.slid).toBe(false);
    expect(f.chart[0]).toMatchObject({ width: 400, to: null });
  });

  test("at rest again, and when it starts to zoom, MapLibre has everything back", () => {
    for (const end of ["rest", "zoom"]) {
      const { frame, fire, state } = setUp();
      fire("dragstart");
      frame();
      if (end === "rest") fire("moveend");
      else state.zooming = true;
      const f = frame();
      expect(f.slid).toBe(false);
      expect(f.chart).toEqual([{ layers: ["a", "b", "c"], width: 400, to: null }]);
      expect(f.calls.filter((c) => c === "sources 400")).toHaveLength(1);
    }
  });

  test("a layer that may be animated is never frozen into a picture", () => {
    for (const [custom, slides] of [[{}, false], [{ drawsStill: true }, true]] as const) {
      const { frame, fire } = setUp({ custom });
      fire("dragstart");
      frame();
      expect(frame().slid).toBe(slides);
    }
  });

  test("undo, and a map without the internals", () => {
    const { painter, undo } = setUp();
    const wrapped = painter.render;
    undo();
    expect(painter.render).not.toBe(wrapped);
    expect(() => slidingPicture({ on() {} } as never)()).not.toThrow();
  });

  test("MapLibre still has the internals this relies on", () => {
    const code = readFileSync(new URL("../../../node_modules/maplibre-gl/dist/maplibre-gl.js", import.meta.url), "utf8");
    for (const name of ["_updateSources(", "_updatePlacement(", "pauseablePlacement", "commitTime", "bindFramebuffer.set(null)", "setBaseState(", "setDirty(", "unbindVAO(", "_order", "dragstart"]) {
      expect(code.includes(name) ? name : `${name} is gone`).toBe(name);
    }
  });
});
