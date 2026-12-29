// The map's half of chartcore/tests/every_class_is_drawn.rs: each chart class
// with a layer of its own has one for every shape it can take.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createExpression, featureFilter } from "@maplibre/maplibre-gl-style-spec";
import type { ChartSet } from "../catalog";
import { classTitle } from "../info/s57";
import { AREA_LABEL_POINT_CLASSES } from "./areaHit";
import { paletteColors } from "./colors";
import { FILL_TOKENS, LINE_TOKENS, OBJECT_LAYER } from "./objects";
import { DEFAULT_SETTINGS } from "./settings";

(globalThis as { location?: unknown }).location = { origin: "http://localhost" };
const { chartSetLayers, styledSourceLayers } = await import("./chartStyle");

const CORE = join(import.meta.dir, "../../../../chartcore");
const read = (path: string) => readFileSync(join(CORE, path), "utf8");

/** class -> shapes, from the S-57 catalogue. */
const shapes = new Map(
  read("src/osenc/s57objectclasses.csv")
    .split("\n")
    .map((l) => /^\d+,"[^"]*",(\w+),.*,((?:(?:Point|Line|Area);)+)$/.exec(l.trim()))
    .filter((m) => m !== null)
    .map((m) => [m[1], m[2].split(";").filter(Boolean)] as const),
);

const set: ChartSet = {
  id: "all", name: "all", bounds: [0, 0, 1, 1], min_zoom: 0, max_zoom: 16, sequence: 1, tiles: "/t/{z}/{x}/{y}",
  vector_layers: [...styledSourceLayers()].map((id) => ({ id, minzoom: 0, maxzoom: 16, fields: {} })),
};
const layers = chartSetLayers(set, DEFAULT_SETTINGS).map(
  (p) => p.layer as { id: string; type: string; filter?: unknown; layout?: Record<string, unknown>; "source-layer"?: string },
);

type Props = Record<string, string | number | boolean>;
/** What chartcore makes of each class in each shape with no attributes. */
const bare = read("tests/fixtures/bare-objects.tsv")
  .split("\n")
  .filter(Boolean)
  .map((row) => {
    const [cls, shape, layer, ...facts] = row.split("\t");
    const props: Props = Object.fromEntries(
      facts.filter(Boolean).map((f) => [f.slice(0, f.indexOf("=")), JSON.parse(f.slice(f.indexOf("=") + 1))]),
    );
    return { cls, shape, layer, props };
  });

const TYPE = { Point: 1, Line: 2, Area: 3 } as const;
const at = { zoom: 16 };

function text(expr: unknown, props: Props, type: 1 | 2 | 3): string {
  if (typeof expr === "string") return expr;
  const compiled = createExpression(expr as never);
  if (compiled.result === "error") throw new Error(JSON.stringify(expr));
  return String(compiled.value.evaluate(at as never, { type, properties: props } as never) ?? "");
}

function paints(layerName: string, type: 1 | 2 | 3, props: Props): boolean {
  return layers.some((l) => {
    if (l["source-layer"] !== layerName || l.id.endsWith("-area-hit")) return false;
    if (l.type === "fill" && type !== 3) return false;
    if (!featureFilter(l.filter as never).filter(at as never, { type, properties: props } as never)) return false;
    if (l.type !== "symbol") return true;
    return [l.layout?.["icon-image"], l.layout?.["text-field"]].some((e) => e && text(e, props, type));
  });
}

function drawn({ cls, shape, layer, props }: (typeof bare)[number]): boolean {
  const name = /^(BOY|BCN)/.test(cls) ? "ATON" : cls === "DEPARE" && shape === "Line" ? "DEPCNT" : layer;
  if (paints(name, TYPE[shape as keyof typeof TYPE], props)) return true;
  // an area's symbol sits on the point chartcore adds for it
  return shape === "Area" && AREA_LABEL_POINT_CLASSES.has(name) && paints(name, 1, props);
}

/** Drawn only once the chart says more, and why. */
const NEEDS_MORE: Record<string, string> = {
  "SEAARE Point": "is only a name",
  "SEAARE Area": "is only a name",
  "SBDARE Point": "is only the kind of bottom",
  "SOUNDG Point": "is only a depth",
};

describe("every chart class is drawn", () => {
  test("in every shape it can take, even with no attributes", () => {
    expect(bare.length).toBeGreaterThan(250);
    const missing = bare.filter((b) => !drawn(b)).map((b) => `${b.cls} ${b.shape}`);
    expect(missing).toEqual(Object.keys(NEEDS_MORE));
  });

  test("every other class has a readable name when tapped", () => {
    const table = read("src/derive/objects.rs");
    const classes = new Set([...table.split("fn look(")[1].matchAll(/"([A-Z][A-Z_]{5})"/g)].map((m) => m[1]));
    const unnamed = [...classes].filter(
      (cls) => shapes.has(cls) && classTitle(OBJECT_LAYER, { cls }) === cls,
    );
    expect(classes.size).toBeGreaterThan(80);
    expect(unnamed).toEqual([]);
  });

  test("every colour the table names is one the map paints", () => {
    const table = read("src/derive/objects.rs");
    const lines = [...table.matchAll(/(?:line|dash)\("(\w+)"/g)].map((m) => m[1]);
    const fills = [...table.matchAll(/fill\("(\w+)"/g)].map((m) => m[1]);
    expect(lines.length).toBeGreaterThan(40);
    expect(lines.filter((t) => !(LINE_TOKENS as readonly string[]).includes(t))).toEqual([]);
    expect(fills.filter((t) => !(FILL_TOKENS as readonly string[]).includes(t))).toEqual([]);
    const C = paletteColors("modern-paper-2") as unknown as Record<string, string>;
    for (const t of [...LINE_TOKENS, ...FILL_TOKENS]) expect(C[t]).toMatch(/^(#|rgb)/);
  });
});
