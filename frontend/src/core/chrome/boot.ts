// Everything App.tsx does to this device's chrome config between loading it
// from localStorage and the rail reading it, plus one non-reactive DOM read.

import { adoptDefaults, DEFAULT_CHROME, normalize, type ChromeConfig } from "./config";
import type { Registry } from "./registry";
import { adoptShell } from "../shell/config";

/**
 * `adoptDefaults` is not optional: `storedSignal` merges only one level
 * (persist.ts), so a stored config replaces `ChromeConfig.bands` wholesale —
 * without this a widget added later silently never appears.
 */
export const bootChrome = (cfg: ChromeConfig, reg: Registry): ChromeConfig =>
  adoptShell(adoptDefaults(normalize(cfg), reg), reg);

/**
 * First-run default only; the pointer is never consulted again. `density`
 * always starts at `DEFAULT_CHROME.density`; only `pointerCoarse` follows the
 * guess.
 */
export const seedDefaults = (coarse: boolean): ChromeConfig => ({
  ...DEFAULT_CHROME,
  pointerCoarse: coarse,
});

/** Read once at boot, non-reactively — not a `media.ts` live signal, on
 * purpose (see `seedDefaults`). Guarded like `media.ts`'s `query()` since
 * this module is imported by a test with no `window`. */
export const coarsePointer = (): boolean =>
  typeof window !== "undefined" &&
  !!window.matchMedia &&
  window.matchMedia("(pointer: coarse)").matches;
