// Makes the chart be there before you look at it. MapLibre loads a tile when it
// comes into view and shows nothing until it arrives, even if a coarser tile of
// the same place sits in its own cache. This adds, for the chart and basemap:
//
//   1. stand-ins: cached coarser or finer tiles fill a gap until the real one is in;
//   2. loading ahead of a moving chart and around a still one (tilePlan.ts);
//   3. getting what came in ready bit by bit (spreadUpload.ts).
//
// It hooks TileManager._updateRetainedTiles, which is not public API. If a
// MapLibre upgrade moves it, `loadTilesAhead` does nothing and the map is
// plain MapLibre again; smoothMap.test.ts fails to say so.
// See docs/architecture/smooth-map.md.

import type { Map as MLMap } from "maplibre-gl";
import { SpreadUpload, type UploadTile } from "./spreadUpload";
import { isStill, planTiles, type Motion, type TileRef, type View } from "./tilePlan";

/** The parts of MapLibre 5.24's OverscaledTileID / Tile / TileManager used here. */
interface TileID {
  key: string;
  overscaledZ: number;
  wrap: number;
  canonical: { z: number; x: number; y: number };
  scaledTo(z: number): TileID;
  children(maxzoom: number): TileID[];
  constructor: unknown;
}
type TileIDClass = new (overscaledZ: number, wrap: number, z: number, x: number, y: number) => TileID;
interface Tile extends UploadTile {
  tileID: TileID;
}
interface TileManager {
  _source: { type: string; minzoom: number; maxzoom: number; hasTile?(id: TileID): boolean };
  _inViewTiles: { getTileById(key: string): Tile | undefined; getAllTiles?(): Tile[] };
  _outOfViewCache: { has(id: TileID): boolean; get(id: TileID): Tile | null };
  _addTile(id: TileID): Tile;
  _tileLoaded?(tile: Tile, ...rest: unknown[]): void;
  prepare?(context: unknown): void;
  _updateRetainedTiles(ideal: TileID[], zoom: number): Record<string, TileID>;
}
interface Internals {
  style?: { tileManagers?: Record<string, TileManager> };
  painter?: { context: { gl: { RGBA: number } } };
  _update?(): void;
}

/** Tiles loading ahead at once, per source: enough to keep the workers fed,
 * few enough that a tile coming into view never queues for long. */
const MAX_LOADING = 4;
/** The same while the chart moves on a device that is slow to draw it: taking
 * in a tile costs the frame it lands in. */
const MAX_LOADING_SLOW = 1;
/** Frames longer than this on average make a device slow. */
const SLOW_FRAME_MS = 24;
/** A tile loading ahead is only dropped once unwanted for this long: the plan
 * wobbles with the hand, and half-loaded tiles thrown away help nobody. */
const LINGER_MS = 400;
/** Zoom levels per second above which levels in between are not loaded. */
const PASSING_ZOOM_S = 1.5;
/** Tiles got ready off screen are put away, and the next ones asked for, this
 * often at rest. */
const LOOK_AGAIN_MS = 200;
/** Leave a tile that failed alone for this long. */
const RETRY_MS = 30_000;

export interface TilesAheadOptions {
  /** Sources to do this for. */
  source: (id: string) => boolean;
  /** Sources that may load ahead right now (all of them get stand-ins). */
  mayLoad?: (id: string) => boolean;
}

interface State {
  wanted: TileID[];
  loading: Map<string, { id: TileID; wantedAt: number }>;
  failed: Map<string, number>;
}

const mercatorY = (lat: number) => (1 - Math.asinh(Math.tan((lat * Math.PI) / 180)) / Math.PI) / 2;

/** Coarser than this many zooms is a last resort: finer ones look better. */
const NEAR_PARENT = 3;

/**
 * Something to show where `id` is not in yet, taken from MapLibre's cache if
 * need be. Best first: the four tiles one zoom finer (zooming out), a coarser
 * one nearby, the sixteen two zooms finer (many tiles to draw), any coarser one.
 * Returns what stands in, or undefined when `id` itself is there or nothing is.
 */
function standIn(tm: TileManager, id: TileID): TileID[] | undefined {
  const shown = (t: TileID) => !!tm._inViewTiles.getTileById(t.key)?.hasData();
  const ready = (t: TileID) => shown(t) || (tm._outOfViewCache.has(t) && !!tm._outOfViewCache.get(t)?.hasData());
  const show = (tiles: TileID[]) => {
    for (const t of tiles) if (!shown(t)) tm._addTile(t);
    return tiles;
  };
  if (ready(id)) return undefined;
  const max = tm._source.maxzoom;
  const finer = id.children(max);
  if (finer.every(ready)) return show(finer);
  let coarser: TileID | undefined;
  for (let z = id.overscaledZ - 1; z >= tm._source.minzoom && !coarser; z--) {
    const parent = id.scaledTo(z);
    if (ready(parent)) coarser = parent;
  }
  if (coarser && id.overscaledZ - coarser.overscaledZ <= NEAR_PARENT) return show([coarser]);
  const finest = finer.flatMap((t) => (ready(t) ? [t] : t.children(max)));
  if (finest.every(ready)) return show(finest);
  return coarser && show([coarser]);
}

const holes = new WeakMap<object, Set<object>>();
/** Is some tile on screen missing, with nothing to show in its place? */
export const hasHoles = (map: MLMap): boolean => (holes.get(map)?.size ?? 0) > 0;

const spreads = new WeakMap<object, SpreadUpload>();
/** The map's tiles that are being got ready, if it loads ahead. */
export const spreadOf = (map: MLMap): SpreadUpload | undefined => spreads.get(map);

/** Install on a map; returns the undo. Safe on anything map-shaped. */
export function loadTilesAhead(map: MLMap, opts: TilesAheadOptions): () => void {
  const inner = map as unknown as Internals;
  const managers = new Map<TileManager, () => void>();
  let ideal: TileIDClass | undefined;
  const holed = new Set<object>();
  holes.set(map, holed);

  // ---- the camera, and how fast it is going ----
  let at: { view: View; t: number } | undefined;
  let motion: Motion = { vx: 0, vy: 0, vz: 0 };
  /** Smoothed time between frames of a moving chart. */
  let frameMs = 16;
  const lookAtCamera = (): View => {
    const b = map.getBounds();
    const view: View = {
      x0: (b.getWest() + 180) / 360,
      x1: (b.getEast() + 180) / 360,
      y0: mercatorY(b.getNorth()),
      y1: mercatorY(b.getSouth()),
      zoom: map.getZoom(),
    };
    const t = performance.now();
    if (at && t - at.t < 4) return at.view; // same frame, another source
    if (at) {
      const dt = (t - at.t) / 1000;
      if (dt > 0.25) motion = { vx: 0, vy: 0, vz: 0 };
      else {
        frameMs = frameMs * 0.9 + dt * 1000 * 0.1;
        const mid = (v: View) => [(v.x0 + v.x1) / 2, (v.y0 + v.y1) / 2];
        const [x, y] = mid(view);
        const [px, py] = mid(at.view);
        // Smoothed: one late frame must not send the plan somewhere else.
        const mix = (was: number, now: number) => was * 0.6 + now * 0.4;
        motion = { vx: mix(motion.vx, (x - px) / dt), vy: mix(motion.vy, (y - py) / dt), vz: mix(motion.vz, (view.zoom - at.view.zoom) / dt) };
      }
    }
    at = { view, t };
    return view;
  };

  /** Keys of the tiles the view itself asks for, per source. */
  const onScreen = new Map<TileManager, Set<string>>();
  let lookAgain: ReturnType<typeof setTimeout> | undefined;
  const spread = new SpreadUpload(
    () => inner.painter?.context,
    (visible) => {
      if (visible) return inner._update?.();
      // Nothing to see yet: one redraw for a handful of these, not one each.
      lookAgain ??= setTimeout(() => {
        lookAgain = undefined;
        inner._update?.();
      }, LOOK_AGAIN_MS);
    },
  );
  spreads.set(map, spread);
  spread.urgent = (tile) => {
    const key = (tile as Tile).tileID.key;
    for (const keys of onScreen.values()) if (keys.has(key)) return true;
    return false;
  };

  const install = (id: string, tm: TileManager) => {
    const original = tm._updateRetainedTiles;
    const { _tileLoaded: loaded, prepare } = tm;
    const s: State = { wanted: [], loading: new Map(), failed: new Map() };

    const toId = (t: TileRef, z: number): TileID | undefined => {
      if (!ideal) return undefined;
      const n = 2 ** t.z;
      const wrap = Math.floor(t.x / n);
      // At the source's last zoom MapLibre keys the tile by the MAP's zoom.
      const over = t.z === tm._source.maxzoom ? Math.max(t.z, z) : t.z;
      return new ideal(over, wrap, t.z, t.x - wrap * n, t.y);
    };

    if (loaded && prepare && tm._inViewTiles.getAllTiles) {
      tm._tileLoaded = function (tile, ...rest) {
        // At rest a tile on screen goes up whole: nothing moves that could stutter.
        if (map.isMoving() || s.loading.has(tile.tileID.key)) spread.hold(tile);
        loaded.call(tm, tile, ...rest);
      };
      tm.prepare = function (context) {
        for (const tile of tm._inViewTiles.getAllTiles!()) {
          if (inner.painter && tile.hasData()) spread.atlas(tile, inner.painter.context);
        }
        prepare.call(tm, context);
      };
    }

    tm._updateRetainedTiles = function (idealIDs, zoom) {
      if (idealIDs.length) ideal = idealIDs[0].constructor as TileIDClass;
      const view = lookAtCamera();
      // Here and not when drawing: labels of a tile that joins must be placed
      // first, which MapLibre does between the two.
      if (map.isMoving()) spread.frame(at?.t ?? 0);
      // Zooming fast, a level is on screen for a few frames: don't start on its
      // tiles where something else can stand in. Slowing down loads them.
      const passing = Math.abs(motion.vz) > PASSING_ZOOM_S;
      const instead: TileID[] = [];
      let hole = false;
      const load = idealIDs.filter((t) => {
        const other = standIn(tm, t);
        const own = tm._inViewTiles.getTileById(t.key);
        // Nothing else to show there: a long frame is better than a hole.
        if (!other && own && spread.isHeld(own)) spread.release(own);
        if (!other && !own?.hasData()) hole = true;
        if (!passing || !other || tm._inViewTiles.getTileById(t.key)) return true;
        instead.push(...other);
        return false;
      });
      if (hole) holed.add(tm);
      else holed.delete(tm);
      const retain = original.call(tm, load, zoom);
      for (const t of instead) retain[t.key] = t;
      onScreen.set(tm, new Set(idealIDs.map((t) => t.key)));
      // Being got ready: it would be thrown away if it left the view now.
      for (const tile of tm._inViewTiles.getAllTiles?.() ?? []) {
        if (spread.isHeld(tile)) retain[tile.tileID.key] = tile.tileID;
      }

      const still = isStill(view, motion);
      s.wanted = [];
      if (idealIDs.length && (opts.mayLoad?.(id) ?? true)) {
        const missing = idealIDs.some((t) => !tm._inViewTiles.getTileById(t.key)?.hasData());
        // Standing still, what is on screen comes first. On the move the tiles
        // ahead are the ones about to be on screen, so they don't wait.
        if (!(still && missing)) {
          for (const ref of planTiles(view, motion, tm._source.minzoom, tm._source.maxzoom)) {
            const t = toId(ref, Math.floor(view.zoom));
            if (t && !retain[t.key] && (tm._source.hasTile?.(t) ?? true)) s.wanted.push(t);
          }
        }
      }
      const wantedKeys = new Set(s.wanted.map((t) => t.key));

      // Finished or no longer wanted: not retained, so MapLibre moves it to its
      // cache (or aborts it) right after this.
      const now = performance.now();
      for (const [key, l] of s.loading) {
        if (wantedKeys.has(key)) l.wantedAt = now;
        const tile = tm._inViewTiles.getTileById(key);
        if (tile?.state === "errored") s.failed.set(key, now);
        const held = tile !== undefined && spread.isHeld(tile);
        if (held) continue;
        if (retain[key] || !tile || tile.hasData() || tile.state === "errored" || now - l.wantedAt > LINGER_MS) s.loading.delete(key);
        else retain[key] = l.id;
      }
      const most = !still && frameMs > SLOW_FRAME_MS ? MAX_LOADING_SLOW : MAX_LOADING;
      let underway = 0; // held ones are in already
      for (const key of s.loading.keys()) {
        const tile = tm._inViewTiles.getTileById(key);
        if (!tile || !spread.isHeld(tile)) underway++;
      }
      for (const t of s.wanted) {
        if (underway >= most) break;
        if (s.loading.has(t.key) || tm._outOfViewCache.has(t)) continue;
        if (tm._inViewTiles.getTileById(t.key)?.hasData()) continue;
        const failedAt = s.failed.get(t.key);
        if (failedAt !== undefined && now - failedAt < RETRY_MS) continue;
        tm._addTile(t);
        s.loading.set(t.key, { id: t, wantedAt: now });
        underway++;
        retain[t.key] = t;
      }
      return retain;
    };
    managers.set(tm, () => {
      tm._updateRetainedTiles = original;
      if (loaded) tm._tileLoaded = loaded;
      if (prepare) tm.prepare = prepare;
    });
  };

  // Sources come and go with the style; a changed one is a new manager.
  const scan = () => {
    const all = inner.style?.tileManagers;
    if (!all) return;
    for (const [id, tm] of Object.entries(all)) {
      if (managers.has(tm) || !opts.source(id) || tm._source?.type !== "vector") continue;
      if (typeof tm._updateRetainedTiles !== "function" || !tm._inViewTiles || !tm._outOfViewCache) continue;
      install(id, tm);
    }
    const live = new Set(Object.values(all));
    for (const tm of managers.keys()) {
      if (live.has(tm)) continue;
      managers.delete(tm);
      onScreen.delete(tm);
      holed.delete(tm);
    }
  };
  scan();
  map.on("styledata", scan);

  // MapLibre only looks at tiles when it draws, and a chart that came to rest
  // stops drawing: look once more, now that there is time for the surroundings.
  let rest: ReturnType<typeof setTimeout> | undefined;
  const onMoveEnd = () => {
    clearTimeout(rest);
    rest = setTimeout(() => {
      motion = { vx: 0, vy: 0, vz: 0 };
      inner._update?.();
    }, 120);
  };
  map.on("moveend", onMoveEnd);

  return () => {
    clearTimeout(rest);
    clearTimeout(lookAgain);
    map.off("styledata", scan);
    map.off("moveend", onMoveEnd);
    for (const undo of managers.values()) undo();
    managers.clear();
    spread.releaseAll();
  };
}
