// Which tiles to load before anyone asks for them. Pure: camera in, tile list
// out, most wanted first. tileAhead.ts feeds it and does the loading.
// See docs/architecture/smooth-map.md.

/** World coordinates: 0..1 across the map, x west→east, y north→south. */
export interface View {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  zoom: number;
}

/** World units (and zoom levels) per second. */
export interface Motion {
  vx: number;
  vy: number;
  vz: number;
}

export interface TileRef {
  z: number;
  x: number;
  y: number;
}

/** How far ahead a moving chart is loaded: a cold tile takes about this long. */
export const LEAD_S = 0.6;
/** Slower than this many CSS px/s (following the boat) counts as standing still. */
export const STILL_PX_S = 60;
const STILL_ZOOM_S = 0.15;
/** MapLibre draws a vector tile this many CSS px wide at its own zoom. */
const TILE_PX = 512;

const worldPx = (zoom: number) => TILE_PX * 2 ** zoom;

export function isStill(view: View, m: Motion): boolean {
  return Math.hypot(m.vx, m.vy) * worldPx(view.zoom) < STILL_PX_S && Math.abs(m.vz) < STILL_ZOOM_S;
}

/** Every tile at `z` touching the box, nearest its centre first. */
export function tilesIn(box: Omit<View, "zoom">, z: number): TileRef[] {
  const n = 2 ** z;
  const cx = ((box.x0 + box.x1) / 2) * n - 0.5;
  const cy = ((box.y0 + box.y1) / 2) * n - 0.5;
  const out: TileRef[] = [];
  const yMax = Math.min(n - 1, Math.floor(box.y1 * n));
  for (let y = Math.max(0, Math.floor(box.y0 * n)); y <= yMax; y++) {
    for (let x = Math.floor(box.x0 * n); x <= Math.floor(box.x1 * n); x++) out.push({ z, x, y });
  }
  const d = (t: TileRef) => (t.x - cx) ** 2 + (t.y - cy) ** 2;
  return out.sort((a, b) => d(a) - d(b));
}

/** Grow (k > 1) or shrink the view about its centre. */
function scaled(v: View, k: number): View {
  const cx = (v.x0 + v.x1) / 2;
  const cy = (v.y0 + v.y1) / 2;
  const w = ((v.x1 - v.x0) / 2) * k;
  const h = ((v.y1 - v.y0) / 2) * k;
  return { x0: cx - w, x1: cx + w, y0: cy - h, y1: cy + h, zoom: v.zoom };
}

/**
 * Moving: where the view will be in {@link LEAD_S}, and a coarse tile under it
 * so there is something to show if even that is too late. Still: the coarse
 * tiles, a ring around the view, then one zoom out and one zoom in.
 *
 * Tiles of the current view itself are included; the caller skips what it has.
 */
export function planTiles(view: View, motion: Motion, minzoom: number, maxzoom: number): TileRef[] {
  const level = (z: number) => Math.max(minzoom, Math.min(maxzoom, Math.floor(z)));
  const z = level(view.zoom);
  const out: TileRef[] = [];
  const seen = new Set<string>();
  const add = (tiles: TileRef[]) => {
    for (const t of tiles) {
      const key = `${t.z}/${t.x}/${t.y}`;
      if (!seen.has(key)) {
        seen.add(key);
        out.push(t);
      }
    }
  };

  if (!isStill(view, motion)) {
    const dx = motion.vx * LEAD_S;
    const dy = motion.vy * LEAD_S;
    const dz = Math.max(-2, Math.min(2, motion.vz * LEAD_S));
    const there = scaled({ x0: view.x0 + dx, x1: view.x1 + dx, y0: view.y0 + dy, y1: view.y1 + dy, zoom: view.zoom + dz }, 2 ** -dz);
    // The coarse one first: it is one or two tiles and covers all of it.
    add(tilesIn(there, level(there.zoom - 2)));
    // Halfway too, or a fast flick arrives over ground nobody loaded.
    const half = { ...view, x0: view.x0 + dx / 2, x1: view.x1 + dx / 2, y0: view.y0 + dy / 2, y1: view.y1 + dy / 2 };
    if (dz === 0 || Math.abs(motion.vz) < STILL_ZOOM_S) add(tilesIn(half, z));
    add(tilesIn(there, level(there.zoom)));
    return out;
  }

  add(tilesIn(scaled(view, 2), level(view.zoom - 2)));
  add(tilesIn(scaled(view, 1.7), z));
  add(tilesIn(scaled(view, 2), level(view.zoom - 1)));
  add(tilesIn(scaled(view, 0.6), level(view.zoom + 1)));
  add(tilesIn(scaled(view, 3), level(view.zoom - 4)));
  return out;
}
