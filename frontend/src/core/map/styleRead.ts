// Questions about the live style that don't need a copy of it.
//
// `map.getStyle()` deep-clones the whole style — ~1 MB of JSON for ours, tens
// of ms on a laptop and several times that on a tablet. It was called per
// registered icon during boot (every `addImage` fires `styledata`), which
// blocked the main thread for longer than everything else in boot put
// together. Ask here instead; never call `getStyle()` on a path that repeats.

import type { FilterSpecification, Map as MLMap } from "maplibre-gl";

export interface LayerInfo {
  id: string;
  type: string;
  source?: string;
  "source-layer"?: string;
  metadata?: Record<string, unknown>;
  filter?: FilterSpecification;
}

/** Every layer bottom → top, read in place: don't mutate. Includes custom
 * layers, which `getStyle().layers` leaves out. */
export function styleLayers(map: MLMap): LayerInfo[] {
  if (typeof map.getLayersOrder === "function" && typeof map.getLayer === "function") {
    const out: LayerInfo[] = [];
    for (const id of map.getLayersOrder()) {
      const l = map.getLayer(id);
      if (!l) continue;
      out.push({
        id,
        type: l.type,
        source: l.source || undefined,
        "source-layer": l.sourceLayer || undefined,
        metadata: l.metadata as Record<string, unknown> | undefined,
        filter: l.filter as FilterSpecification | undefined,
      });
    }
    return out;
  }
  // Test doubles that only model `getStyle`.
  return (map.getStyle?.()?.layers ?? []).map((l) => ({
    id: l.id,
    type: l.type,
    source: "source" in l && typeof l.source === "string" ? l.source : undefined,
    "source-layer": "source-layer" in l ? l["source-layer"] : undefined,
    metadata: l.metadata as Record<string, unknown> | undefined,
    filter: "filter" in l ? l.filter : undefined,
  }));
}

/** Ids of the sources some layer draws from whose type is in `types`. */
export function drawnSourceIds(map: MLMap, types: ReadonlySet<string>): string[] {
  const ids = new Set<string>();
  for (const l of styleLayers(map)) if (l.source) ids.add(l.source);
  return [...ids].filter((id) => types.has(map.getSource(id)?.type ?? ""));
}
