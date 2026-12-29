/**
 * The palette tables, checked for what they must do rather than for generated
 * numbers:
 * - stay parallel: one key set, one column per theme;
 * - keep day's shipped values;
 * - have no white slab anywhere in night;
 * - keep CANVAS, the one colour here that is ours, neutral in every palette,
 *   and within that palette's light budget.
 * Measured in ΔE and relative luminance.
 */

import { beforeEach, describe, expect, test } from "bun:test";
import {
  OVERLAY_COLORS,
  PALETTES,
  POI_COLORS,
  DAY,
  S52_PALETTES,
  ICON_COLORS,
  haloPaint,
  overlayColors,
  paletteColors,
  poiColors,
  s52ColourToHex,
  s52ColourToRgb,
} from "./colors";
import { S52_TABLES } from "./s52Tables.generated";
import { EMITTED_ICON_ROLES } from "./themes/iconRoles";
import { S52_EDITOR_FIELDS } from "./themes/s52Fields";
import { clearThemeOverride, setThemeOverrideField } from "./themes/override";
import { resetThemes, setThemes } from "./themes/source";
import { THEMES } from "./themes";
import { withDay } from "./themes/testThemes";

type RGB = [number, number, number];

/**
 * Channels of any theme value, via the production parser. Throws on an
 * unreadable value, which is what the "every value parses" test asserts.
 */
function parse(css: string): RGB {
  const rgb = s52ColourToRgb(css);
  if (!rgb) throw new Error(`unparsed colour: ${css}`);
  return rgb;
}

const srgb = (c: number) => {
  const v = c / 255;
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
};

/** WCAG relative luminance: how much light a colour throws at the eye. */
function luminance(css: string): number {
  const [r, g, b] = parse(css).map(srgb);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function lab([r, g, b]: RGB): [number, number, number] {
  const [R, G, B] = [srgb(r), srgb(g), srgb(b)];
  const X = (0.4124 * R + 0.3576 * G + 0.1805 * B) / 0.95047;
  const Y = 0.2126 * R + 0.7152 * G + 0.0722 * B;
  const Z = (0.0193 * R + 0.1192 * G + 0.9505 * B) / 1.08883;
  const f = (t: number) => (t > 216 / 24389 ? Math.cbrt(t) : (841 / 108) * t + 4 / 29);
  const [fx, fy, fz] = [f(X), f(Y), f(Z)];
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

/** CIE76 ΔE: enough for "are these two obviously different colours". */
function dE(a: string, b: string): number {
  const [l1, a1, b1] = lab(parse(a));
  const [l2, a2, b2] = lab(parse(b));
  return Math.hypot(l1 - l2, a1 - a2, b1 - b2);
}

describe("the tables are parallel", () => {
  test("every palette has every token, and no palette has an extra", () => {
    const day = Object.keys(S52_PALETTES["modern-paper-2"]).sort();
    for (const p of PALETTES) {
      expect(Object.keys(S52_PALETTES[p]).sort()).toEqual(day);
    }
  });

  test("every value is a parseable colour, in the one notation the themes use", () => {
    // The value can be read at all, and it is written the way every other theme
    // value is (pinned for the whole theme in `themes/index.test.ts`). The S-52
    // tables come from ochartsng's (GPLv2) chartsymbols.xml, which uses
    // `rgb(...)`.
    for (const p of PALETTES) {
      for (const [token, css] of Object.entries(S52_PALETTES[p])) {
        expect(() => parse(css), `${p}.${token}`).not.toThrow();
        expect(css, `${p}.${token}`).toMatch(/^#[0-9a-f]{6}$/);
      }
    }
  });

  test("every palette carries a full icon role table", () => {
    // `substituteIconRoles` leaves a missing role's `#fe00XX` sentinel in the
    // document, so the symbol would draw in a reserved near-magenta.
    for (const p of PALETTES) {
      for (const role of EMITTED_ICON_ROLES) {
        expect(ICON_COLORS[p][role.role], `${p}.${role.role}`).toMatch(/^#[0-9a-f]{6}$/i);
      }
    }
  });

  test("paletteColors falls back to day rather than returning undefined", () => {
    // The palette arrives from localStorage and from an opaque profile blob, so
    // an unknown id can reach this function; an undefined table would throw on
    // every colour lookup in the style.
    expect(paletteColors("bogus" as never)).toBe(S52_PALETTES["modern-paper-2"]);
  });
});

describe("the generated S-52 day table", () => {
  // Spot checks of the generated table across the ramp, the lines and the
  // lights. Asserted as the channel triple, so a notation change alone doesn't
  // fail.
  test.each([
    ["NODTA", [163, 180, 183]],
    ["DEPDW", [212, 234, 238]],
    ["DEPMD", [186, 213, 225]],
    ["DEPMS", [152, 197, 242]],
    ["DEPVS", [115, 182, 239]],
    ["DEPIT", [131, 178, 149]],
    ["LANDA", [201, 185, 122]],
    ["CHBLK", [7, 7, 7]],
    ["CSTLN", [82, 90, 92]],
    ["LITYW", [244, 218, 72]],
    ["CHMGD", [197, 69, 195]],
  ] as const)("day.%s", (token, expected) => {
    expect(parse(S52_TABLES.day[token as keyof typeof S52_TABLES.day])).toEqual([...expected]);
  });

  test("CANVAS is not generated (it is not an S-52 colour)", () => {
    expect(S52_TABLES.day).not.toHaveProperty("CANVAS");
  });
});

describe("no white slab", () => {
  /**
   * The brightest entry in each table, measured: dusk 0.36 (SNDG2, the
   * soundings), night 0.125 (LITYW, a yellow light); day's sea is 1.0. The
   * thresholds are those numbers with headroom, enough to catch a day value in
   * a dark table.
   */
  test.each([
    ["modern-paper-2-night-dim", 0.4],
    ["modern-paper-2-night-red", 0.15],
  ] as const)("%s throws no more light than the palette allows", (palette, ceiling) => {
    for (const [token, css] of Object.entries(S52_PALETTES[palette])) {
      expect(luminance(css), `${palette}.${token} = ${css}`).toBeLessThan(ceiling);
    }
  });

  test("day is bright, so the test above is actually measuring something", () => {
    // If luminance() were broken and returned ~0, every assertion above would
    // pass vacuously.
    expect(luminance(S52_PALETTES["modern-paper-2"].DEPDW)).toBeGreaterThan(0.5);
  });

  /**
   * S-52 night is a contrast inversion, not a dimming filter. The ground tokens
   * (the fills a chart is mostly made of) go nearly black. The ink tokens go
   * the other way: CHBLK is rgb(7,7,7) by day and rgb(31,34,35) at night,
   * because it has to stay visible on a near-black sea. Scaling the day table
   * toward black would lose the ink.
   */
  const GROUND = ["DEPDW", "DEPMD", "DEPMS", "DEPVS", "DEPIT", "LANDA", "NODTA"] as const;
  const INK = ["CHBLK", "SNDG2"] as const;

  test.each(GROUND)("night's %s (a fill) is darker than day's", (token) => {
    expect(luminance(S52_PALETTES["modern-paper-2-night-red"][token])).toBeLessThan(
      luminance(S52_PALETTES["modern-paper-2"][token]),
    );
  });

  test.each(INK)("night's %s (ink) is lighter than day's — the ground went black", (token) => {
    expect(luminance(S52_PALETTES["modern-paper-2-night-red"][token])).toBeGreaterThan(
      luminance(S52_PALETTES["modern-paper-2"][token]),
    );
  });

  test("night keeps ink above its ground, which is what makes the chart readable", () => {
    // The inversion has to land the right way round.
    expect(luminance(S52_PALETTES["modern-paper-2-night-red"].CHBLK)).toBeGreaterThan(
      luminance(S52_PALETTES["modern-paper-2-night-red"].DEPDW),
    );
  });
});

describe("CANVAS says 'not painted yet' in every palette", () => {
  // CANVAS is the one colour here we chose rather than transcribed, and it
  // shows on every pan while tiles are in flight.

  test.each(PALETTES)("%s: CANVAS is not mistakable for a chart statement", (palette) => {
    const t = S52_PALETTES[palette];
    // NODTA is "the producer declares no coverage" and LANDA is land. CANVAS
    // only means "the tile hasn't arrived", so it must not read as either.
    expect(dE(t.CANVAS, t.NODTA), `${palette}: CANVAS vs NODTA`).toBeGreaterThan(10);
    expect(dE(t.CANVAS, t.LANDA), `${palette}: CANVAS vs LANDA`).toBeGreaterThan(10);
  });

  test.each(["modern-paper-2-night-dim", "modern-paper-2-night-red"] as const)(
    "%s: CANVAS stays inside the palette's own light budget",
    (palette) => {
      // The ceiling is whatever else the theme puts on screen: the
      // colour that flashes on every pan must not be brighter than that.
      const { CANVAS, ...tokens } = S52_PALETTES[palette];
      const brightest = Math.max(...Object.values(tokens).map(luminance));
      expect(luminance(CANVAS)).toBeLessThanOrEqual(brightest);
    },
  );
});

describe("overlay/POI colours dim with the palette", () => {
  // The crosshair, measure and POI overlays cannot read a CSS var (WebGL paint
  // / SVG stroke), so they carry per-palette tables as ROUTE_OVERLAY_COLORS
  // does. The halos and fills must go dark at dusk/night.

  // Alpha is ignored deliberately: a semi-transparent white still throws white
  // light.
  const lum = luminance;

  test("overlayColors falls back to day for an unknown palette", () => {
    expect(overlayColors("night2" as never)).toBe(OVERLAY_COLORS[DAY]);
  });

  test("poiColors falls back to day for an unknown palette", () => {
    expect(poiColors("night2" as never)).toBe(POI_COLORS[DAY]);
  });

  test("the day column has the expected values", () => {
    expect(OVERLAY_COLORS[DAY]).toEqual({
      accent: "#2f6fe4",
      // `#ffffffe6` is `rgba(255,255,255,0.9)`; 0xe6/255 = 0.90196 is the 8-bit
      // rounding.
      halo: "#ffffffe6",
      markerHalo: "#ffffff",
    });
    expect(POI_COLORS[DAY]).toEqual({
      marina: "#2f6fe4",
      fuel: "#ea580c",
      harbourmaster: "#7c3aed",
      other: "#0d9488",
      label: "#1c2126",
    });
  });

  test.each(["modern-paper-2-night-dim", "modern-paper-2-night-red"] as const)(
    "%s: the crosshair/measure halos are darker than day's bright white",
    (palette) => {
      expect(lum(OVERLAY_COLORS[palette].markerHalo)).toBeLessThan(lum(OVERLAY_COLORS[DAY].markerHalo));
      expect(lum(OVERLAY_COLORS[palette].halo)).toBeLessThan(lum(OVERLAY_COLORS[DAY].halo));
    },
  );

  test("night's marker halo is dark, not merely below white", () => {
    // The near-black chart's halo must be near-black too, not a mid grey that
    // still glares.
    expect(lum(OVERLAY_COLORS["modern-paper-2-night-red"].markerHalo)).toBeLessThan(0.02);
  });

  const FILLS = ["marina", "fuel", "harbourmaster", "other"] as const;
  test.each(FILLS)("night's POI %s fill is darker than day's", (kind) => {
    expect(lum(POI_COLORS["modern-paper-2-night-red"][kind])).toBeLessThan(lum(POI_COLORS[DAY][kind]));
  });

  test("the POI label flips from dark ink (day) to light (night)", () => {
    // Day text is dark on a white halo; at night the halo goes dark, so the
    // text has to go light, as S-52 does for CHBLK.
    expect(lum(POI_COLORS[DAY].label)).toBeLessThan(lum(POI_COLORS["modern-paper-2-night-red"].label));
  });
});

describe("s52ColourToHex: the chartcore icon colour-override address form", () => {
  // The frontend asks chartcore for a symbol in its own resolved colour
  // (`TSS-arrow,<hex>`, chartcore/src/icons/mod.rs's `resolve_literal`), so
  // chartcore needs no copy of the theme tables.
  test("every palette's CHMGD converts to a lowercase 6-digit hex, no #", () => {
    for (const p of PALETTES) {
      const hex = s52ColourToHex(paletteColors(p).CHMGD);
      expect(hex).toMatch(/^[0-9a-f]{6}$/);
    }
  });

  test("S-52 day's CHMGD is the specific value the chartcore-side test pins", () => {
    // chartcore/src/icons/mod.rs's own tests use "c545c3" as the example
    // override.
    expect(s52ColourToHex(S52_TABLES.day.CHMGD)).toBe("c545c3");
  });

  test("rounds no channel — matches a hand conversion", () => {
    expect(s52ColourToHex("rgb(0, 0, 0)")).toBe("000000");
    expect(s52ColourToHex("rgb(255, 255, 255)")).toBe("ffffff");
    expect(s52ColourToHex("rgb(1, 2, 3)")).toBe("010203");
  });

  // The theme editor's colour rows are free text, so a hand-typed `#rrggbb` is
  // a legitimate value in this table, not just the generator's `rgb(...)`.
  test("accepts the hand-typed hex forms the theme editor can produce", () => {
    expect(s52ColourToHex("#ffffff")).toBe("ffffff");
    expect(s52ColourToHex("#C545C3")).toBe("c545c3");
    expect(s52ColourToHex("  #010203  ")).toBe("010203");
    // 3-digit shorthand expands per channel, not by zero-padding.
    expect(s52ColourToHex("#abc")).toBe("aabbcc");
  });

  test("accepts rgba() but drops the alpha — the override address has no alpha channel", () => {
    // chartcore's `,RRGGBB` form is six hex digits, so there is nowhere for
    // alpha to go; refusing the value would reject a shape the halo/canvas
    // fields use.
    expect(s52ColourToHex("rgba(1, 2, 3, 0.5)")).toBe("010203");
  });

  test("still throws on anything it cannot read", () => {
    // An unreadable value throws here rather than sending chartcore an override
    // it ignores.
    for (const bad of ["red", "", "#ff", "#fffff", "rgb(1 2 3)", "hsl(0, 0%, 0%)"]) {
      expect(() => s52ColourToHex(bad)).toThrow();
    }
  });
});

describe("the theme editor can reach the S-52 table", () => {
  // The theme editor's S-52 fields must reach `paletteColors`, which every
  // chart layer builds its paint from (CHMGD/CHMGF/TRFCD/TRFCF paint the
  // traffic lines and fills).
  beforeEach(() => {
    for (const p of PALETTES) clearThemeOverride(p);
  });

  test("an S-52 override reaches paletteColors", () => {
    expect(paletteColors("modern-paper-2").CHMGD).toBe(S52_PALETTES["modern-paper-2"].CHMGD);
    setThemeOverrideField("modern-paper-2", "s52", { CHMGD: "rgb(10, 20, 30)" });
    expect(paletteColors("modern-paper-2").CHMGD).toBe("rgb(10, 20, 30)");
  });

  test("the patch is sparse — an untouched token keeps the theme's own value", () => {
    setThemeOverrideField("modern-paper-2", "s52", { CHMGD: "#112233" });
    expect(paletteColors("modern-paper-2").CHMGD).toBe("#112233");
    expect(paletteColors("modern-paper-2").TRFCD).toBe(S52_PALETTES["modern-paper-2"].TRFCD);
    expect(paletteColors("modern-paper-2").LANDA).toBe(S52_PALETTES["modern-paper-2"].LANDA);
  });

  test("it applies only to the palette it targets", () => {
    setThemeOverrideField("modern-paper-2", "s52", { CHMGD: "#112233" });
    expect(paletteColors("modern-paper-2-night-dim").CHMGD).toBe(S52_PALETTES["modern-paper-2-night-dim"].CHMGD);
  });

  test("an unparseable value is dropped, not passed through to a style build", () => {
    // `s52ColourToHex` throws on a value it cannot read, and the editor's
    // fields are free text, so a half-typed `#c5` must not take the whole style
    // build down.
    setThemeOverrideField("modern-paper-2", "s52", { CHMGD: "#c5" });
    expect(paletteColors("modern-paper-2").CHMGD).toBe(S52_PALETTES["modern-paper-2"].CHMGD);
    expect(() => s52ColourToHex(paletteColors("modern-paper-2").CHMGD)).not.toThrow();
  });

  test("every token the editor offers is a real key of the table", () => {
    // The editor's field list is hand-ordered, so it can drift from `S52Colors`
    // without a compile error.
    for (const f of S52_EDITOR_FIELDS) {
      expect(S52_PALETTES["modern-paper-2"]).toHaveProperty(f.key);
    }
  });
});

describe("haloPaint: one text glow per theme, or none at all", () => {
  // `ThemeDef.textHalo` is the one place a theme's glow is set, or turned off.

  test("a theme with `textHalo` yields all three paint keys", () => {
    const glow = haloPaint("modern-paper-2");
    expect(glow["text-halo-width"]).toBe(1.5);
    expect(glow["text-halo-color"]).toBe("#ffffffe6");
    // Absent `blur` normalises to a crisp 0 rather than leaving the key off:
    // the imperative callers (`poi`/`measure` overlays) `setPaintProperty` this
    // on a palette switch and would otherwise carry a stale blur over.
    expect(glow["text-halo-blur"]).toBe(0);
  });

  test("a theme without one yields no keys, not a zero width", () => {
    // These get spread into a layer's `paint`, and `{}` spreads to nothing. A
    // `width: 0` would still be a halo the style carries.
    withDay({ textHalo: undefined }, () => {
      expect(haloPaint(DAY)).toEqual({});
      // …and the `color` override does not bring one back: `textHalo` alone
      // decides whether there is a glow.
      expect(haloPaint(DAY, "#ffffff")).toEqual({});
    });
  });

  test("the dark themes' halos are dark: their ink is light", () => {
    for (const p of ["modern-paper-2-night-dim", "modern-paper-2-night-red"] as const) {
      expect(luminance(haloPaint(p)["text-halo-color"] as string), p).toBeLessThan(0.05);
    }
  });

  test("the `color` override replaces only the colour, never the width", () => {
    const glow = haloPaint("modern-paper-2-night-red", "#123456");
    expect(glow["text-halo-color"]).toBe("#123456");
    expect(glow["text-halo-width"]).toBe(1);
  });

  test("it tracks the LIVE theme set, not a module-load snapshot", () => {
    // `THEMES` is an array rebuilt in place when `/api/themes` lands, so a
    // table built once at module load would capture the empty pre-fetch array
    // and hand back `{}` for every theme.
    expect(haloPaint("modern-paper-2")["text-halo-width"]).toBe(1.5);
    setThemes(THEMES.map((t) => (t.id === "modern-paper-2" ? { ...t, textHalo: { color: "#abcdef", width: 3, blur: 2 } } : t)));
    expect(haloPaint("modern-paper-2")).toEqual({
      "text-halo-color": "#abcdef",
      "text-halo-width": 3,
      "text-halo-blur": 2,
    });
    resetThemes();
    expect(haloPaint("modern-paper-2")["text-halo-width"]).toBe(1.5);
  });
});
