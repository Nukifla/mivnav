// The JS half of the palette switch: mirrors `ChartSettings.palette` onto
// `:root[data-palette]` so CSS (which can't read a Solid signal) can theme the
// app around the chart.

import { createEffect } from "solid-js";
import { rememberSplashColors } from "../splash";
import { DAY, PALETTES, type Palette } from "./colors";

/** Until this runs, and without a server, the `@theme static` block in index.css
 * (Day) applies. */
export function applyPalette(palette: () => Palette): void {
  createEffect(() => {
    const root = document.documentElement;
    root.dataset.palette = palette();
    // Next boot's splash paints in this palette (core/splash.ts).
    rememberSplashColors();
  });
}

/**
 * Inverse of `applyPalette`, for the sector-lights overlay. Prefer
 * `settings.palette` for anything new.
 */
export function currentPalette(): Palette {
  const attr = document.documentElement.dataset.palette;
  return (PALETTES as readonly string[]).includes(attr ?? "") ? (attr as Palette) : DAY;
}
