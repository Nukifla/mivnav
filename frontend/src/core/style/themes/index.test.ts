/**
 * The theme set, and the two agreements it has to keep. The themes are JSON in
 * the Python backend, which also generates the per-palette CSS from them (`GET
 * /api/themes.css`).
 * - The bundle does not drift. `bundled.generated.ts` is the offline /
 *   first-paint fallback, baked from
 *   `backend/mivnav/features/themes/data/*.json` by
 *   `tools/themes/build-theme-bundle.ts`. Re-run that script after editing a
 *   theme JSON.
 * - The two halves of a theme agree. `overlay.accent` and `routeOverlay.route`
 *   exist because a MapLibre paint property and an SVG stroke cannot resolve a
 *   CSS var; `chrome.accent` and `chrome.route` are the same colours for the
 *   CSS.
 * Day's `chrome` block is checked against `index.css` as well: Tailwind's
 * `@theme static` needs those tokens at build time, so the backend emits no day
 * block.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readThemeJson } from "../../../../tools/themes/build-theme-bundle";
import { s52ColourToHex } from "../colors";
import { BUNDLED_THEMES } from "./bundled.generated";
import { THEMES } from "./index";
import { resetThemes, setThemes, themeList } from "./source";

// The dropdown order: the day/dusk/night roles first (`paper2`, `graphite2`,
// `night`), then the rest. `day` and `dusk` are the S-52 tables, offered as
// "S52-Day" and "S52-Dusk".
const EXPECTED_IDS = [
  "paper2",
  "graphite2",
  "night",
  "day",
  "dusk",
  "whiteback",
  "blackback",
  "slick",
  "paper",
  "graphite",
  "sunset",
  "vintage",
  "modern-paper-2",
  "modern-paper-2-night-dim",
  "modern-paper-2-night-red",
  "modern-paper-2-moonlight",
  "coastal",
];

describe("the bundled fallback matches the backend's theme JSON", () => {
  const json = readThemeJson();

  test("same themes, same order", () => {
    expect(BUNDLED_THEMES.map((t) => t.id)).toEqual(json.map((t) => t.id as string));
    // The order is a contract: the Settings dropdown offers palettes in it.
    expect(BUNDLED_THEMES.map((t) => t.id)).toEqual(EXPECTED_IDS);
  });

  test("byte-for-byte the same values — re-run `bun run themes` after editing a theme", () => {
    // Deep-equal over the parsed objects, not the file text: this must fail on
    // a changed colour and not on a reformat.
    expect(JSON.parse(JSON.stringify(BUNDLED_THEMES))).toEqual(json);
  });

  test("an absent optional knob stays ABSENT, not defaulted", () => {
    // `chartStyle.ts`'s `rasterPaint` must produce no keys at all for a bright
    // theme. A generator that filled these in with neutral values would break
    // that silently.
    const day = BUNDLED_THEMES.find((t) => t.id === "day")!;
    expect(day.rasterDim).toBeUndefined();
    expect(day.basemapTint).toBeUndefined();
    expect(day.contourWidth).toBeUndefined();
    expect(day.fonts).toBeUndefined();
  });
});

describe("every colour in every theme is written the same way", () => {
  // One notation for every theme colour: hex, 8 digits where the value has
  // alpha. Backend twin:
  // `test_every_colour_in_every_theme_is_written_the_same_way`. Checked here
  // too because `bundled.generated.ts` is what the app paints from before the
  // backend answers.
  const COLOUR = /^#(?:[0-9a-f]{6}|[0-9a-f]{8})$/;
  /** The only strings a theme holds that are not colours. */
  const NON_COLOUR = new Set(["id", "label", "spritePrefix", "fonts.upright[]", "fonts.italic[]", "fonts.all[]"]);

  function strings(node: unknown, path = ""): [string, string][] {
    if (typeof node === "string") return [[path, node]];
    if (Array.isArray(node)) return node.flatMap((v) => strings(v, `${path}[]`));
    if (node && typeof node === "object") {
      return Object.entries(node).flatMap(([k, v]) => strings(v, path ? `${path}.${k}` : k));
    }
    return [];
  }

  const colourValues = (t: unknown) => strings(t).filter(([path]) => !NON_COLOUR.has(path));

  for (const t of BUNDLED_THEMES) {
    test(`${t.id}`, () => {
      const values = colourValues(t);
      expect(values.length).toBeGreaterThan(0);
      for (const [path, value] of values) expect(value, `${t.id}.${path}`).toMatch(COLOUR);
    });
  }

  test("every one of them parses, and the alpha-bearing ones kept their alpha", () => {
    // The notation also has to be one the code can read. `s52ColourToHex` is
    // the shared parser and it throws on anything else.
    let withAlpha = 0;
    for (const t of BUNDLED_THEMES) {
      for (const [path, value] of colourValues(t)) {
        expect(s52ColourToHex(value), `${t.id}.${path}`).toBe(value.slice(1, 7));
        if (value.length === 9) withAlpha++;
      }
    }
    // The alpha-bearing paths (chrome.shadow, the two overlay halos,
    // basemap.placeHalo, textHalo.color) across the themes that declare them.
    // 8-bit alpha quantizes (0.9 becomes 0xe6/255 = 0.90196), so what is pinned
    // is that the alpha is there, not its exact value.
    expect(withAlpha).toBe(81);
  });
});

describe("a theme's chart half and chrome half describe the same theme", () => {
  for (const t of BUNDLED_THEMES) {
    test(`${t.id}: chrome.accent === overlay.accent`, () => {
      expect(t.chrome.accent).toBe(t.overlay.accent);
    });
    test(`${t.id}: chrome.route === routeOverlay.route`, () => {
      expect(t.chrome.route).toBe(t.routeOverlay.route);
    });
  }
});

describe("day's chrome is index.css's @theme static block", () => {
  // The one palette the backend emits no CSS for: Tailwind only generates
  // utilities from tokens that exist as real CSS at build time, so day's values
  // are declared there, and are also the first-paint and backend-unreachable
  // fallback.
  const css = readFileSync(join(import.meta.dir, "..", "..", "..", "index.css"), "utf8").replace(
    /\/\*[\s\S]*?\*\//g,
    "",
  );
  const open = css.indexOf("{", css.search(/@theme static\s*\{/));
  const body = css.slice(open + 1, css.indexOf("}", open));
  const vars: Record<string, string> = {};
  for (const m of body.matchAll(/--color-([a-z0-9-]+):\s*([^;]+);/g)) vars[m[1]] = m[2].trim();
  const day = BUNDLED_THEMES.find((t) => t.id === "day")!;

  test("every chrome token day.json declares is in the block, with the same value", () => {
    for (const [token, value] of Object.entries(day.chrome)) {
      expect(vars[token], `--color-${token}`).toBe(value);
    }
  });

  test("the per-palette blocks are not in index.css", () => {
    // They are served by `GET /api/themes.css`. A copy here would win or lose
    // the cascade by file order, and would ignore an edited theme.
    expect(css).not.toContain(':root[data-palette="night"]');
    expect(css).not.toContain("maplibregl-ctrl-icon");
  });
});

describe("the live set replaces the bundle wholesale", () => {
  test("THEMES and its derived maps are rebuilt in place", () => {
    const fake = BUNDLED_THEMES.map((t) => (t.id === "night" ? { ...t, canvas: "rgb(1, 2, 3)" } : t));
    try {
      expect(setThemes(fake)).toBe(true);
      expect(THEMES.find((t) => t.id === "night")!.canvas).toBe("rgb(1, 2, 3)");
      // Resolved copies of the payload, not the payload's own objects:
      // `source.ts` fills in the six derived icon roles on the way in
      // (`derivedIcons.ts`).
      expect(themeList().map((t) => t.id)).toEqual(fake.map((t) => t.id));
      expect(themeList()[0]).not.toBe(fake[0]);
    } finally {
      resetThemes();
    }
    expect(THEMES.find((t) => t.id === "night")!.canvas).not.toBe("rgb(1, 2, 3)");
  });

  test("a payload that is not a usable theme array is refused outright", () => {
    // All-or-nothing: a theme half from JSON and half from the bundle is a
    // palette nobody authored.
    for (const bad of [null, [], {}, [{ id: "x" }], [{ ...BUNDLED_THEMES[0], s52: undefined }]]) {
      expect(setThemes(bad)).toBe(false);
    }
    expect(THEMES.length).toBe(EXPECTED_IDS.length);
  });
});
