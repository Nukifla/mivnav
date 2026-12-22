// A GeoJSON source only gets tiles where it has something to draw.
//
// MapLibre cuts every GeoJSON source into tiles for the whole view, empty or
// not, on every pan and zoom step. We have ~20 (route, anchor, MOB, marks, …),
// nearly all empty or a few points: a short drag needed 17 chart and basemap
// tiles and started 183. Each costs a worker round trip in the same queues the
// chart tiles wait in. `Source.hasTile` is MapLibre's own hook for "nothing
// there"; vector sources use it for their bounds.

import type { Map as MLMap } from "maplibre-gl";

/** World coordinates 0..1, or null for nothing at all. */
export type Extent = { x0: number; y0: number; x1: number; y1: number } | null;

const EVERYWHERE = { x0: -Infinity, y0: -Infinity, x1: Infinity, y1: Infinity };

/** Where the data is. Anything that can't be told (a URL) is everywhere. */
export function extentOf(data: unknown): Extent {
  if (typeof data !== "object" || data === null) return EVERYWHERE;
  let w = Infinity;
  let s = Infinity;
  let e = -Infinity;
  let n = -Infinity;
  const coords = (c: unknown): void => {
    if (!Array.isArray(c)) return;
    if (typeof c[0] === "number") {
      w = Math.min(w, c[0]);
      e = Math.max(e, c[0]);
      s = Math.min(s, c[1] as number);
      n = Math.max(n, c[1] as number);
    } else for (const x of c) coords(x);
  };
  const walk = (g: { type?: string; features?: unknown[]; geometries?: unknown[]; geometry?: unknown; coordinates?: unknown } | null): void => {
    if (!g) return;
    if (g.features) for (const f of g.features) walk(f as never);
    else if (g.geometries) for (const x of g.geometries) walk(x as never);
    else if (g.type === "Feature") walk(g.geometry as never);
    else coords(g.coordinates);
  };
  walk(data);
  if (w > e) return null;
  // Across the antimeridian the tiles are on both edges of the world.
  if (w < -180 || e > 180) return { ...EVERYWHERE };
  const y = (lat: number) => {
    const l = Math.max(-85.06, Math.min(85.06, lat));
    return (1 - Math.asinh(Math.tan((l * Math.PI) / 180)) / Math.PI) / 2;
  };
  return { x0: (w + 180) / 360, x1: (e + 180) / 360, y0: y(n), y1: y(s) };
}

const union = (a: Extent, b: Extent): Extent =>
  !a ? b : !b ? a : { x0: Math.min(a.x0, b.x0), y0: Math.min(a.y0, b.y0), x1: Math.max(a.x1, b.x1), y1: Math.max(a.y1, b.y1) };

/** Tiles of slack around the data: a symbol reaches outside the tile its point
 * is in, and a boat about to cross into the next tile should find it loaded. */
const SLACK = 0.5;

export function touches(extent: Extent, z: number, x: number, y: number): boolean {
  if (!extent) return false;
  const n = 2 ** z;
  return (
    x + 1 + SLACK >= extent.x0 * n && x - SLACK <= extent.x1 * n && y + 1 + SLACK >= extent.y0 * n && y - SLACK <= extent.y1 * n
  );
}

/** How long the old extent stays good after a change, so what moved is not
 * dropped from its old tile before the new one is in. */
const OVERLAP_MS = 1000;

interface GeoSource {
  type: string;
  setData(data: unknown, ...rest: unknown[]): unknown;
  updateData?: unknown;
  hasTile?(id: { canonical: { z: number; x: number; y: number } }): boolean;
}

interface TileManager {
  _updated?: boolean;
  _inViewTiles?: { getAllIds?(): string[] };
  update?(...args: unknown[]): void;
}

function makeSparse(src: GeoSource, data: unknown, tm: TileManager | undefined): void {
  let extent = extentOf(data);
  let old: Extent = null;
  let changedAt = 0;
  const setData = src.setData;
  src.setData = function (d, ...rest) {
    const now = performance.now();
    old = now - changedAt < OVERLAP_MS ? union(old, extent) : extent;
    changedAt = now;
    extent = extentOf(d);
    return setData.call(this, d, ...rest);
  };
  src.hasTile = ({ canonical: { z, x, y } }) =>
    touches(extent, z, x, y) || (performance.now() - changedAt < OVERLAP_MS && touches(old, z, x, y));
  // A source with nothing in it needn't look for its tiles every frame either.
  // The first look is MapLibre's own: that is what makes the source "loaded".
  const update = tm?.update;
  if (!tm || !update || !tm._inViewTiles?.getAllIds) return;
  tm.update = function (...args) {
    const empty = extent === null && (old === null || performance.now() - changedAt >= OVERLAP_MS);
    if (empty && tm._updated && tm._inViewTiles!.getAllIds!().length === 0) return;
    update.apply(this, args);
  };
}

/** From here on, every GeoJSON source added to `map` is sparse. */
export function sparseGeojson(map: MLMap): void {
  const addSource = map.addSource;
  map.addSource = function (id, spec) {
    const out = addSource.call(this, id, spec);
    const src = map.getSource(id) as unknown as GeoSource | undefined;
    if (spec.type === "geojson" && src?.setData) {
      makeSparse(src, spec.data, (map.style as unknown as { tileManagers?: Record<string, TileManager> } | undefined)?.tileManagers?.[id]);
    }
    return out;
  };
}
