// What a press means, as pure decisions: screen px in, effects out. No map, no
// clock of its own. ./gestures.ts feeds it and does what it says.
//
// - Something of the plan under the press: moving drags it, letting go taps it.
// - Anything else: moving is the chart's own pan, letting go is a tap, staying
//   put for a while is a hold.
// - A second finger ends it all: a pinch never drags.

import type { XY } from "./world";

export const HOLD_MS = 450;
const SLOP_TOUCH = 8;
/** MapLibre calls a mouse press a click up to 3 px: no gap in between. */
const SLOP_MOUSE = 3;
/** MapLibre's one-finger zoom is a tap and then a drag, this soon and near. */
export const TAP_ZOOM_MS = 500;
export const TAP_ZOOM_PX = 30;

export type Effect =
  /** Take the press away from the chart's pan, or give it back. */
  | "capture"
  | "release"
  | "tap"
  /** Movement got under way: the plan's thing under the press comes along. */
  | "dragStart"
  | "dragMove"
  | "dragEnd"
  | "hold"
  | "holdMove"
  | "holdEnd"
  | "cancel";

type State = "idle" | "pressed" | "dragging" | "panning" | "holding" | "dead";

export interface Press {
  down(at: XY, o: { grab: boolean; touch: boolean; time: number }): Effect[];
  move(at: XY): Effect[];
  up(at: XY, time: number): Effect[];
  /** The hold timer ran out. */
  held(): Effect[];
  /** A second finger, Esc, a lost touch, the planner closed. */
  cancel(): Effect[];
  readonly state: State;
}

export function createPress(): Press {
  let state: State = "idle";
  let from: XY = { x: 0, y: 0 };
  let touch = false;
  let grab = false;
  let lastTap: { at: XY; time: number } | null = null;
  const far = (a: XY, b: XY): number => Math.hypot(a.x - b.x, a.y - b.y);
  const slop = (): number => (touch ? SLOP_TOUCH : SLOP_MOUSE);
  const captured = (): boolean => (state === "pressed" && grab) || state === "dragging" || state === "holding";

  const cancel = (): Effect[] => {
    const out: Effect[] = [];
    if (state === "dragging" || state === "holding") out.push("cancel");
    if (captured()) out.push("release");
    // Until every finger is up: what a pinch leaves behind is no tap.
    if (state !== "idle") state = "dead";
    return out;
  };

  return {
    get state() {
      return state;
    },
    down(at, o) {
      const out = state === "idle" || state === "dead" ? [] : cancel();
      from = at;
      touch = o.touch;
      const zooming = o.touch && !!lastTap && o.time - lastTap.time < TAP_ZOOM_MS && far(at, lastTap.at) < TAP_ZOOM_PX;
      grab = o.grab && !zooming;
      state = "pressed";
      if (grab) out.push("capture");
      return out;
    },
    move(at) {
      if (state === "pressed" && far(at, from) >= slop()) {
        state = grab ? "dragging" : "panning";
        return grab ? ["dragStart", "dragMove"] : [];
      }
      if (state === "dragging") return ["dragMove"];
      if (state === "holding") return ["holdMove"];
      return [];
    },
    up(at, time) {
      const out: Effect[] = [];
      lastTap = null;
      if (state === "pressed") {
        if (far(at, from) < slop()) {
          out.push("tap");
          if (touch) lastTap = { at, time };
        }
      } else if (state === "dragging") out.push("dragEnd");
      else if (state === "holding") out.push("holdEnd");
      if (captured()) out.push("release");
      state = "idle";
      return out;
    },
    held() {
      if (state !== "pressed" || grab) return [];
      state = "holding";
      return ["capture", "hold"];
    },
    cancel,
  };
}
