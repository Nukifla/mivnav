// Load a new map's style as soon as its listeners are in place.
//
// MapLibre puts that off to the next animation frame, and at boot the whole
// app is painted (behind the splash) in between: a quarter of a second in
// which the workers have no layers yet and no tile has been asked for.

import type { Map as MLMap, StyleSpecification } from "maplibre-gl";

interface Style {
  _frameRequest?: AbortController | null;
  _load?(style: StyleSpecification, options: { validate: boolean }): void;
}

/** Call right after `new Map({ style })`. The load itself runs once the caller
 * is done, so `style.load` handlers added until then hear it. If MapLibre's
 * private side has changed this does nothing and the frame it waits for comes. */
export function loadStyleNow(map: MLMap, style: StyleSpecification): void {
  queueMicrotask(() => {
    const pending = map.style as unknown as Style | undefined;
    if (!pending?._frameRequest || !pending._load) return; // loaded, or the map is gone
    pending._frameRequest.abort();
    pending._frameRequest = null;
    pending._load(style, { validate: !import.meta.env?.PROD });
    map.redraw(); // asks for the tiles in view
  });
}
