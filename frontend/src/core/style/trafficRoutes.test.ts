import { describe, expect, test } from "bun:test";
import { createPropertyExpression } from "@maplibre/maplibre-gl-style-spec";
import { PALETTES, paletteColors, s52ColourToHex } from "./colors";
import { trafficRoutesSymbolLayers } from "./trafficRoutes";
import type { AddLayer, ChartLayer } from "./expr";
import { DEFAULT_SETTINGS, type ChartSettings } from "./settings";

// TSSLPT's `sym` is either `TSS-arrow` (the ORIENT branch) or `caution` (the
// no-ORIENT fallback). Only the former takes the colour-override suffix;
// suffixing `caution` would break its icon lookup.

function tsslptSymLayer(settings: ChartSettings = DEFAULT_SETTINGS): ChartLayer {
  let layer: ChartLayer | undefined;
  const add: AddLayer = (_prio, sourceLayer, l) => {
    if (sourceLayer === "TSSLPT" && l.id.endsWith("-tsslpt-sym")) layer = l;
  };
  trafficRoutesSymbolLayers(add, "chart", settings);
  if (!layer) throw new Error("chart-tsslpt-sym layer not emitted");
  return layer;
}

const iconSpec = {
  type: "string",
  "property-type": "data-driven",
  expression: { interpolated: false, parameters: ["zoom", "feature"] },
} as const;

function evalIcon(expr: unknown, props: Record<string, unknown>): string {
  const r = createPropertyExpression(expr as never, iconSpec as never);
  if (r.result === "error") throw new Error(r.value.map((e) => e.message).join("; "));
  return r.value.evaluate({ zoom: 12 } as never, { properties: props } as never) as unknown as string;
}

describe("TSSLPT icon-image: TSS-arrow gets the day palette's own CHMGD hex", () => {
  test("sym=TSS-arrow resolves to the literal name plus the current palette's own CHMGD hex", () => {
    const layer = tsslptSymLayer();
    const id = evalIcon(layer.layout!["icon-image"], { sym: "TSS-arrow" });
    const expectedHex = s52ColourToHex(paletteColors(DEFAULT_SETTINGS.palette).CHMGD);
    expect(id).toBe(`TSS-arrow,${expectedHex}`);
  });

  test("any other sym (the no-ORIENT `caution` fallback) is unaffected — no suffix, no chartcore address", () => {
    const layer = tsslptSymLayer();
    const id = evalIcon(layer.layout!["icon-image"], { sym: "caution" });
    // Symbol ids are palette-neutral, so the raw sym value has no prefix, and
    // this branch takes the theme's icon role table instead of a colour
    // override.
    expect(id).toBe("caution");
  });

  test.each(PALETTES)("every palette (%s) gets its own CHMGD hex, not just day", (palette) => {
    // This address form carries its own resolved colour, which chartcore
    // applies before any role substitution: the palette's own CHMGD, distinct
    // from the theme's `warn-magenta` icon role, which is separately tunable.
    const layer = tsslptSymLayer({ ...DEFAULT_SETTINGS, palette });
    const id = evalIcon(layer.layout!["icon-image"], { sym: "TSS-arrow" });
    expect(id).toBe(`TSS-arrow,${s52ColourToHex(paletteColors(palette).CHMGD)}`);
    // Never a palette-prefixed id: no such symbol exists, so the icon would not
    // render.
    expect(id.startsWith("dusk_")).toBe(false);
    expect(id.startsWith("dark_")).toBe(false);
  });
});
