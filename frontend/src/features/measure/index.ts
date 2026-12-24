// A line with two ends to drag, from the boat until its start is pulled off it.
// See docs/architecture/measure.md (README #6, #5, #7).

import { createMemo, createSignal, type Accessor } from "solid-js";
import { knotsFromMs } from "../../core/cpa";
import type { SignalKState } from "../../core/signalk";
import { bearingDeg, type GeoPoint, rangeNm } from "../../core/chrome/geo";
import { isHelmish } from "../../core/chrome/registry";
import { formatDuration } from "../../core/format";
import { defineFeature, type AppFeature } from "../../core/chrome/feature";
import { createMeasureOverlay } from "./overlay";
import { measureCommands } from "./commands";
import { pxPerNm, tickStep, type End } from "./geometry";

/** A resolved measurement. Null until there are two ends to measure between. */
export interface MeasureLeg {
  from: GeoPoint;
  to: GeoPoint;
  brgDeg: number;
  rangeNm: number;
}

export interface MeasureModel {
  active: Accessor<boolean>;
  /** The start: the boat, live, while `fromBoat`. */
  a: Accessor<GeoPoint | null>;
  /** The far end. Null just after entering or `seed`: `drag.ts` then puts it
   * on the visible chart. */
  b: Accessor<GeoPoint | null>;
  fromBoat: Accessor<boolean>;
  leg: Accessor<MeasureLeg | null>;
  /** The distance between two ruler marks on the line, nm. */
  step: Accessor<number | null>;
  boat: Accessor<GeoPoint | null>;
  /** The way a new line should point, degrees; undefined at rest. */
  course: Accessor<number | undefined>;
  /** `from` to null: it is the boat again. */
  move: (end: End, to: GeoPoint | null) => void;
  setZoom: (zoom: number) => void;
  /** The press now on the chart is on an end, so its click is not a tap. */
  setGrabbed: (on: boolean) => void;
  /** InfoPanel.tsx's "Measure": from this point. Call after entering the mode,
   * which starts clean. */
  seed: (point: GeoPoint) => void;
}

/** Slower than this there is no time to tell, and the course is noise. */
const MOVING_KN = 0.5;
/** A new line lies beside the course line, not on it. */
const BESIDE_DEG = 25;

export function createMeasure(signalk: SignalKState): { feature: AppFeature; model: MeasureModel } {
  const [pinned, setPinned] = createSignal<GeoPoint | null>(null);
  const [to, setTo] = createSignal<GeoPoint | null>(null);
  const [zoom, setZoom] = createSignal(0);
  // Nothing is drawn outside the mode, or the boat would wear a ring always.
  const [active, setActive] = createSignal(false);
  let grabbed = false;

  const boat = (): GeoPoint | null => {
    const self = signalk.self();
    return self ? { lng: self.lng, lat: self.lat } : null;
  };
  const sogKn = () => knotsFromMs(signalk.self()?.sogMs ?? 0);
  const course = (): number | undefined => {
    const cog = signalk.self()?.cogDeg;
    return cog === undefined || cog === null || sogKn() < MOVING_KN ? undefined : cog + BESIDE_DEG;
  };

  // Derived, not stored: the range closes as the boat sails.
  const a = createMemo(() => (active() ? (pinned() ?? boat()) : null));
  const b = createMemo(() => (active() ? to() : null));
  const fromBoat = () => !pinned();

  const leg = createMemo<MeasureLeg | null>(() => {
    const from = a();
    const end = b();
    if (!from || !end) return null;
    return { from, to: end, brgDeg: bearingDeg(from, end), rangeNm: rangeNm(from, end) };
  });
  const step = createMemo(() => {
    const l = leg();
    return l && tickStep(l.rangeNm, pxPerNm(zoom(), (l.from.lat + l.to.lat) / 2));
  });

  const reset = () => {
    setPinned(null);
    setTo(null);
    grabbed = false;
  };

  const model: MeasureModel = {
    active,
    a,
    b,
    fromBoat,
    leg,
    step,
    boat,
    course,
    move: (end, p) => (end === "from" ? setPinned(p) : setTo(p)),
    setZoom,
    setGrabbed: (on) => (grabbed = on),
    seed: (point) => {
      setPinned(point);
      setTo(null);
    },
  };

  const feature = defineFeature({
    id: "measure",
    overlay: createMeasureOverlay(model),
    commands: measureCommands,
    modes: [
      {
        id: "measure",
        label: "Measure",
        enter: () => {
          reset();
          setActive(true);
        },
        // Leaving drops it: no stale line from somewhere you no longer are.
        leave: () => {
          reset();
          setActive(false);
        },
        hint: () => "Drag either end, or tap to move the far one",
        onClick: (click) => {
          if (!grabbed) setTo({ lng: click.lngLat.lng, lat: click.lngLat.lat });
          return true;
        },
        pill: (ctx) => {
          const l = leg();
          const kn = sogKn();
          const time = l && kn >= MOVING_KN ? formatDuration((l.rangeNm / kn) * 3600) : undefined;
          return {
            // At `helm` density, time alone: the status has ~60px there.
            status: time && (isHelmish(ctx.density) ? time : `${time} at ${kn.toFixed(1)} kn`),
            actions:
              pinned() && boat() ? [{ id: "boat", label: "From boat", run: () => void setPinned(null) }] : [],
          };
        },
      },
    ],
  });

  return { feature, model };
}
