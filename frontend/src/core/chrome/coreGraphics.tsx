// How the core values look in the new dashboard: speed, course, position and
// the boat that will pass closest.

import { formatAxis } from "../coordinate";
import { knotsFromMs } from "../cpa";
import { formatCpaNm, formatRangeStr, formatSpeedKn, formatTcpa, padDeg } from "../format";
import { hasSelf, selfField, type SignalKState, type Vessel } from "../signalk";
import { radar, trace, trend, type Blip } from "../shell/values/draw";
import { summary } from "../shell/values/env";
import type { InstrumentGraphics, Stat } from "../shell/values/types";
import { bearingDeg, rangeNm } from "./geo";
import { DESK, type ReadCtx } from "./registry";

const FULL: ReadCtx = { density: DESK, band: "rail", room: "board" };
const kn = (ms: number) => formatSpeedKn(knotsFromMs(ms), FULL);

/** "4:12" is a clock to nobody: say minutes, and seconds only when it is soon. */
export function tcpaText(min: number): string {
  if (min < 0) return "past";
  if (min < 10) return formatTcpa(min);
  const m = Math.round(min);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, "0")}`;
}

export function coreGraphics(signalk: SignalKState): Record<"sog" | "cog" | "pos" | "cpa", InstrumentGraphics> {
  // Field by field, so a card runs only when its own number changed.
  const own = <K extends keyof Vessel>(k: K) => selfField(signalk, k);
  const threat = () => signalk.collision()?.threat ?? null;

  const blips = (range: number, max: number, hotOnly: boolean): Blip[] => {
    const all = signalk.vessels();
    const me = all.find((v) => v.self);
    const hot = threat()?.id;
    if (!me) return [];
    // Bow up, like the wind rose; without a compass, the way we are going.
    const up = me.headingDeg ?? me.cogDeg ?? 0;
    const out: Blip[] = [];
    // About a minute of latitude per mile: throw out the far ones cheaply.
    const near = range / 60;
    for (const v of all) {
      const isHot = v.id === hot;
      if (v.self || (!isHot && (hotOnly || Math.abs(v.lat - me.lat) > near))) continue;
      const nm = rangeNm(me, v);
      if (!isHot && nm > range) continue;
      out.push({
        brg: bearingDeg(me, v) - up,
        nm,
        cog: v.cogDeg === undefined ? undefined : v.cogDeg - up,
        kn: v.sogMs === undefined ? undefined : knotsFromMs(v.sogMs),
        hot: isHot,
      });
    }
    // The one that matters is drawn last, so nothing lies over it.
    out.sort((a, b) => Number(b.hot) - Number(a.hot) || a.nm - b.nm);
    return out.slice(0, max).reverse();
  };
  const radarDraw = radar({
    track: () => void (signalk.vessels(), threat()),
    blips,
  });

  return {
    sog: {
      name: "Speed",
      code: "SOG",
      usual: "00.0",
      read: () => {
        const v = own("sogMs");
        return v === undefined ? null : { value: kn(v), unit: "kn" };
      },
      mini: trend({ series: "sog", now: () => own("sogMs"), least: () => 0.31 }),
      medium: trace({ series: "sog", now: () => own("sogMs"), span: 0.62 }),
      large: trace({ series: "sog", now: () => own("sogMs"), span: 0.62 }),
      stats: (env) => {
        const s = summary(env, "sog");
        const cog = own("cogDeg");
        const out: Stat[] = [];
        if (s) out.push({ label: "average", value: kn(s.avg) }, { label: "highest", value: kn(s.max) });
        if (cog !== undefined) out.push({ label: "course", value: `${padDeg(cog)}°` });
        return out;
      },
    },
    cog: {
      name: "Course",
      code: "COG",
      usual: "000°",
      read: () => {
        const v = own("cogDeg");
        return v === undefined ? null : { value: `${padDeg(v)}°` };
      },
      stats: () => {
        const h = own("headingDeg");
        const v = own("sogMs");
        const out: Stat[] = [];
        if (h !== undefined) out.push({ label: "heading", value: `${padDeg(h)}°` });
        if (v !== undefined) out.push({ label: "speed", value: `${kn(v)} kn` });
        return out;
      },
    },
    pos: {
      name: "Position",
      lines: () => {
        const [lat, lng] = [own("lat"), own("lng")];
        return hasSelf(signalk) && lat !== undefined && lng !== undefined
          ? [formatAxis(lat, "lat", 3), formatAxis(lng, "lon", 3)]
          : null;
      },
    },
    cpa: {
      name: "Closest",
      code: "CPA",
      usual: "0.00",
      read: () => {
        const t = threat();
        return t ? { value: formatCpaNm(t.cpaNm, FULL), unit: "nm" } : null;
      },
      seen: () => {
        const t = threat();
        return t?.risk === "red" && !!signalk.collisionNotices()[t.id]?.acknowledged;
      },
      round: true,
      medium: radarDraw,
      large: radarDraw,
      stats: () => {
        const t = threat();
        if (!t) return [];
        return [
          { label: "to closest", value: tcpaText(t.tcpaMin) },
          { label: t.name?.trim() || "unnamed boat", value: formatRangeStr(t.rangeNm) },
        ];
      },
    },
  };
}
