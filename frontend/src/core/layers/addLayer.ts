// `map.addLayer` for our overlay layers, minus maplibre's per-layer validation
// in production builds.
// `Map.addLayer` validates every layer, and `Style._validate` builds its
// context with `this.serialize()`, a deep clone of the whole style (~145 chart
// layers), per call: about 1.2 s of blocked main thread at boot, and again on
// every style re-apply. `Style.addLayer` takes `{ validate: false }`;
// `Map.addLayer` never passes it. Dev builds keep the validation, so a bad spec
// still fails there.

import type maplibregl from "maplibre-gl";

export function addLayer(map: maplibregl.Map, layer: maplibregl.AddLayerObject, before?: string): void {
  // Test doubles have no `style`/`_update`; they (and dev) take the public path.
  const style = (map as Partial<maplibregl.Map>).style;
  if (import.meta.env?.PROD && style && typeof style.addLayer === "function" && typeof map._update === "function") {
    style.addLayer(layer, before, { validate: false });
    // What `Map.addLayer` does after `style.addLayer`: mark the style dirty.
    map._update(true);
    return;
  }
  map.addLayer(layer, before);
}

/**
 * The same for everything else that validates against a clone of the whole
 * style (sources, filters, and each layer a `setStyle` diff re-adds) by
 * switching off the live style's one validation hook. `_validate` is private:
 * if a maplibre upgrade renames it this does nothing and boot gets slow.
 * Production only.
 */
export function skipStyleValidation(map: maplibregl.Map): void {
  if (!import.meta.env?.PROD) return;
  const hush = () => {
    const style = map.style as unknown as { _validate?: () => boolean } | undefined;
    if (style?._validate) style._validate = () => false; // "no errors found"
  };
  hush();
  const { setStyle } = map;
  map.setStyle = (style, options) => {
    setStyle.call(map, style, { validate: false, ...options });
    hush(); // a failed diff replaces the Style object
    return map;
  };
}
