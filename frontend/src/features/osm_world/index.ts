// No overlay/mode of its own — the underlay is baked straight into
// `chartStyle.ts`'s `buildStyle`. This only exposes min/maxZoom, which
// `App.tsx` threads to `MapView`. No dataset-params sub-form: the zoom range
// is the boat-wide config's, not something to pick per dataset.

import { defineFeature, type AppFeature } from "../../core/chrome/feature";
import { createOsmWorldCatalog, type OsmWorldCatalog, type OsmWorldCatalogOptions } from "./catalog";

export type OsmWorldDeps = OsmWorldCatalogOptions;

export interface OsmWorld {
  feature: AppFeature;
  catalog: OsmWorldCatalog;
}

export function createOsmWorld(deps: OsmWorldDeps = {}): OsmWorld {
  const catalog = createOsmWorldCatalog(deps);
  return {
    catalog,
    feature: defineFeature({
      id: "osm_world",
      settings: { settings: [] },
    }),
  };
}
