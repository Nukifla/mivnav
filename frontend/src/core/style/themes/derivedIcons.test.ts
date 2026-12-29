/**
 * Six icon roles are the theme's own S-52 token.
 * - Every resolved theme's six roles equal its own S-52 token. Resolved, not
 *   `BUNDLED_THEMES`: the bundle is the JSON, which doesn't carry these keys,
 *   so a test over it would pass vacuously.
 * - No theme JSON on disk authors one, so the two can't drift apart.
 * - Every resolved theme still answers all 35 roles. A role without a value
 *   keeps its raw `#fe00XX` sentinel, which is a broken icon.
 */
import { describe, expect, test } from "bun:test";
import { readThemeJson } from "../../../../tools/themes/build-theme-bundle";
import { ICON_ROLES } from "./iconRoles";
import {
  DERIVED_ICON_ROLES,
  DERIVED_ICON_ROLE_NAMES,
  derivedIconRoles,
  resolveTheme,
  s52TokenToIconHex,
} from "./derivedIcons";
import { themeList } from "./source";

describe("every theme's derived icon roles are its S-52 tokens", () => {
  for (const theme of themeList()) {
    for (const role of DERIVED_ICON_ROLE_NAMES) {
      const token = DERIVED_ICON_ROLES[role];
      test(`${theme.id}: icons.${role} === s52.${token}`, () => {
        expect(theme.icons[role]).toBe(s52TokenToIconHex(theme.s52[token])!);
      });
    }
  }

  test("day's icons use its own tokens, not the artwork colours", () => {
    // These are the presentation library's artwork colours, not day's display
    // palette.
    const day = themeList().find((t) => t.id === "modern-paper-2")!;
    expect(day.icons["lit-red"]).not.toBe("#d92b2b");
    expect(day.icons["lit-green"]).not.toBe("#128a45");
    expect(day.icons["lit-yellow"]).not.toBe("#f2c21a");
    expect(day.icons["obj-magenta"]).not.toBe("#cf2a8f");
  });

  test("the two role pairs that share a token resolve to one value", () => {
    // `lit-white`/`lit-yellow` are both LITYW, `obj-magenta`/`warn-magenta`
    // both CHMGD; splitting them would need a second token.
    for (const t of themeList()) {
      expect(t.icons["lit-white"], t.id).toBe(t.icons["lit-yellow"]);
      expect(t.icons["obj-magenta"], t.id).toBe(t.icons["warn-magenta"]);
    }
  });
});

describe("the six are not authored anywhere", () => {
  const json = readThemeJson();

  test("no theme JSON spells one out", () => {
    for (const t of json) {
      const icons = t.icons as Record<string, string>;
      for (const role of DERIVED_ICON_ROLE_NAMES) expect(role in icons, `${t.id as string}.${role}`).toBe(false);
    }
  });

  test("each theme JSON authors exactly the other 29 roles", () => {
    const authored = ICON_ROLES.map((r) => r.role).filter(
      (r) => !(DERIVED_ICON_ROLE_NAMES as readonly string[]).includes(r),
    );
    expect(authored.length).toBe(29);
    for (const t of json) expect(Object.keys(t.icons as object).sort(), t.id as string).toEqual([...authored].sort());
  });
});

describe("a resolved theme answers every role", () => {
  const all = ICON_ROLES.map((r) => r.role);
  for (const theme of themeList()) {
    test(`${theme.id}: all 35 roles present, none a sentinel`, () => {
      expect(Object.keys(theme.icons).sort()).toEqual([...all].sort());
      for (const role of all) expect(theme.icons[role], role).toMatch(/^#[0-9a-f]{6}$|^rgba?\(/i);
    });
  }
});

describe("a theme whose S-52 table cannot answer still resolves", () => {
  // The one way a derived role can go missing: a hand-edited
  // ~/.config/mivnav/themes/*.json with a mistyped token. That passes
  // `source.ts`'s `isUsable` (which checks `s52` is there, not that it is
  // complete), so the floor has to be in `resolveTheme`.
  test("a mistyped token falls back to the artwork hex, never to a raw sentinel", () => {
    const day = themeList().find((t) => t.id === "modern-paper-2")!;
    // As authored: without the six, as in a theme file.
    const icons = Object.fromEntries(
      Object.entries(day.icons).filter(([role]) => !(DERIVED_ICON_ROLE_NAMES as readonly string[]).includes(role)),
    );
    const broken = resolveTheme({ ...day, icons, s52: { ...day.s52, LITRD: "#c5", CHMGD: "" } } as never);
    expect(Object.keys(broken.icons).length).toBe(35);
    for (const [role, hex] of Object.entries(broken.icons)) expect(hex, role).not.toContain("#fe00");
    expect(broken.icons["lit-red"]).toBe(ICON_ROLES.find((r) => r.role === "lit-red")!.day);
    expect(broken.icons["obj-magenta"]).toBe(ICON_ROLES.find((r) => r.role === "obj-magenta")!.day);
    // The tokens that did parse still win over the floor.
    expect(broken.icons["lit-green"]).toBe(day.icons["lit-green"]);
  });
});

describe("s52TokenToIconHex", () => {
  test("the S-52 table's own rgb() notation becomes a hex triple", () => {
    expect(s52TokenToIconHex("rgb(241, 84, 105)")).toBe("#f15469");
    expect(s52TokenToIconHex("rgb(7,7,7)")).toBe("#070707");
  });

  test("a hand-typed hex (the theme editor's free-text S-52 rows) passes through, normalised", () => {
    expect(s52TokenToIconHex("#C545C3")).toBe("#c545c3");
    expect(s52TokenToIconHex("#abc")).toBe("#aabbcc");
  });

  test("an unparseable value yields no entry rather than a broken paint value", () => {
    // Mid-keystroke in the theme editor. The role then keeps the value it had,
    // the same one `paletteColors` is giving the chart.
    expect(s52TokenToIconHex("#c5")).toBeUndefined();
    expect(s52TokenToIconHex(undefined)).toBeUndefined();
    expect(Object.keys(derivedIconRoles({ LITRD: "#c5" } as never))).toEqual([]);
  });
});
