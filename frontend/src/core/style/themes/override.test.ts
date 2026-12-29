/**
 * The session-only theme-override signal: a field only applies to the palette
 * it targets, switching palettes starts fresh, and clearing only clears the
 * palette it was asked to.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { clearThemeOverride, getThemeOverride, overrideField, setThemeOverrideField } from "./override";

// The signal is a module-level singleton, so tests reset it explicitly.
beforeEach(() => {
  clearThemeOverride("modern-paper-2");
  clearThemeOverride("modern-paper-2-night-red");
});

describe("theme override", () => {
  test("starts empty", () => {
    expect(getThemeOverride()).toBeNull();
    expect(overrideField("modern-paper-2", "overlay")).toBeUndefined();
  });

  test("a field set for one palette is visible only under that palette", () => {
    setThemeOverrideField("modern-paper-2", "overlay", { accent: "#ff0000", halo: "#fff", markerHalo: "#fff" });
    expect(overrideField("modern-paper-2", "overlay")).toEqual({ accent: "#ff0000", halo: "#fff", markerHalo: "#fff" });
    expect(overrideField("modern-paper-2-night-red", "overlay")).toBeUndefined();
  });

  test("setting a second field keeps the first (same palette)", () => {
    setThemeOverrideField("modern-paper-2", "canvas", "#123456");
    setThemeOverrideField("modern-paper-2", "overlay", { accent: "#ff0000", halo: "#fff", markerHalo: "#fff" });
    expect(overrideField("modern-paper-2", "canvas")).toBe("#123456");
    expect(overrideField("modern-paper-2", "overlay")).toBeDefined();
  });

  test("switching the target palette starts a fresh patch, dropping the old one", () => {
    setThemeOverrideField("modern-paper-2", "canvas", "#123456");
    setThemeOverrideField("modern-paper-2-night-red", "canvas", "#000000");
    expect(overrideField("modern-paper-2", "canvas")).toBeUndefined();
    expect(overrideField("modern-paper-2-night-red", "canvas")).toBe("#000000");
  });

  test("clearThemeOverride only clears the palette it names", () => {
    setThemeOverrideField("modern-paper-2", "canvas", "#123456");
    clearThemeOverride("modern-paper-2-night-red"); // different palette — no-op
    expect(overrideField("modern-paper-2", "canvas")).toBe("#123456");
    clearThemeOverride("modern-paper-2");
    expect(overrideField("modern-paper-2", "canvas")).toBeUndefined();
    expect(getThemeOverride()).toBeNull();
  });
});
