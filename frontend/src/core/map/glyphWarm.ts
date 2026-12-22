// Load last time's label fonts as the map is created.
//
// MapLibre asks for a font range when the first tile needs it, and then every
// worker waits: the answer comes through the main thread, at its busiest. The
// same few ranges are needed at every start, so have them ready by then.

import type { Map as MLMap } from "maplibre-gl";
import { remember, remembered } from "../bootMemory";

interface GlyphManager {
  setURL(url: string): void;
  getGlyphs(glyphs: Record<string, number[]>): Promise<unknown>;
  entries: Record<string, { ranges?: Record<number, boolean> }>;
}

/** Font stack -> the ranges (of 256 code points) it was used for. */
type Ranges = Record<string, number[]>;

const KEY = "glyphs";
/** When this session's list is taken: after the first screen is drawn. */
const SETTLED_MS = 10_000;

export function warmGlyphs(map: MLMap, url: string | undefined): () => void {
  const glyphs = (map as unknown as { style?: { glyphManager?: GlyphManager } }).style?.glyphManager;
  if (!glyphs?.getGlyphs || !url) return () => {};

  const last = remembered<Ranges>(KEY);
  if (last) {
    glyphs.setURL(url); // what loading the style does, a little later
    const wanted = Object.entries(last).map(([stack, ranges]) => [stack, ranges.map((r) => r * 256 + 32)]);
    glyphs.getGlyphs(Object.fromEntries(wanted)).catch(() => {}); // then a tile asks again
  }

  const timer = setTimeout(() => {
    const used = Object.entries(glyphs.entries).map(([stack, e]) => [stack, Object.keys(e.ranges ?? {}).map(Number)]);
    if (used.length > 0) remember(KEY, Object.fromEntries(used));
  }, SETTLED_MS);
  return () => clearTimeout(timer);
}
