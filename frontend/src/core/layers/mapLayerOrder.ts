// Puts the live map's layers in the fixed order (`layerOrder`, ../style/look.ts).
// See docs/architecture/mapview-layer-reorder.md.

import type { Map as MLMap } from "maplibre-gl";
import { styleLayers } from "../map/styleRead";
import { ENC_GROUP_META, type EncGroupId } from "../style/encGroups";

/** The live layer ids of one ENC group, in stack order — every chart layer the
 * style stamped with this group (`ENC_GROUP_META`). `styleLayers` is in
 * render order, so the result is already bottom → top within the group. */
export function encGroupLayerIds(map: MLMap, group: EncGroupId): string[] {
  return styleLayers(map)
    .filter((l) => l.metadata?.[ENC_GROUP_META] === group)
    .map((l) => l.id);
}

/**
 * Move each band layer into `ordered`'s stack order, all of them BELOW
 * `anchor` (the lowest fixed safety overlay). `resolve` maps an id to
 * its live layer ids (ENC groups via metadata, washes via the overlay's own
 * ids); absent/empty resolutions are skipped, so an off wash doesn't move.
 */
export function applyMapLayerOrder(
  map: MLMap,
  ordered: readonly string[],
  resolve: (id: string) => string[],
  anchor: string | undefined,
): void {
  if (typeof map.moveLayer !== "function") return;
  const getLayer = typeof map.getLayer === "function" ? map.getLayer.bind(map) : () => undefined;
  const hasAnchor = anchor != null && !!getLayer(anchor);
  for (const id of ordered) {
    for (const layerId of resolve(id)) {
      if (!getLayer(layerId)) continue;
      if (hasAnchor) map.moveLayer(layerId, anchor);
      else map.moveLayer(layerId);
    }
  }
}
