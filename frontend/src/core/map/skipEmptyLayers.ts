// Draw only the layers that have something in the tiles on screen.
//
// The style has ~260 layers and most hold nothing in any one place, yet
// MapLibre sets up GPU state for each of them, twice per frame. The painter is
// given a shorter list; order, and so depth, stays the same.
//
// Not public API; if it moves, nothing is changed. See
// docs/architecture/smooth-map.md.

import type { Map as MLMap } from "maplibre-gl";

/** Layer types drawn from a tile's buckets, one bucket per layer id. */
const FROM_BUCKETS = new Set(["fill", "line", "symbol", "circle", "heatmap", "fill-extrusion"]);

interface Layer {
  type: string;
  source?: string;
  isHidden(zoom: number): boolean;
}
interface Tiles {
  _inViewTiles?: { getAllTiles?(): { buckets?: Record<string, unknown> }[] };
}
interface Style {
  _order: string[];
  _layers: Record<string, Layer>;
  tileManagers: Record<string, Tiles>;
}
interface Painter {
  render(style: Style, ...rest: unknown[]): void;
}

/** The ids of `style`'s layers that can put anything on screen at `zoom`. */
export function layersWithContent(style: Style, zoom: number): string[] {
  const buckets = new Map<string, (Record<string, unknown> | undefined)[] | undefined>();
  const of = (source: string) => {
    if (!buckets.has(source)) buckets.set(source, style.tileManagers[source]?._inViewTiles?.getAllTiles?.().map((t) => t.buckets));
    return buckets.get(source);
  };
  return style._order.filter((id) => {
    const layer = style._layers[id];
    if (!layer) return true;
    if (layer.isHidden(zoom)) return false;
    if (!layer.source || !FROM_BUCKETS.has(layer.type)) return true;
    const tiles = of(layer.source);
    return !tiles || tiles.some((b) => b?.[id] !== undefined);
  });
}

export function skipEmptyLayers(map: MLMap): void {
  const painter = (map as unknown as { painter?: Painter }).painter;
  if (typeof painter?.render !== "function") return;
  const render = painter.render;
  painter.render = function (style, ...rest) {
    const all = style._order;
    if (!all || !style._layers || !style.tileManagers) return render.call(this, style, ...rest);
    style._order = layersWithContent(style, map.getZoom());
    try {
      render.call(this, style, ...rest);
    } finally {
      style._order = all;
    }
  };
}
