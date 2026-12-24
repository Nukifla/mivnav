// The pieces behind docs/architecture/smooth-map.md: what to load ahead, what
// stands in for a missing tile, which overlay tiles exist at all.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { calmPlacement } from "./calmPlacement";
import { paceMessages } from "./paceMessages";
import { mergeShaders } from "./shaderWarm";
import { layersWithContent, skipEmptyLayers } from "./skipEmptyLayers";
import { extentOf, sparseGeojson, touches } from "./sparseGeojson";
import { premultiply, SpreadUpload, type UploadTile } from "./spreadUpload";
import { loadTilesAhead } from "./tileAhead";
import { isStill, planTiles, tilesIn, type View } from "./tilePlan";

const still = { vx: 0, vy: 0, vz: 0 };
/** A 2 × 2-tile view at zoom 10, centred on a tile corner. */
const n = 2 ** 10;
const view: View = { x0: 499.2 / n, x1: 500.8 / n, y0: 299.2 / n, y1: 300.8 / n, zoom: 10.2 };

describe("planTiles", () => {
  test("tilesIn lists every touched tile, centre first, none off the poles", () => {
    expect(tilesIn({ x0: 0.1, x1: 0.9, y0: -1, y1: 2 }, 1)).toHaveLength(4);
    expect(tilesIn({ x0: 2.1 / 8, x1: 4.9 / 8, y0: 3.1 / 8, y1: 3.9 / 8 }, 3)[0]).toEqual({ z: 3, x: 3, y: 3 });
  });

  test("still: coarse tiles first, then around the view, then out and in", () => {
    const plan = planTiles(view, still, 2, 16);
    expect(plan[0].z).toBe(8);
    const order = [...new Set(plan.map((t) => t.z))];
    expect(order).toEqual([8, 10, 9, 11, 6]);
    expect(plan.some((t) => t.z === 10 && t.x === 498)).toBe(true); // beyond the view
    expect(plan.length).toBeLessThan(60); // it is the boat's Pi that renders them
  });

  test("moving: the ground ahead, not behind", () => {
    const xs = planTiles(view, { vx: 3 / n, vy: 0, vz: 0 }, 2, 16).filter((t) => t.z === 10).map((t) => t.x);
    expect(Math.max(...xs)).toBe(502);
    expect(Math.min(...xs)).toBeGreaterThanOrEqual(499);
  });

  test("zooming in: the finer level, inside the view", () => {
    const plan = planTiles(view, { vx: 0, vy: 0, vz: 2 }, 2, 16);
    expect(plan.some((t) => t.z === 11)).toBe(true);
    expect(plan.filter((t) => t.z === 11).every((t) => t.x >= 998 && t.x <= 1001)).toBe(true);
  });

  test("stays within the source's zooms", () => {
    const zs = planTiles({ ...view, zoom: 17 }, still, 12, 16).map((t) => t.z);
    expect(Math.min(...zs)).toBeGreaterThanOrEqual(12);
    expect(Math.max(...zs)).toBe(16);
  });

  test("a boat being followed counts as still", () => {
    expect(isStill(view, { vx: 20 / (512 * n), vy: 0, vz: 0 })).toBe(true);
    expect(isStill(view, { vx: 900 / (512 * n), vy: 0, vz: 0 })).toBe(false);
  });
});

describe("sparse GeoJSON", () => {
  const point = (lng: number, lat: number) => ({ type: "Feature", properties: {}, geometry: { type: "Point", coordinates: [lng, lat] } });

  test("nothing drawn, no tiles; unknown data, all of them", () => {
    expect(extentOf({ type: "FeatureCollection", features: [] })).toBeNull();
    expect(touches(null, 0, 0, 0)).toBe(false);
    expect(touches(extentOf("/some/url.json"), 5, 1, 1)).toBe(true);
  });

  test("a point: its tile and its near neighbours, not the rest of the view", () => {
    const e = extentOf(point(0.01, -0.01)); // just inside the south-east of the world's middle
    expect(touches(e, 10, 512, 512)).toBe(true);
    expect(touches(e, 10, 511, 511)).toBe(true); // a symbol reaches over the edge
    expect(touches(e, 10, 514, 512)).toBe(false);
  });

  test("walks collections, polygons and features without a geometry", () => {
    const e = extentOf({
      type: "FeatureCollection",
      features: [
        { type: "Feature", geometry: null },
        { type: "Feature", geometry: { type: "GeometryCollection", geometries: [{ type: "Polygon", coordinates: [[[0, 0], [90, 0], [90, 40], [0, 0]]] }] } },
      ],
    })!;
    expect([e.x0, e.x1]).toEqual([0.5, 0.75]);
  });

  test("across the antimeridian it is everywhere", () => {
    expect(touches(extentOf({ type: "LineString", coordinates: [[179, 0], [181, 0]] }), 4, 0, 7)).toBe(true);
  });

  test("a source follows its data, and keeps where it was for a moment", () => {
    const sources: Record<string, { setData(d: unknown): void; hasTile?(id: unknown): boolean }> = {};
    const map = {
      addSource: (id: string) => void (sources[id] = { setData: () => {} }),
      getSource: (id: string) => sources[id],
    };
    sparseGeojson(map as never);
    (map.addSource as (id: string, spec: unknown) => void)("s", { type: "geojson", data: point(-90, 0) });
    const has = (x: number) => sources.s.hasTile!({ canonical: { z: 6, x, y: 32 } });
    expect([has(16), has(48)]).toEqual([true, false]);
    sources.s.setData(point(90, 0));
    expect([has(16), has(48)]).toEqual([true, true]);
  });
});

// ---- a TileManager double: MapLibre 5.24's rules for in-view and cached tiles --

class ID {
  readonly canonical: { z: number; x: number; y: number };
  readonly key: string;
  constructor(readonly overscaledZ: number, readonly wrap: number, z: number, x: number, y: number) {
    this.canonical = { z, x, y };
    this.key = `${overscaledZ}/${z}/${x}/${y}`;
  }
  scaledTo(z: number): ID {
    const d = Math.max(0, this.canonical.z - z);
    return new ID(z, this.wrap, Math.min(z, this.canonical.z), this.canonical.x >> d, this.canonical.y >> d);
  }
  children(max: number): ID[] {
    const { z, x, y } = this.canonical;
    if (this.overscaledZ >= max) return [new ID(this.overscaledZ + 1, 0, z, x, y)];
    return [0, 1, 2, 3].map((i) => new ID(z + 1, 0, z + 1, x * 2 + (i % 2), y * 2 + (i >> 1)));
  }
}
type FakeTile = { tileID: ID; state: string; buckets: object; hasData(): boolean };

function fakeMap(zoom: number) {
  const inView = new Map<string, FakeTile>();
  const cache = new Map<string, FakeTile>();
  const started: string[] = [];
  const tile = (id: ID, state = "loading"): FakeTile => ({ tileID: id, state, buckets: {}, hasData() { return this.state === "loaded"; } });
  const tm = {
    _source: { type: "vector", minzoom: 0, maxzoom: 16 },
    _inViewTiles: { getTileById: (k: string) => inView.get(k) },
    _outOfViewCache: { has: (id: ID) => cache.has(id.key), get: (id: ID) => cache.get(id.key) ?? null },
    _addTile(id: ID) {
      const t = inView.get(id.key) ?? cache.get(id.key) ?? (started.push(id.key), tile(id));
      cache.delete(id.key);
      inView.set(id.key, t);
      return t;
    },
    _updateRetainedTiles(ideal: ID[], _zoom: number): Record<string, ID> {
      const keep: Record<string, ID> = {};
      for (const id of ideal) {
        this._addTile(id);
        keep[id.key] = id;
        if (!inView.get(id.key)!.hasData()) for (const t of inView.values()) if (t.hasData()) keep[t.tileID.key] = t.tileID;
      }
      return keep;
    },
  };
  const deg = (x: number) => x * 360 - 180;
  const lat = (y: number) => (Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) * 180) / Math.PI;
  const map = {
    style: { tileManagers: { "chart-all": tm } },
    getZoom: () => zoom,
    isMoving: () => false,
    getBounds: () => ({ getWest: () => deg(view.x0), getEast: () => deg(view.x1), getNorth: () => lat(view.y0), getSouth: () => lat(view.y1) }),
    on: () => {},
    off: () => {},
  };
  return { map: map as never, tm, inView, cache, started, tile };
}

describe("loadTilesAhead", () => {
  const ideal = new ID(10, 0, 10, 499, 299);

  test("a cached coarser tile fills the gap while the real one loads", () => {
    const { map, tm, cache, tile } = fakeMap(10);
    const parent = ideal.scaledTo(8);
    cache.set(parent.key, tile(parent, "loaded"));
    loadTilesAhead(map, { source: () => true });
    expect(Object.keys(tm._updateRetainedTiles([ideal], 10)).sort()).toEqual([ideal.key, parent.key].sort());
  });

  test("zooming out, the four finer ones do", () => {
    const { map, tm, cache, tile } = fakeMap(10);
    const kids = ideal.children(16);
    for (const k of kids) cache.set(k.key, tile(k, "loaded"));
    loadTilesAhead(map, { source: () => true });
    const kept = tm._updateRetainedTiles([ideal], 10);
    expect(kids.every((k) => k.key in kept)).toBe(true);
  });

  test("at rest what is on screen loads first, then a few at a time around it", () => {
    const { map, tm, inView, started } = fakeMap(10);
    loadTilesAhead(map, { source: () => true });
    tm._updateRetainedTiles([ideal], 10);
    expect(started).toEqual([ideal.key]);
    inView.get(ideal.key)!.state = "loaded";
    tm._updateRetainedTiles([ideal], 10);
    expect(started).toHaveLength(1 + 4);
    tm._updateRetainedTiles([ideal], 10);
    expect(started).toHaveLength(1 + 4); // still those four
  });

  test("a tile that failed is not asked for again at once", () => {
    const { map, tm, inView, started } = fakeMap(10);
    loadTilesAhead(map, { source: () => true });
    inView.set(ideal.key, { ...fakeMap(10).tile(ideal, "loaded") });
    tm._updateRetainedTiles([ideal], 10);
    const first = started[0];
    inView.get(first)!.state = "errored";
    tm._updateRetainedTiles([ideal], 10);
    inView.delete(first);
    tm._updateRetainedTiles([ideal], 10);
    expect(started.filter((k) => k === first)).toHaveLength(1);
  });

  test("mayLoad false: stand-ins only", () => {
    const { map, tm, inView, started, tile } = fakeMap(10);
    inView.set(ideal.key, tile(ideal, "loaded"));
    loadTilesAhead(map, { source: () => true, mayLoad: () => false });
    tm._updateRetainedTiles([ideal], 10);
    expect(started).toEqual([]);
  });

  test("undo puts MapLibre's own back, and a map without the internals is left alone", () => {
    const { map, tm } = fakeMap(10);
    const original = tm._updateRetainedTiles;
    loadTilesAhead(map, { source: () => true })();
    expect(tm._updateRetainedTiles).toBe(original);
    expect(() => loadTilesAhead({ on() {}, off() {} } as never, { source: () => true })()).not.toThrow();
  });
});

describe("spreading uploads", () => {
  test("premultiply gives what MapLibre's own loop gives", () => {
    const src = new Uint8Array(4 * 256 * 3);
    for (let i = 0; i < src.length; i++) src[i] = (i * 97) % 256;
    for (let p = 0; p < src.length / 4; p++) src[p * 4 + 3] = p % 256; // every alpha
    const want = src.map((v, i) => (i % 4 === 3 ? v : Math.round((v * src[i - (i % 4) + 3]) / 255)));
    expect(premultiply(src)).toEqual(want);
    const inParts = new Uint8Array(src.length);
    premultiply(src, inParts, 0, 400);
    premultiply(src, inParts, 400);
    expect(inParts).toEqual(want);
  });

  class FakeUploadTile {
    state = "loaded";
    sent: string[] = [];
    buckets: UploadTile["buckets"] = {};
    constructor(clock: { t: number }, ...names: string[]) {
      for (const n of names) {
        let pending = true;
        this.buckets[n] = {
          uploadPending: () => pending,
          upload: () => {
            pending = false;
            clock.t += 2;
            this.sent.push(n);
          },
          ...(n.startsWith("label") ? { text: {} } : {}),
        };
      }
    }
    hasData() { return this.state === "loaded"; }
    upload() {}
  }

  test("a tile joins once its parts are up, over several frames, labels left to MapLibre", () => {
    const clock = { t: 1000 };
    let ready = 0;
    const s = new SpreadUpload(() => ({ gl: { RGBA: 1 } }), () => ready++, () => clock.t);
    const tile = new FakeUploadTile(clock, "a", "b", "c", "label");
    s.hold(tile);
    expect(tile.hasData()).toBe(false);
    s.frame(1);
    s.frame(1); // another source, same frame
    expect(tile.sent).toEqual(["a", "b"]);
    expect(tile.hasData()).toBe(false);
    clock.t += 10;
    s.frame(2);
    expect(tile.sent).toEqual(["a", "b", "c"]);
    expect([tile.hasData(), ready, Object.hasOwn(tile, "hasData")]).toEqual([true, 1, false]);
  });

  test("nothing to upload, nothing held; released early it is MapLibre's again", () => {
    const clock = { t: 0 };
    const s = new SpreadUpload(() => undefined, () => {}, () => clock.t);
    const empty = new FakeUploadTile(clock, "label");
    s.hold(empty);
    expect(s.isHeld(empty)).toBe(false);
    const tile = new FakeUploadTile(clock, "a");
    s.hold(tile);
    s.release(tile);
    expect(tile.hasData()).toBe(true);
    s.hold(tile);
    expect(s.isHeld(tile)).toBe(false); // it may be on the chart: never take it off
  });
});

describe("paceMessages", () => {
  const setup = (urgent = false) => {
    const got: number[] = [];
    const frames: (() => void)[] = [];
    const spin = (n: number) => {
      const until = performance.now() + 5;
      while (performance.now() < until);
      got.push(n);
    };
    const actor = { receive: spin };
    const raf = globalThis.requestAnimationFrame;
    globalThis.requestAnimationFrame = ((f: () => void) => frames.push(f)) as never;
    paceMessages({ style: { dispatcher: { actors: [actor] } }, on: () => {}, isMoving: () => true } as never, () => urgent);
    return { got, actor, frame: () => frames.shift()?.(), done: () => void (globalThis.requestAnimationFrame = raf) };
  };

  test("under a moving chart heavy results wait for the next frame, in order", () => {
    const { got, actor, frame, done } = setup();
    for (const n of [1, 2, 3]) actor.receive(n);
    expect(got).toEqual([1]);
    for (let i = 0; i < 4; i++) frame();
    expect(got).toEqual([1, 2, 3]);
    done();
  });

  test("with a hole on screen nothing waits", () => {
    const { got, actor, done } = setup(true);
    for (const n of [1, 2, 3]) actor.receive(n);
    expect(got).toEqual([1, 2, 3]);
    done();
  });
});

describe("paceMessages under a moving card", () => {
  test("the chart's results wait until the card stands still, then come in order", () => {
    let busy = true;
    const got: number[] = [];
    const frames: (() => void)[] = [];
    const raf = globalThis.requestAnimationFrame;
    globalThis.requestAnimationFrame = ((f: () => void) => frames.push(f)) as never;
    const actor = { receive: (n: number) => void got.push(n) };
    paceMessages({ style: { dispatcher: { actors: [actor] } }, on: () => {}, isMoving: () => false } as never, () => false, () => busy);
    for (const n of [1, 2]) actor.receive(n);
    frames.shift()?.();
    expect(got).toEqual([]);
    busy = false;
    frames.shift()?.();
    expect(got).toEqual([1, 2]);
    globalThis.requestAnimationFrame = raf;
  });
});

describe("skipEmptyLayers", () => {
  const layer = (type: string, source?: string, hidden = false) => ({ type, source, isHidden: () => hidden });
  const style = () => ({
    _order: ["bg", "land", "gone", "buoys", "off", "custom", "sat"],
    _layers: {
      bg: layer("background"), land: layer("fill", "c"), gone: layer("line", "c"), buoys: layer("symbol", "c"),
      off: layer("fill", "c", true), custom: layer("custom"), sat: layer("raster", "r"),
    } as Record<string, ReturnType<typeof layer>>,
    tileManagers: { c: { _inViewTiles: { getAllTiles: () => [{ buckets: { land: {}, off: {} } }, { buckets: { buoys: {} } }] } }, r: {} },
  });

  test("keeps what any tile on screen holds, and everything not made of tiles", () => {
    expect(layersWithContent(style(), 9)).toEqual(["bg", "land", "buoys", "custom", "sat"]);
  });

  test("the style has its own list back afterwards, even if drawing throws", () => {
    const s = style();
    const before = s._order;
    const seen: number[] = [];
    const map = { getZoom: () => 9, painter: { render: (st: typeof s) => { seen.push(st._order.length); throw new Error("lost context"); } } };
    skipEmptyLayers(map as never);
    expect(() => map.painter.render(s)).toThrow("lost context");
    expect(seen).toEqual([5]);
    expect(s._order).toBe(before);
  });
});

test("calmPlacement never asks for a full placement per frame", () => {
  const fades: number[] = [];
  const placement = Object.assign(Object.create({ stillRecent: () => false }), { commitTime: 1000 }) as { stillRecent: unknown };
  const style = { placement, _updatePlacement: (_t: unknown, _b: boolean, fade: number) => (fades.push(fade), false) };
  let moving = true;
  calmPlacement({ style, on: () => {}, isMoving: () => moving } as never);
  style._updatePlacement(null, false, 0);
  expect(fades[0]).toBeGreaterThan(0);
  const recent = style.placement.stillRecent as (now: number) => boolean;
  expect([recent(1100), recent(1400)]).toEqual([true, false]);
  moving = false;
  expect(recent(1100)).toBe(false); // at rest labels settle at once
});

test("shaders of earlier sessions are kept for a while, this session's first", () => {
  const p = (vertex: string, unused?: number) => ({ vertex, fragment: "", attributes: [], unused });
  expect(mergeShaders([p("a")], [p("a", 3), p("b"), p("old", 8)]).map((x) => [x.vertex, x.unused])).toEqual([["a", undefined], ["b", 1]]);
});

// None of this is public API. If an upgrade renames it the chart still works,
// just without any of the above — which nobody would notice until underway.
test("MapLibre still has the internals these hook into", () => {
  const code = readFileSync(new URL("../../../node_modules/maplibre-gl/dist/maplibre-gl.js", import.meta.url), "utf8");
  for (const name of ["_updateRetainedTiles(", "_removeTile(", "getAllIds(", "_inViewTiles", "_outOfViewCache", "getTileById(", "_addTile(", "_updatePlacement(", "stillRecent(", "commitTime", "hasTile(", "tileManagers", "getRenderableIds(", "_tileLoaded(", "getAllTiles(", "imageAtlasTexture", "glyphAtlasImage", "uploadPending(", "receive(", "dispatcher", "actors", "_order", "isHidden(", "latestFeatureIndex"]) {
    expect(code.includes(name) ? name : `${name} is gone`).toBe(name);
  }
});
