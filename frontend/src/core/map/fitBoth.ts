// Two points in the visible part of the chart. Zooms out for that, never in:
// the crew keeps the scale they work at.

import type maplibregl from "maplibre-gl";
import type { GeoPoint } from "../chrome/geo";

/** Room around the two for their symbols and the buttons, px. */
const PAD = { top: 40, side: 64, bottom: 84 };

/** The map's padding (what the shell covers) counts as well. `top`: what lies
 * along the top edge besides. */
export function fitBoth(
  map: Pick<maplibregl.Map, "cameraForBounds" | "getZoom">,
  a: GeoPoint,
  b: GeoPoint,
  top: number,
): { center: maplibregl.LngLatLike; zoom?: number } {
  const zoom = map.getZoom();
  const fit = map.cameraForBounds(
    [
      [Math.min(a.lng, b.lng), Math.min(a.lat, b.lat)],
      [Math.max(a.lng, b.lng), Math.max(a.lat, b.lat)],
    ],
    { padding: { top: PAD.top + top, left: PAD.side, right: PAD.side, bottom: PAD.bottom }, maxZoom: zoom },
  );
  // No room for the padding: the middle, at the scale there is.
  if (!fit?.center) return { center: [(a.lng + b.lng) / 2, (a.lat + b.lat) / 2] };
  return { center: fit.center, zoom: Math.min(zoom, fit.zoom ?? zoom) };
}
