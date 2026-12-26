// The sector-lights feature: the S-52 light-sector arcs. Contributes no
// `defineFeature`: its only surface is the custom WebGL arc layer, so it stays
// a MapView baseOverlay rather than a registry feature.

export { SectorLightLayer, SECTOR_LIGHTS_LAYER_ID, createSectorLightsOverlay } from "./overlay";
