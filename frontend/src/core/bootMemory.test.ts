import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { createRoot } from "solid-js";
import { remember, remembered, sameJson } from "./bootMemory";
import { createCatalog, type ChartSet } from "./catalog";
import { lastBoatView } from "./initialView";
import { warmGlyphs } from "./map/glyphWarm";
import { loadStyleNow } from "./map/loadStyleNow";
import { warmShaders } from "./map/shaderWarm";

// bun has no localStorage; one per test, removed again (one globalThis per run).
const g = globalThis as { localStorage?: unknown };
let had: unknown;
let items: Map<string, string>;
beforeEach(() => {
  had = g.localStorage;
  items = new Map();
  g.localStorage = {
    getItem: (k: string) => items.get(k) ?? null,
    setItem: (k: string, v: string) => void items.set(k, v),
    removeItem: (k: string) => void items.delete(k),
  };
});
afterEach(() => {
  if (had === undefined) delete g.localStorage;
  else g.localStorage = had;
});

const SET = { id: "a", name: "A", bounds: [9, 54, 11, 55], min_zoom: 0, max_zoom: 16, sequence: 1, tiles: "", vector_layers: [] } as unknown as ChartSet;
const settle = () => new Promise((r) => setTimeout(r, 0));

describe("bootMemory", () => {
  test("gives back what it was given, and nothing for a key it never saw", () => {
    remember("x", { a: [1] });
    expect(remembered<{ a: number[] }>("x")).toEqual({ a: [1] });
    expect(remembered("y")).toBeUndefined();
  });

  test("damaged or missing storage reads as never seen", () => {
    items.set("mivnav.boot.x", "{");
    expect(remembered("x")).toBeUndefined();
    delete g.localStorage;
    expect(remembered("x")).toBeUndefined();
    expect(() => remember("x", 1)).not.toThrow();
  });

  test("sameJson compares by content", () => {
    expect(sameJson([SET], [{ ...SET }])).toBe(true);
    expect(sameJson([SET], [{ ...SET, sequence: 2 }])).toBe(false);
  });
});

describe("a remembered catalog", () => {
  test("is there at once, but is not the server's word until the server answers", async () => {
    remember("catalog", [SET]);
    let answer!: (sets: ChartSet[]) => void;
    // Through the real fetcher: an injected one never sees remembered state.
    const realFetch = globalThis.fetch;
    globalThis.fetch = (() =>
      new Promise((r) => (answer = (sets) => r(Response.json({ sets }))))) as unknown as typeof fetch;
    await createRoot(async (dispose) => {
      const catalog = createCatalog();
      expect(catalog.sets().map((s) => s.id)).toEqual(["a"]);
      expect(catalog.confirmed()).toBe(false); // App keeps the splash up on this
      await settle();
      answer([{ ...SET, id: "b" }]);
      await new Promise((r) => setTimeout(r, 20));
      expect(catalog.sets().map((s) => s.id)).toEqual(["b"]);
      expect(catalog.confirmed()).toBe(true);
      dispose();
    });
    globalThis.fetch = realFetch;
  });
});

describe("lastBoatView", () => {
  test("opens where the boat last was", () => {
    remember("lastBoat", [10.19, 54.42]);
    expect(lastBoatView()?.center).toEqual([10.19, 54.42]);
  });

  test("ignores a place that can't be one", () => {
    for (const bad of [[NaN, 1], [500, 1], "x", [1, 90]]) {
      remember("lastBoat", bad);
      expect(lastBoatView()).toBeUndefined();
    }
  });
});

describe("loadStyleNow", () => {
  test("loads once the listeners are on, instead of at the next frame", async () => {
    const abort = mock(() => {});
    const load = mock(() => {});
    const redraw = mock(() => {});
    loadStyleNow({ style: { _frameRequest: { abort }, _load: load }, redraw } as never, {} as never);
    expect(load).not.toHaveBeenCalled(); // the caller is still adding handlers
    await settle();
    expect([abort, load, redraw].map((f) => f.mock.calls.length)).toEqual([1, 1, 1]);
  });

  test("leaves a map that is loaded, or gone, alone", async () => {
    const redraw = mock(() => {});
    loadStyleNow({ style: { _frameRequest: null, _load: () => {} }, redraw } as never, {} as never);
    loadStyleNow({ style: undefined, redraw } as never, {} as never);
    await settle();
    expect(redraw).not.toHaveBeenCalled();
  });
});

describe("warm starts", () => {
  test("glyphs: asks for each remembered range once", () => {
    remember("glyphs", { Sans: [0, 32] });
    const getGlyphs = mock(async (_wanted: Record<string, number[]>) => ({}));
    const stop = warmGlyphs({ style: { glyphManager: { setURL: () => {}, getGlyphs, entries: {} } } } as never, "/fonts");
    stop();
    expect(getGlyphs.mock.calls[0]![0]).toEqual({ Sans: [32, 32 * 256 + 32] });
  });

  test("shaders: links the remembered programs without waiting on any", () => {
    remember("shaders", [{ vertex: "v", fragment: "f", attributes: [[0, "a_pos"]] }]);
    const calls: string[] = [];
    const gl = new Proxy({} as Record<string, unknown>, {
      get: (own, name: string) =>
        own[name] ?? (/^[A-Z_]+$/.test(name) ? name : (...args: unknown[]) => (calls.push(`${name} ${args.at(-1)}`), {})),
    });
    warmShaders({ painter: { context: { gl } } } as never)();
    expect(calls).toContain("shaderSource v");
    expect(calls).toContain("bindAttribLocation a_pos");
    expect(calls.some((c) => c.startsWith("linkProgram"))).toBe(true);
    expect(calls.some((c) => /Parameter|InfoLog/.test(c))).toBe(false); // these block
  });
});
