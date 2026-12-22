// Map icons drawn when a tile first needs one, not up front.
//
// The icon sets are kinds × states × every palette: ~1000 images of which a
// screen shows a few dozen. Drawing them all blocked the main thread for ~12 s
// at boot on a laptop, much of it in `addImage` itself, which sends the whole
// (growing) list of ids to every map worker on every call.
//
// MapLibre asks for an unknown image with `styleimagemissing`, and re-reads it
// as soon as the listener returns, so a synchronous draw is in time.

import type { Map as MLMap } from "maplibre-gl";

type Draw = () => ImageData;
const registries = new WeakMap<object, Map<string, { draw: Draw; pixelRatio: number }>>();

/** Start answering for lazy images. Call BEFORE `installAtonIconLoader`: that
 * one claims every missing id it finds unregistered. */
export function installLazyImages(map: MLMap): void {
  if (registries.has(map)) return;
  const known = new Map<string, { draw: Draw; pixelRatio: number }>();
  registries.set(map, known);
  map.on("styleimagemissing", ({ id }: { id: string }) => {
    const image = known.get(id);
    if (image && !map.hasImage(id)) map.addImage(id, image.draw(), { pixelRatio: image.pixelRatio });
  });
}

/** Make `id` available, drawn on first use. On a map without
 * `installLazyImages` (a test double, a stand-alone map) it is drawn now. */
export function lazyImage(map: MLMap, id: string, draw: Draw, pixelRatio: number): void {
  const known = registries.get(map);
  if (known) known.set(id, { draw, pixelRatio });
  else if (!map.hasImage(id)) map.addImage(id, draw(), { pixelRatio });
}
