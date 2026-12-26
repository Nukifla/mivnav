// The map crosshair ring, shared by MapView's markers.

import type { Component } from "solid-js";
import { MARKER_HALO } from "../style/colors";

/**
 * The four arm ticks of a crosshair, as one path: `inner` is the gap from
 * centre, `outer` the tip.
 */
const crossArms = (inner: number, outer: number): string => {
  const span = outer - inner;
  return `M0 -${outer}V-${inner}M0 ${inner}v${span}M-${outer} 0h${span}M${inner} 0h${span}`;
};

/**
 * The map crosshair ring: haloed ring + arm ticks. `pop` gives it a
 * scale+fade-in on mount (index.css, reduced-motion aware).
 */
export const CrosshairMarker: Component<{
  /** svg width/height in px (viewBox is centred on 0). */
  px: number;
  r: number;
  /** arm inner gap and outer tip. */
  inner: number;
  outer: number;
  /** inner-stroke colour — accent or magenta. */
  color: string;
  /**
   * halo colour behind the ring, per palette: day white would dazzle on the
   * night chart. Defaults to day white.
   */
  halo?: string;
  haloWidth: number;
  innerWidth: number;
  pop?: boolean;
}> = (props) => {
  const ext = () => props.px / 2;
  const arms = () => crossArms(props.inner, props.outer);
  return (
    <svg
      class={props.pop ? "mivnav-pop-in" : undefined}
      width={props.px}
      height={props.px}
      viewBox={`-${ext()} -${ext()} ${props.px} ${props.px}`}
      style={{ display: "block" }}
      aria-hidden="true"
    >
      <g fill="none" stroke={props.halo ?? MARKER_HALO} stroke-width={props.haloWidth} stroke-linecap="round">
        <circle r={props.r} />
        <path d={arms()} />
      </g>
      <g fill="none" stroke={props.color} stroke-width={props.innerWidth} stroke-linecap="round">
        <circle r={props.r} />
        <path d={arms()} />
      </g>
    </svg>
  );
};
