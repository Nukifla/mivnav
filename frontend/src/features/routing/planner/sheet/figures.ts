// The figures of a whole route, as words. Pure.

import { clock, duration } from "../parts/format";
import { KIND } from "../weather/forecast";
import type { TripSum } from "../weather/sum";
import { daysAhead, nmFigure } from "./text";

export type FigureKey = "nm" | "time" | "eta" | "kn" | "wind" | "most" | "gust" | "wave" | "rough" | "cold" | "engine" | "starts" | "tacks" | "least";

export const FIGURES: Record<FigureKey, { name: string; short: string }> = {
  nm: { name: "Distance", short: "Distance" },
  time: { name: "Time", short: "Time" },
  eta: { name: "Arrives", short: "Arrives" },
  kn: { name: "Average speed", short: "Avg speed" },
  wind: { name: "Average wind", short: "Avg wind" },
  most: { name: "Most wind", short: "Most wind" },
  gust: { name: "Most gust", short: "Most gust" },
  wave: { name: "Highest waves", short: "Waves" },
  rough: { name: "In rough water", short: "Rough" },
  cold: { name: "Coldest", short: "Coldest" },
  engine: { name: "Engine", short: "Engine" },
  starts: { name: "Engine starts", short: "Starts" },
  tacks: { name: "Tacks", short: "Tacks" },
  least: { name: "Least depth", short: "Least depth" },
};

const NONE = "–";

/** "Tue" */
export const weekday = (ms: number): string => new Date(ms).toLocaleDateString("en-GB", { weekday: "short" });

/** "15:19", "Tue 15:19", and with the date a week or more ahead. */
export function dayClock(ms: number, now: number): string {
  const d = daysAhead(ms, now);
  if (d === 0) return clock(ms);
  if (d > 0 && d < 7) return `${weekday(ms)} ${clock(ms)}`;
  return `${new Date(ms).toLocaleDateString("en-GB", { day: "numeric", month: "short" })} ${clock(ms)}`;
}

export const engineText = (secs: number): string => (secs < 60 ? "none" : duration(secs));

export function figureText(key: Exclude<FigureKey, "least">, s: TripSum, now: number): string {
  const with_ = (v: number | null, f: (v: number) => string): string => (v === null ? NONE : f(v));
  const kn = (v: number): string => `${v.toFixed(0)} kn`;
  switch (key) {
    case "nm": {
      const [v, unit] = nmFigure(s.nm)[0]!;
      return `${v} ${unit}`;
    }
    case "time":
      return duration(s.secs);
    case "eta":
      return dayClock(s.etaMs, now);
    case "kn":
      return `${s.avgKn.toFixed(1)} kn`;
    case "wind":
      return with_(s.avgWind, kn);
    case "most":
      return with_(s.mostWind, kn);
    case "gust":
      return with_(s.mostGust, kn);
    case "wave":
      return with_(s.mostWave, (v) => `${KIND.wave.text(v)} m`);
    case "rough":
      return with_(s.roughSecs, engineText);
    case "cold":
      return with_(s.coldest, (v) => `${KIND.temp.text(v)} °C`);
    case "engine":
      return with_(s.engineSecs, engineText);
    case "starts":
      return with_(s.engineStarts, String);
    case "tacks":
      return with_(s.tacks, String);
  }
}
