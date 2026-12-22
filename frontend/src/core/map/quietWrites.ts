// Writes that change nothing must cost nothing. Overlays re-run on every
// position the boat reports, and several then write what is already there: an
// empty collection into an empty source, a colour a layer already has.
// MapLibre answers each with a worker round trip or a redrawn map. Here they
// stop at the door, for every overlay at once.

import type { GeoJSONSource, Map as MLMap } from "maplibre-gl";

type Writable = Pick<
  MLMap,
  "addSource" | "getSource" | "getLayer" | "getPaintProperty" | "getLayoutProperty" | "setPaintProperty" | "setLayoutProperty"
>;

function isEmptyCollection(data: unknown): boolean {
  const d = data as { type?: string; features?: unknown[] } | null | undefined;
  return d?.type === "FeatureCollection" && Array.isArray(d.features) && d.features.length === 0;
}

function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || !a || !b) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Install on `map` before its first overlay is added. Only "empty again" is
 * skipped for data: anything else may be new, and comparing it costs more than
 * it saves. */
export function installQuietWrites(map: Writable): void {
  const addSource = map.addSource;
  map.addSource = function (id, spec) {
    const out = addSource.call(map, id, spec);
    if (spec.type === "geojson") {
      const source = map.getSource(id) as GeoJSONSource | undefined;
      if (source) {
        let empty = isEmptyCollection(spec.data);
        // Both are overloaded, so typed loosely: all arguments are passed on.
        const setData = source.setData as (...args: unknown[]) => unknown;
        source.setData = ((...args: unknown[]) => {
          const next = isEmptyCollection(args[0]);
          // `args[1]` asks for a promise: those callers want the real answer.
          if (next && empty && !args[1]) return source;
          empty = next;
          return setData.apply(source, args);
        }) as GeoJSONSource["setData"];
        const updateData = source.updateData as (...args: unknown[]) => unknown;
        source.updateData = ((...args: unknown[]) => {
          empty = false;
          return updateData.apply(source, args);
        }) as GeoJSONSource["updateData"];
      }
    }
    return out;
  };

  const setPaint = map.setPaintProperty;
  map.setPaintProperty = function (layer, name, value, options) {
    // `undefined` means "back to the default": let MapLibre judge that.
    if (value !== undefined && map.getLayer(layer) && sameValue(map.getPaintProperty(layer, name), value)) return map as MLMap;
    return setPaint.call(map, layer, name, value, options);
  };
  const setLayout = map.setLayoutProperty;
  map.setLayoutProperty = function (layer, name, value, options) {
    if (value !== undefined && map.getLayer(layer) && sameValue(map.getLayoutProperty(layer, name), value)) return map as MLMap;
    return setLayout.call(map, layer, name, value, options);
  };
}
