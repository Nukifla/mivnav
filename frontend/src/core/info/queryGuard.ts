// The foreign-source query guard: a `queryRenderedFeatures` scoped to a
// caller's own features, so a provider can never match another source's layers.
// The post-filter is the guarantee; the `{layers}` hint only saves work, and
// cannot express a source-prefix scope.

import type { MapGeoJSONFeature, PointLike } from "maplibre-gl";

/** A geometry `queryRenderedFeatures` accepts — a point, or a bounding box. */
export type QueryGeometry = PointLike | [PointLike, PointLike];

/**
 * The minimal map surface the guard needs. `getLayer` is optional so the guard
 * runs against a `queryRenderedFeatures`-only double; without it the guard
 * skips the present-layer pre-filter and relies on the post-filter.
 */
export interface QueryableMap {
  queryRenderedFeatures(
    geometry?: QueryGeometry,
    options?: { layers?: string[] },
  ): MapGeoJSONFeature[];
  getLayer?(id: string): unknown;
}

/**
 * A caller's declaration of which rendered features are its own. A feature is
 * in scope when it matches at least one positive rule (`layerIds` or
 * `sourcePrefixes`) and no `excludeLayerPrefixes`. The two positive rules are a
 * union: declaring both widens the scope.
 */
export interface QueryScope {
  /**
   * Exact style-layer ids this caller owns. Prefer this: MapLibre can also
   * pre-filter on it.
   */
  layerIds?: readonly string[];
  /**
   * Source-id prefixes this caller owns. The chart is served by
   * `chart-${setId}` sources whose style-layer ids are generated
   * (../style/chartStyle.ts), so it declares its scope by source.
   */
  sourcePrefixes?: readonly string[];
  /**
   * Layer-id prefixes to exclude even when otherwise in scope. The info
   * highlight (./highlight.ts) draws the selected object out of the chart
   * source itself, matching `sourcePrefixes: ["chart-"]`, yet must never be a
   * hit.
   */
  excludeLayerPrefixes?: readonly string[];
}

const startsWithAny = (s: string | undefined, prefixes: readonly string[]): boolean =>
  s !== undefined && prefixes.some((p) => s.startsWith(p));

/** Whether a single feature belongs to `scope`: a positive rule and no exclusion. */
function inScope(feature: MapGeoJSONFeature, scope: QueryScope): boolean {
  const layerId = feature.layer?.id;
  if (scope.excludeLayerPrefixes && startsWithAny(layerId, scope.excludeLayerPrefixes)) {
    return false;
  }
  if (scope.layerIds && layerId !== undefined && scope.layerIds.includes(layerId)) return true;
  if (scope.sourcePrefixes && startsWithAny(feature.source, scope.sourcePrefixes)) return true;
  return false;
}

/**
 * Build a `queryRenderedFeatures` locked to `scope`: it returns only the
 * features in scope, whatever the underlying query hands back.
 * Explicit `layerIds` are passed to MapLibre as the `{ layers }` hint, but only
 * the ones the current style has: querying an absent layer id throws.
 * Source-prefix scopes (the chart) have no enumerable id list and query
 * unscoped, relying on the post-filter.
 */
export function scopedQuery(
  map: QueryableMap,
  scope: QueryScope,
): (geometry?: QueryGeometry) => MapGeoJSONFeature[] {
  return (geometry) => {
    let options: { layers?: string[] } | undefined;
    if (scope.layerIds) {
      const present = map.getLayer
        ? scope.layerIds.filter((id) => map.getLayer!(id))
        : [...scope.layerIds];
      if (present.length === 0) return [];
      options = { layers: present };
    }
    return map.queryRenderedFeatures(geometry, options).filter((f) => inScope(f, scope));
  };
}
