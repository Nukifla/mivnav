// Resolving one of the route editor's From/Stop/To slots through the host's
// search overlay (`PluginHost.openSearch`): which rows are pinned ahead of
// the real results, and where a pick goes. Moved out of the host's App.tsx
// with the editor.

import type { Accessor } from "solid-js";
import type { SearchResult } from "../../../frontend/src/core/search/client";
import type { SearchPick } from "../../../frontend/src/plugins";
import type { MapPickTarget, RouteEditorModel } from "./editor";

/** The pinned "Choose on map" row — a `SearchResult` with no backend row
 * behind it, synthesized like SearchPanel's own `coordinateResult`;
 * `source: "choose-on-map"` is what `onSelect` recognizes. */
export const CHOOSE_ON_MAP_RESULT: SearchResult = {
  id: "choose-on-map",
  source: "choose-on-map",
  region: "",
  category: null,
  title: "Choose on map",
  text: null,
  lat: null,
  lon: null,
  data: {},
  updated_at: 0,
};

/** The pinned "Use boat position" row — offered for BOTH From and To (the
 * boat can be either end, never both at once — picking it for one slot is
 * just an ordinary edit of that slot), ahead of "Choose on map". Gated on a
 * real fix: offering it with nothing to set it TO would be a silent dead end. */
export const USE_BOAT_POSITION_RESULT: SearchResult = {
  id: "use-boat-position",
  source: "use-boat-position",
  region: "",
  category: null,
  title: "Use boat position",
  text: null,
  lat: null,
  lon: null,
  data: {},
  updated_at: 0,
};

/** The search pick that resolves `target` on the editor. */
export function slotSearchPick(
  model: Pick<
    RouteEditorModel,
    "beginPickOnMap" | "setToBoat" | "setFromBoat" | "insertStop" | "setStop"
  >,
  hasFix: Accessor<boolean>,
  target: MapPickTarget,
): SearchPick {
  return {
    pinned: () =>
      (target.kind === "from" || target.kind === "to") && hasFix()
        ? [USE_BOAT_POSITION_RESULT, CHOOSE_ON_MAP_RESULT]
        : [CHOOSE_ON_MAP_RESULT],
    onSelect: (r) => {
      if (r.source === "choose-on-map") {
        model.beginPickOnMap(target);
      } else if (r.source === "use-boat-position") {
        // Only ever pinned for `{kind:"from"|"to"}`.
        if (target.kind === "to") model.setToBoat();
        else model.setFromBoat();
      } else if (r.lat !== null && r.lon !== null) {
        const point = { lng: r.lon, lat: r.lat };
        if (target.kind === "insert") void model.insertStop(target.beforeId, point, r.title ?? undefined);
        else void model.setStop(target, point, r.title ?? undefined);
      }
    },
  };
}
