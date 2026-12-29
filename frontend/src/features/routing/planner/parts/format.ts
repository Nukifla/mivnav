import { formatClock, formatDuration } from "../../../../core/format";
import type { WayGain } from "../../routing";
import type { PlanWay } from "../types";

export const clock = (ms: number): string => formatClock(0, ms);
export const nm1 = (nm: number): string => `${nm < 99.95 ? nm.toFixed(1) : nm.toFixed(0)} nm`;
export const duration = formatDuration;

const GAIN: Record<WayGain, string> = {
  faster: "faster",
  less_engine: "less engine",
  fewer_tacks: "fewer tacks",
  less_shallow: "less shallow",
  less_traffic: "less in traffic lanes",
  less_caution: "less in caution areas",
  better_surveyed: "better surveyed",
  shorter: "shorter",
};
/** Why one would take this way rather than the other: "less shallow, shorter". */
export const gainsText = (way: Pick<PlanWay, "gains">): string => (way.gains ?? []).slice(0, 2).map((g) => GAIN[g]).join(", ");
/** Beside the other way on the chart: its length, and why under it. */
export const otherWayText = (way: Pick<PlanWay, "nm" | "gains">): string => [nm1(way.nm), gainsText(way)].filter(Boolean).join("\n");
