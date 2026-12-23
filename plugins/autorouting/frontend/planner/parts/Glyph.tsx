// The list's few icons (Lucide's, ISC licence) as one path each: a line of the
// list then changes its icon without being built again.

import type { JSX } from "solid-js";

const PATHS = {
  harbour: "M12 6v16m7-9 2-1a9 9 0 0 1-18 0l2 1m4-2h6M14 4a2 2 0 1 1-4 0a2 2 0 1 1 4 0",
  place: "M20 10c0 4.993-5.539 10.193-7.399 11.799a1 1 0 0 1-1.202 0C9.539 20.193 4 14.993 4 10a8 8 0 0 1 16 0M15 10a3 3 0 1 1-6 0a3 3 0 1 1 6 0",
  route: "M9 19h8.5a3.5 3.5 0 0 0 0-7h-11a3.5 3.5 0 0 1 0-7H15M9 19a3 3 0 1 1-6 0a3 3 0 1 1 6 0M21 5a3 3 0 1 1-6 0a3 3 0 1 1 6 0",
  boat: "M10 2v15M7 22a4 4 0 0 1-4-4 1 1 0 0 1 1-1h16a1 1 0 0 1 1 1 4 4 0 0 1-4 4zM9.159 2.46a1 1 0 0 1 1.521-.193l9.977 8.98A1 1 0 0 1 20 13H4a1 1 0 0 1-.824-1.567z",
  reverse: "m21 16-4 4-4-4M17 20V4M3 8l4-4 4 4M7 4v16",
} as const;
export type GlyphName = keyof typeof PATHS;

export function Glyph(p: { name: GlyphName; size: number }): JSX.Element {
  return (
    <svg width={p.size} height={p.size} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d={PATHS[p.name]} />
    </svg>
  );
}
