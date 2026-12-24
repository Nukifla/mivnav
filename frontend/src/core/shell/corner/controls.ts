// What the chart itself offers the buttons around it (MapView.tsx).

import type { Accessor } from "solid-js";
import type maplibregl from "maplibre-gl";

/** The follow button's behaviour: a tap follows and centres, a hold stops. */
export interface FollowControl {
  active: Accessor<boolean>;
  hasFix: Accessor<boolean>;
  holding: Accessor<boolean>;
  /** 0..1 of the hold. */
  progress: Accessor<number>;
  title: Accessor<string>;
  press: {
    onPointerDown: () => void;
    onPointerUp: () => void;
    onPointerLeave: () => void;
    onPointerCancel: () => void;
    onClick: (e: MouseEvent) => void;
  };
}

export interface ChartControls {
  /** Set once the map exists. */
  map: Accessor<maplibregl.Map | undefined>;
  follow: FollowControl;
  /** The overscale warning (core/map/scaleBadge.ts), to be placed. */
  badge: Accessor<HTMLElement | undefined>;
}
