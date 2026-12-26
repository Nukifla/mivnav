/**
 * The ink-on-paper themes (paper, paper2) use red where S-52 has its electronic
 * magenta: `paper2`'s own `TRFCD`, `rgb(196, 40, 40)`, the token that paints
 * line work (TSSBND dashes, RDOCAL boundaries). Not `LITRD`, which is a light
 * colour.
 * - The tokens: `CHMGD`/`CHMGF`/`TRFCF` read red in both themes, and no
 *   traffic/restricted token sits in the magenta hue band. Asserted over that
 *   token list, not the whole theme: `obj-violet`, `art-violet`, `obj-pink`,
 *   `lit-generic`, `chrome.route` and `poi.harbourmaster` are separate colours
 *   that stay as they are.
 * - The icons, by role: chartcore serves palette-neutral SVGs carrying
 *   `#fe00XX`, and `substituteIconRoles` swaps in the theme's `icons` block.
 *   `warn-magenta` (chart furniture: TSS arrows, restricted hatch,
 *   cable/pipeline patterns) and `obj-magenta` (an S-57 COLOUR=12 buoy) must
 *   both substitute to the red.
 * - The icons, by literal colour: `trafficRoutes.ts` and `cablesPipelines.ts`
 *   address chartcore icons as `<name>,RRGGBB` built from
 *   `s52ColourToHex(C.CHMGD)`, which wins over role substitution. Checked
 *   through `buildStyle`.
 */
(globalThis as any).location ??= { origin: "http://example.invalid" };

import { describe, expect, test } from "bun:test";
import { iconRoleColors, paletteColors, s52ColourToHex, type Palette } from "../colors";
import { buildStyle } from "../chartStyle";
import { DEFAULT_SETTINGS } from "../settings";
import { iconRoleSentinel, substituteIconRoles, ICON_ROLES } from "./iconRoles";

/** The two themes the report is about. */
const INK_ON_PAPER: Palette[] = ["paper", "paper2"];

/** The red both themes use for chart magenta: paper2's own TRFCD. */
const RED_HEX = "c42828";

/** S-52 tokens that must read RED. */
const MOVED_TOKENS = ["CHMGD", "CHMGF", "TRFCF"] as const;
/**
 * Tokens that must never be magenta: the three above plus TRFCD, whose paper
 * (amber caution) and paper2 (the red itself) values are both deliberate and
 * different.
 */
const NO_MAGENTA_TOKENS = [...MOVED_TOKENS, "TRFCD"] as const;
/** Icon roles that must read red: the two whose day hex is `#cf2a8f`. */
const MOVED_ROLES = ["warn-magenta", "obj-magenta"] as const;

/** `rgb(r, g, b)` or `#rrggbb` -> HSV hue in degrees, and saturation. */
function hsv(colour: string): { hue: number; sat: number } {
  const hex = s52ColourToHex(colour);
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  let hue = 0;
  if (d !== 0) {
    if (max === r) hue = ((g - b) / d) % 6;
    else if (max === g) hue = (b - r) / d + 2;
    else hue = (r - g) / d + 4;
    hue *= 60;
    if (hue < 0) hue += 360;
  }
  return { hue, sat: max === 0 ? 0 : d / max };
}

/**
 * Is this a magenta/violet? A saturated hue in [260, 350), wide enough to catch
 * S-52's own values (around 305) and near variants.
 */
function isMagenta(colour: string): boolean {
  const { hue, sat } = hsv(colour);
  return sat > 0.12 && hue >= 260 && hue < 350;
}

/** Is this a red? Within 20 degrees of pure red, and saturated. */
function isRed(colour: string): boolean {
  const { hue, sat } = hsv(colour);
  return sat > 0.2 && (hue <= 20 || hue >= 340);
}

describe("paper/paper2 use no S-52 magenta", () => {
  test("the chart-magenta S-52 tokens read the traffic-separation red", () => {
    for (const palette of INK_ON_PAPER) {
      const C = paletteColors(palette);
      for (const token of MOVED_TOKENS) {
        expect(isRed(C[token]), `${palette}.${token} = ${C[token]}`).toBe(true);
      }
      // CHMGD is the line/boundary ink, so it is the red exactly; CHMGF/TRFCF
      // are fills and are the theme's own pale tint of it. They must not
      // collapse onto CHMGD.
      expect(s52ColourToHex(C.CHMGD)).toBe(RED_HEX);
      expect(C.CHMGF).not.toBe(C.CHMGD);
      expect(C.TRFCF).not.toBe(C.CHMGD);
    }
  });

  test("no restricted/traffic token in either theme sits in the magenta band", () => {
    for (const palette of INK_ON_PAPER) {
      const C = paletteColors(palette);
      for (const token of NO_MAGENTA_TOKENS) {
        expect(isMagenta(C[token]), `${palette}.${token} = ${C[token]}`).toBe(false);
      }
    }
  });

  test("every other theme keeps its magenta", () => {
    // The other themes keep their magenta.
    expect(isMagenta(paletteColors("day").CHMGD)).toBe(true);
    expect(isMagenta(paletteColors("night").CHMGD)).toBe(true);
    expect(isMagenta(paletteColors("graphite").CHMGD)).toBe(true);
  });
});

describe("the artwork follows the tokens, not just the lines and fills", () => {
  test("the two `#cf2a8f` icon roles substitute to red, and nothing magenta survives", () => {
    for (const palette of INK_ON_PAPER) {
      const colors = iconRoleColors(palette);
      for (const role of MOVED_ROLES) {
        expect(colors[role], `${palette} icons.${role}`).toBe(`#${RED_HEX}`);
      }
      // The real substitution, over a document carrying both sentinels as a
      // roles-mode render does.
      const sentinels = ICON_ROLES.filter((r) => (MOVED_ROLES as readonly string[]).includes(r.role));
      expect(sentinels.length).toBe(MOVED_ROLES.length);
      const svg = sentinels.map((r) => `<path fill="${iconRoleSentinel(r.index)}"/>`).join("");
      const painted = substituteIconRoles(svg, colors);
      expect(painted).not.toContain("#fe00");
      for (const m of painted.matchAll(/#[0-9a-f]{6}/gi)) {
        expect(isMagenta(m[0]), `substituted ${m[0]} on ${palette}`).toBe(false);
        expect(isRed(m[0]), `substituted ${m[0]} on ${palette}`).toBe(true);
      }
    }
  });

  test("the `,RRGGBB` icon overrides address the red, not the magenta", () => {
    // The other icon path: chartcore recolours a literal icon to a hex the
    // style build supplies, and that override beats role substitution.
    const CLASSES = ["TSSLPT", "CBLSUB"];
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

    for (const palette of INK_ON_PAPER) {
      const style = buildStyle([SET], { ...DEFAULT_SETTINGS, palette } as never);
      const keys = JSON.stringify(style.layers);
      expect(keys, `${palette} TSS arrow`).toContain(`TSS-arrow,${RED_HEX}`);
      expect(keys, `${palette} cable pattern`).toContain(`cable,${RED_HEX}`);
      // The day magenta must not survive anywhere in the addresses.
      expect(keys).not.toContain(",cf2a8f");
      expect(keys).not.toContain(",b43caa");
    }
  });
});
