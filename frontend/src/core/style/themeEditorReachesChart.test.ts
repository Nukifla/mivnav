/**
 * The theme editor must reach the chart, not just the overlays: an edited S-52
 * token has to survive all the way through `buildStyle` into the paint of the
 * layers drawn from it. `colors.test.ts` pins the merge itself (`paletteColors`
 * sees the patch), which would still pass if the style builder read some other
 * table.
 */
(globalThis as any).location ??= { origin: "http://example.invalid" };

import { afterEach, describe, expect, test } from "bun:test";
import { buildStyle } from "./chartStyle";
import { DEFAULT_SETTINGS } from "./settings";
import { clearThemeOverride, setThemeOverrideField } from "./themes/override";

/**
 * They all share the `RESTRICTED_BOUNDARY` loop, so one of them passing and
 * another failing would mean the loop had grown a special case.
 */
const CLASSES = ["TSSLPT", "TSEZNE", "PRCARE", "ISTZNE", "CTNARE", "RESARE"];

const SET = {
  id: "dk",
  name: "dk",
  bounds: [8, 54, 13, 58],
  min_zoom: 0,
  max_zoom: 16,
  sequence: 1,
  tiles: "/tiles/dk/{z}/{x}/{y}.pbf",
  vector_layers: CLASSES.map((id) => ({ id, minzoom: 0, maxzoom: 16, fields: {} })),
} as never;

/** Every boundary/fill layer's colour property, as built for `paper`. */
function chartColours(): Record<string, string> {
  const style = buildStyle([SET], { ...DEFAULT_SETTINGS, palette: "modern-paper-2" } as never);
  const out: Record<string, string> = {};
  for (const layer of style.layers) {
    const paint = (layer as { paint?: Record<string, unknown> }).paint;
    if (!paint) continue;
    if (!layer.id.endsWith("-bdy") && !layer.id.endsWith("-fill")) continue;
    const colour = paint["line-color"] ?? paint["fill-color"];
    if (colour !== undefined) out[layer.id] = JSON.stringify(colour);
  }
  return out;
}

afterEach(() => clearThemeOverride("modern-paper-2"));

describe("an S-52 edit in the theme editor repaints the chart", () => {
  test("every restricted-group boundary and the separation-zone fill follow it", () => {
    const before = chartColours();
    // Greens and blues, which cannot be confused with the theme's own value and
    // make an untouched layer obvious.
    setThemeOverrideField("modern-paper-2", "s52", { CHMGD: "rgb(0, 128, 0)", TRFCF: "rgb(0, 0, 128)" });
    const after = chartColours();

    expect(Object.keys(before).length).toBeGreaterThan(0);
    for (const id of Object.keys(before)) {
      expect(after[id], `${id} ignored the S-52 override`).not.toBe(before[id]);
    }
  });

  test("TSEZNE's fill takes TRFCF specifically, not whatever changed first", () => {
    setThemeOverrideField("modern-paper-2", "s52", { TRFCF: "rgb(0, 0, 128)" });
    expect(chartColours()["chart-dk-tsezne-fill"]).toBe(JSON.stringify("rgb(0, 0, 128)"));
  });

  test("an untouched token keeps the theme's own value", () => {
    // If the patch replaced the table rather than being spread over it, every
    // token would move and the test above would pass for the wrong reason.
    const before = chartColours();
    setThemeOverrideField("modern-paper-2", "s52", { CHMGD: "rgb(0, 128, 0)" });
    const after = chartColours()["chart-dk-tsezne-fill"];
    expect(after).toBe(before["chart-dk-tsezne-fill"]);
  });

  test("a half-typed colour is ignored rather than crashing the style build", () => {
    // The editor's colour rows are free text and are invalid mid-keystroke.
    // These tokens are re-parsed by `s52ColourToHex` to build chartcore's
    // `,RRGGBB` icon-override address, which throws, so without the filter in
    // `paletteColors` this would take the whole map down.
    setThemeOverrideField("modern-paper-2", "s52", { CHMGD: "#c5" });
    expect(() => chartColours()).not.toThrow();
  });
});
