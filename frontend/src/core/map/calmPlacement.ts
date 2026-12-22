// Label placement a few ms at a time while the chart moves.
//
// `fadeDuration: 0` (MapView: no symbol crossfade) also makes MapLibre redo
// ALL label placement in EVERY frame, in one go: it was 38 % of the render
// time of a flick. With any other duration it works in 2 ms slices and rests
// between rounds. So placement is told of a fade too short to see.
//
// Not public API; if it moves, nothing is changed. See
// docs/architecture/smooth-map.md.

import type { Map as MLMap } from "maplibre-gl";

const NO_FADE_MS = 0.001;
/** Rest between two rounds of placement while the camera moves (each one also
 * rewrites every label's opacity). MapLibre's own default is 300. */
const REST_MS = 250;

interface Placement {
  commitTime: number;
  stillRecent(now: number, zoom: number): boolean;
}
type Update = (transform: unknown, boxes: boolean, fade: number, ...rest: unknown[]) => boolean;
interface Style {
  placement?: Placement;
  _updatePlacement?: Update;
}

const calmed = new WeakSet<object>();

export function calmPlacement(map: MLMap): void {
  const install = () => {
    const style = map.style as unknown as Style | undefined;
    const update = style?._updatePlacement;
    if (!style || !update || calmed.has(style)) return;
    calmed.add(style);
    style._updatePlacement = function (transform, boxes, fade, ...rest) {
      const p = style.placement;
      if (p && fade === 0 && !Object.hasOwn(p, "stillRecent")) {
        p.stillRecent = (now) => map.isMoving() && p.commitTime + REST_MS > now;
      }
      return update.call(this, transform, boxes, fade === 0 ? NO_FADE_MS : fade, ...rest);
    };
  };
  install();
  map.on("style.load", install);
}
