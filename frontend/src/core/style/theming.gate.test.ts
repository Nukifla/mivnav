// The theming gate: every surface reads design tokens and nothing hardcodes a
// colour outside the token layer. Fails on two things:
// - raw hex literals anywhere in product source except the allowlist.
//   MapLibre-paint / Canvas / SVG values cannot read a CSS var, so those
//   literals live in `style/colors.ts`;
// - `text-white` / `text-black` in product source, which should be
//   --color-alarm-fg / --color-on-scrim.
// Not checked:
// - arbitrary text sizes (`text-[11px]` &c);
// - `bg-black/*` scrims: dimming overlays, not text on a fill;
// - CSS: the @theme tokens in `index.css` are hex. Only .ts/.tsx is scanned.
// Allowlist:
// - `style/colors.ts`: hex that isn't one theme's own (marker/debug/grid
//   literals).
// - `style/themes/*.ts`: `bundled.generated.ts` (the offline/first-paint copy
//   of the backend's theme JSON) and `iconRoles.ts` (the role vocabulary from
//   chartcore's `icon-roles.json`). Nothing hand-written there may add hex.
// - `style/s52Tables.generated.ts`: machine-generated S-52 tables.
// - `*.test.ts` / `*.test.tsx`: tests assert on concrete values, and render no
//   UI.

import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const SRC_ROOT = join(import.meta.dir, "..", "..");

/** Files (relative to src/) where hex is allowed, and the one directory
 * (relative to src/, trailing slash) where every file in it is allowed. */
const HEX_ALLOWLIST = new Set(["core/style/colors.ts", "core/style/s52Tables.generated.ts"]);
const HEX_ALLOWLIST_DIRS = ["core/style/themes/"];
const hexAllowed = (rel: string): boolean =>
  HEX_ALLOWLIST.has(rel) || HEX_ALLOWLIST_DIRS.some((dir) => rel.startsWith(dir));

/** A hex colour literal: #rgb, #rgba, #rrggbb or #rrggbbaa, word-bounded so it
 *  does not catch `#privateField` or a `#fragment` in a URL. */
const HEX_RE = /#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})\b/g;

/** The raw on-fill colour classes the gate forbids. */
const COLOR_CLASS_RE = /\btext-(?:white|black)\b/g;

/**
 * Strip `//` and block comments so hex/classes that appear only in comments are
 * not flagged, while keeping string contents: a hex inside a string is code and
 * must be caught. Newlines are preserved so reported line numbers hold. A small
 * hand tokenizer, because comment vs string vs template needs state.
 */
function stripComments(src: string): string {
  let out = "";
  let mode: "code" | "line" | "block" | "sq" | "dq" | "tpl" = "code";
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    const c2 = src[i + 1];
    switch (mode) {
      case "code":
        if (c === "/" && c2 === "/") { mode = "line"; i++; }
        else if (c === "/" && c2 === "*") { mode = "block"; i++; }
        else if (c === "'") { mode = "sq"; out += c; }
        else if (c === '"') { mode = "dq"; out += c; }
        else if (c === "`") { mode = "tpl"; out += c; }
        else out += c;
        break;
      case "line":
        if (c === "\n") { mode = "code"; out += c; }
        break;
      case "block":
        if (c === "*" && c2 === "/") { mode = "code"; i++; }
        else if (c === "\n") out += c;
        break;
      case "sq":
      case "dq":
      case "tpl": {
        const q = mode === "sq" ? "'" : mode === "dq" ? '"' : "`";
        out += c;
        if (c === "\\") { out += c2 ?? ""; i++; }
        else if (c === q) mode = "code";
        break;
      }
    }
  }
  return out;
}

interface Hit {
  readonly line: number;
  readonly text: string;
}

/** Every match of `re` in `code` (comment-stripped), with 1-based line numbers. */
function scan(code: string, re: RegExp): Hit[] {
  const stripped = stripComments(code);
  const hits: Hit[] = [];
  const rx = new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g");
  let m: RegExpExecArray | null;
  while ((m = rx.exec(stripped)) !== null) {
    const line = stripped.slice(0, m.index).split("\n").length;
    hits.push({ line, text: m[0] });
  }
  return hits;
}

/** All .ts/.tsx under src/, excluding test files, as paths relative to src/. */
function sourceFiles(): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, ent.name);
      if (ent.isDirectory()) {
        if (ent.name === "node_modules") continue;
        walk(abs);
      } else if (/\.tsx?$/.test(ent.name) && !/\.test\.tsx?$/.test(ent.name)) {
        found.push(relative(SRC_ROOT, abs));
      }
    }
  };
  walk(SRC_ROOT);
  return found;
}

describe("theming gate (RATCHET color half)", () => {
  const files = sourceFiles();

  test("finds source files to scan", () => {
    expect(files.length).toBeGreaterThan(20);
  });

  test("no hex literal outside style/colors.ts or style/themes/", () => {
    const offenders: string[] = [];
    for (const rel of files) {
      if (hexAllowed(rel.split("\\").join("/"))) continue;
      const code = readFileSync(join(SRC_ROOT, rel), "utf8");
      for (const hit of scan(code, HEX_RE)) {
        offenders.push(`${rel}:${hit.line} — ${hit.text}`);
      }
    }
    if (offenders.length) {
      throw new Error(
        `Hex must live only in style/colors.ts. Move these into the palette and import them back:\n  ` +
          offenders.join("\n  "),
      );
    }
  });

  test("no text-white / text-black (use --color-alarm-fg / --color-on-scrim)", () => {
    const offenders: string[] = [];
    for (const rel of files) {
      const code = readFileSync(join(SRC_ROOT, rel), "utf8");
      for (const hit of scan(code, COLOR_CLASS_RE)) {
        offenders.push(`${rel}:${hit.line} — ${hit.text}`);
      }
    }
    if (offenders.length) {
      throw new Error(
        `Raw on-fill colour class. Use an on-fill token class (text-alarm-fg, text-on-scrim, …):\n  ` +
          offenders.join("\n  "),
      );
    }
  });

  // The detector itself, on planted violations, so a green suite proves the
  // gate can fail.
  describe("the detector catches planted violations", () => {
    test("hex in a string is caught", () => {
      expect(scan('const c = "#abc123";', HEX_RE).map((h) => h.text)).toEqual(["#abc123"]);
      expect(scan('el.style.color = "#fff";', HEX_RE).map((h) => h.text)).toEqual(["#fff"]);
      expect(scan('const c = `stroke="#c800c8"`;', HEX_RE).map((h) => h.text)).toEqual(["#c800c8"]);
    });
    test("hex in a comment is ignored", () => {
      expect(scan("// was #ffffff, now a token", HEX_RE)).toHaveLength(0);
      expect(scan("/* #080c10 on #1d2830 */", HEX_RE)).toHaveLength(0);
    });
    test("non-colour # is not a false positive", () => {
      expect(scan("class Foo { #field = 1; }", HEX_RE)).toHaveLength(0);
      expect(scan('const u = "https://x/y#faq";', HEX_RE)).toHaveLength(0);
    });
    test("text-white / text-black in a class is caught", () => {
      expect(scan('<div class="p-2 text-white" />', COLOR_CLASS_RE).map((h) => h.text)).toEqual([
        "text-white",
      ]);
      expect(scan('<div class="text-black" />', COLOR_CLASS_RE)).toHaveLength(1);
      // A token class is fine.
      expect(scan('<div class="text-alarm-fg" />', COLOR_CLASS_RE)).toHaveLength(0);
    });
  });
});
