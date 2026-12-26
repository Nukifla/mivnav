// BRIDGE: the outline line and the clearance/name symbols.
// chartcore/src/derive/bridges.rs bakes the outline (`bcol`/`bwid`/`lsty`,
// Line/Area geometry only; S-52's Point-type BRIDGE lookup is blank) and the
// clearance marker (`sym`/`txt`, any geometry).
// No fill and no `BRIDGE01` icon: chartsymbols.xml's BRIDGE row has no
// `AC(...)` instruction, only `LS(SOLD,w,CHGRD)`, and there is no artwork for
// the icon. Its disp-prio "Hazards" matches OBSTRN/WRECKS, so this uses the
// same PRIO.HAZARD_LINE/SYM_HAZARD bands.
// The name (OBJNAM/NOBJNM) is not stripped for this class (`render_only_keep`
// has no BRIDGE entry), so it is read straight off the feature.

import { haloPaint, paletteColors, themeFonts } from "./colors";
import { line, poly, PRIO, TEXT_FONT, type AddLayer } from "./expr";
import { noIcon } from "./aidsHazards";
import type { ChartSettings } from "./settings";

export function bridgesLineLayers(add: AddLayer, source: string, settings: ChartSettings): void {
  const C = paletteColors(settings.palette);
  // One layer for both geometries: `bwid` differs per feature (4 for Area, 5
  // for Line), so a `poly` filter (MapLibre draws a Polygon's boundary for a
  // `line`-type layer) unioned with `line` covers both LUP rows.
  add(PRIO.HAZARD_LINE, "BRIDGE", {
    id: `${source}-bridge-line`,
    type: "line",
    filter: ["any", line, poly],
    paint: {
      "line-color": C.CHGRD,
      "line-width": ["coalesce", ["get", "bwid"], 4],
    },
  });
}

export function bridgesSymbolLayers(add: AddLayer, source: string, settings: ChartSettings): void {
  const C = paletteColors(settings.palette);
  const halo = haloPaint(settings.palette);
  const nameItalic = themeFonts(settings.palette).italic ?? TEXT_FONT;

  // Vertical clearance marker: the `clearance`/`clearance-safe` symbols. Any
  // geometry: this is all a point-charted bridge draws.
  add(PRIO.SYM_HAZARD, "BRIDGE", {
    id: `${source}-bridge-clearance`,
    type: "symbol",
    filter: ["has", "sym"],
    layout: {
      "icon-image": ["get", "sym"],
      "text-field": ["coalesce", ["get", "txt"], ""],
      "text-size": 11,
      "text-font": TEXT_FONT,
      "text-offset": [1, 0.6],
      "text-optional": true,
      ...noIcon,
    },
    paint: { "text-color": C.CHBLK, ...halo },
  });

  // Name label. NOBJNM (the national-language name) wins when both are present.
  add(PRIO.SYM_HAZARD, "BRIDGE", {
    id: `${source}-bridge-label`,
    type: "symbol",
    filter: ["any", ["has", "OBJNAM"], ["has", "NOBJNM"]],
    layout: {
      "text-field": ["coalesce", ["get", "NOBJNM"], ["get", "OBJNAM"], ""],
      "text-size": 12,
      "text-font": nameItalic,
      "text-offset": [1.2, -0.6],
      "text-optional": true,
      ...noIcon,
    },
    paint: { "text-color": C.CHBLK, ...halo },
  });
}
