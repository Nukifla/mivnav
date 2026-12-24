// Asks again for tiles that failed or hung. MapLibre never does: a tile that
// failed while the server was away stays a hole until the page is reloaded.
//
// Uses TileManager internals that are not public API; without them (a MapLibre
// upgrade) this does nothing.

import type { Map as MLMap } from "maplibre-gl";

interface Tile {
  state: string;
}
interface TileManager {
  _source?: { type: string };
  _inViewTiles?: { getAllIds(): string[]; getTileById(key: string): Tile | undefined };
  _removeTile?(key: string): void;
}
interface Internals {
  style?: { tileManagers?: Record<string, TileManager> };
  _update?(): void;
}

/** First retry after a failure; doubles while tiles keep failing. */
export const TILE_RETRY_MIN_MS = 3_000;
export const TILE_RETRY_MAX_MS = 60_000;
/** A request from before the connection came back that is still out after this
 * long went down with the old connection. */
export const TILE_HUNG_MS = 5_000;

const FETCHED = new Set(["vector", "raster", "raster-dem"]);

export interface TileRetry {
  /** The server may be back: failed tiles now, hung ones shortly. */
  recover(): void;
  dispose(): void;
}

export function retryTiles(map: MLMap): TileRetry {
  const inner = map as unknown as Internals;
  /** Only what failed with an error: a 404 is "errored" too, but an answer. */
  let failed = new WeakSet<object>();
  let delay = TILE_RETRY_MIN_MS;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let hungCheck: ReturnType<typeof setTimeout> | undefined;

  const each = (fn: (tm: TileManager, key: string, tile: Tile) => void) => {
    for (const tm of Object.values(inner.style?.tileManagers ?? {})) {
      if (!FETCHED.has(tm._source?.type ?? "") || !tm._inViewTiles || !tm._removeTile) continue;
      for (const key of [...tm._inViewTiles.getAllIds()]) {
        const tile = tm._inViewTiles.getTileById(key);
        if (tile) fn(tm, key, tile);
      }
    }
  };
  /** Forget the tiles that match; the update then loads what is still in view.
   * Not a reload in place: that would count as drawn, and hide the stand-in. */
  const again = (match: (tile: Tile) => boolean) => {
    let any = false;
    each((tm, key, tile) => {
      if (!match(tile)) return;
      tm._removeTile!(key);
      any = true;
    });
    if (any) inner._update?.();
    return any;
  };
  const retryFailed = () => again((t) => t.state === "errored" && failed.has(t));

  const onError = (e: { tile?: unknown }) => {
    if (!e.tile || typeof e.tile !== "object") return;
    failed.add(e.tile);
    retry ??= setTimeout(() => {
      retry = undefined;
      // Nothing left in view that failed: the next failure starts afresh.
      delay = retryFailed() ? Math.min(TILE_RETRY_MAX_MS, delay * 2) : TILE_RETRY_MIN_MS;
    }, delay);
  };
  map.on("error", onError as never);

  return {
    recover() {
      clearTimeout(retry);
      retry = undefined;
      delay = TILE_RETRY_MIN_MS;
      retryFailed();
      const out = new Set<Tile>();
      each((_tm, _key, tile) => void (tile.state === "loading" && out.add(tile)));
      clearTimeout(hungCheck);
      if (out.size > 0) hungCheck = setTimeout(() => again((t) => t.state === "loading" && out.has(t)), TILE_HUNG_MS);
    },
    dispose() {
      clearTimeout(retry);
      clearTimeout(hungCheck);
      map.off("error", onError as never);
      failed = new WeakSet();
    },
  };
}
