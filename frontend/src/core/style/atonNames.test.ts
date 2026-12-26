/**
 * ATON OBJNAM labels take a theme's italic, like names of waters (seaare.ts).
 * - Every ATON-family layer (the shared "ATON" MVT layer plus the four classes
 *   that keep their own acronym as source-layer: LITVES/LITFLT/MORFAC/M_NSYS)
 *   takes the theme's italic where one exists (paper2) and stays upright
 *   TEXT_FONT where it does not (day).
 * - Chart shorthand stays upright even under paper2: `litdsn` light
 *   characteristics and RDOCAL's channel number are not names.
 * - LNDMRK's label uses `upright`, not italic: a landmark is a land feature.
 */

import { describe, expect, test } from "bun:test";
import type { ChartSet } from "../catalog";
import { PALETTES, themeFonts } from "./colors";
import { TEXT_FONT } from "./expr";
import { DEFAULT_SETTINGS } from "./settings";

(globalThis as { location?: unknown }).location = { origin: "http://localhost" };
const { buildStyle } = await import("./chartStyle");

const LAYERS = ["ATON", "LITVES", "LITFLT", "MORFAC", "M_NSYS", "LNDMRK", "LIGHTS", "SBDARE", "RDOCAL"];

const set: ChartSet = {
  id: "dk",
  name: "Denmark",
  bounds: [8, 54, 13, 58],
  min_zoom: 0,
  max_zoom: 16,
  sequence: 1,
  tiles: "/tiles/dk/{z}/{x}/{y}.pbf",
  vector_layers: LAYERS.map((id) => ({ id, minzoom: 0, maxzoom: 16, fields: {} })),
};

const font = (palette: (typeof PALETTES)[number], id: string) => {
  const l = buildStyle([set], { ...DEFAULT_SETTINGS, palette }).layers.find((x) => x.id === id);
  if (!l) throw new Error(`no ${id} layer for ${palette}`);
  const f = (l as { layout?: Record<string, unknown> }).layout?.["text-font"];
  if (!f) throw new Error(`${id} has no text-font for ${palette}`);
  return f;
};

/** The ATON-family label layers, all emitted by the one `withText` loop. */
const NAME_LAYERS = [
  "chart-dk-aton",
  "chart-dk-litves",
  "chart-dk-litflt",
  "chart-dk-morfac",
  "chart-dk-m_nsys",
];

/**
 * Deliberately upright: shorthand, not a name. SBDARE's NATSUR letters are not
 * on this list: paper charts set seabed nature in italic.
 * `chartShorthand.test.ts` covers those.
 */
const SHORTHAND_LAYERS = [
  "chart-dk-lights-text", // litdsn, e.g. "Fl(2)G.6s"
  "chart-dk-rdocal-pt-channel", // COMCHA number
];

describe("ATON names take the theme italic", () => {
  test("(a) italic where the theme has one, upright where it does not", () => {
    const italic = themeFonts("paper2").italic;
    expect(italic).toBeDefined();
    expect(themeFonts("day").italic).toBeUndefined();

    for (const id of NAME_LAYERS) {
      expect(font("paper2", id)).toEqual(italic!);
      expect(font("day", id)).toEqual(TEXT_FONT);
    }
  });

  test("(a) every theme emits every ATON name layer with some text-font", () => {
    for (const palette of PALETTES) {
      for (const id of NAME_LAYERS) expect(font(palette, id)).toBeDefined();
    }
  });

  test("(b) chart shorthand stays upright TEXT_FONT, even under paper2", () => {
    for (const id of SHORTHAND_LAYERS) {
      expect(font("paper2", id)).toEqual(TEXT_FONT);
      expect(font("day", id)).toEqual(TEXT_FONT);
    }
  });

  test("(c) LNDMRK's name takes `upright`, never the italic — it is a land feature", () => {
    const fonts = themeFonts("paper2");
    expect(font("paper2", "chart-dk-lndmrk-txt")).toEqual(fonts.upright!);
    expect(font("paper2", "chart-dk-lndmrk-txt")).not.toEqual(fonts.italic!);
    expect(font("day", "chart-dk-lndmrk-txt")).toEqual(TEXT_FONT);
  });
});
