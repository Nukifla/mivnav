// What a scale line says: a round distance and how long it is on the screen.

import type maplibregl from "maplibre-gl";

const METERS_PER_NM = 1852;

/** Largest "pretty" value <= num (1/2/3/5/10 × 10^n), as MapLibre rounds scales. */
export function roundScale(num: number): number {
  const pow10 = Math.pow(10, `${Math.floor(num)}`.length - 1);
  const d = num / pow10;
  if (d >= 10) return pow10 * 10;
  if (d >= 5) return pow10 * 5;
  if (d >= 3) return pow10 * 3;
  if (d >= 2) return pow10 * 2;
  if (d >= 1) return pow10;
  const decimals = Math.pow(10, Math.ceil(-Math.log(d) / Math.LN10));
  return (pow10 * Math.round(d * decimals)) / decimals;
}

/** The line for `meters` across `maxPx`: shorter than that, since it shows a
 * rounded distance. Metres below 1 nm. */
export function scaleLine(meters: number, maxPx: number): { px: number; text: string } {
  const nm = meters / METERS_PER_NM;
  const [span, unit] = nm >= 1 ? [nm, "nm"] : [meters, "m"];
  const value = roundScale(span);
  return { px: maxPx * (value / span), text: `${value} ${unit}` };
}

export function scaleOf(map: maplibregl.Map, maxPx: number): { px: number; text: string } {
  const { x, y } = map.project(map.getCenter());
  return scaleLine(map.unproject([x - maxPx / 2, y]).distanceTo(map.unproject([x + maxPx / 2, y])), maxPx);
}
