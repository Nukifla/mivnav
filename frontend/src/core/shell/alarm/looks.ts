// The looks of the alarms whose numbers come with the SignalK stream itself,
// by instrument id. The anchor's is `createAnchorLook` in features/anchor.

import { bearingDeg } from "../../chrome/geo";
import { knotsFromMs } from "../../cpa";
import { formatClock, formatRangeStr, formatTcpa, padDeg } from "../../format";
import { selfField, type SignalKState } from "../../signalk";
import { collisionSeverity, depthSeverity } from "./state";
import { passing, type Moving, type Passing } from "./passing";
import type { AlarmLook } from "./types";
import type { HistorySource } from "../values";

const metres = (m: number) => (m >= 100 ? m.toFixed(0) : m.toFixed(1));

/** How far back "a while ago" is. */
const BACK_S = 300;
/** Less change than this in that time is no change. */
const FLAT_M = 0.2;

export function createLooks(signalk: SignalKState, history?: HistorySource): Record<string, AlarmLook> {
  const threat = () => signalk.collision()?.threat ?? null;
  const target = (t: { mmsi?: string; name?: string }) => signalk.targets().find((v) => (t.mmsi ? v.mmsi === t.mmsi : t.name !== undefined && v.name === t.name));
  /** Where it is, seen from the wheel. */
  const direction = (t: { mmsi?: string; name?: string }): number | null => {
    const it = target(t);
    const lat = selfField(signalk, "lat");
    const lng = selfField(signalk, "lng");
    const ahead = selfField(signalk, "headingDeg") ?? selfField(signalk, "cogDeg");
    if (!it || lat === undefined || lng === undefined || ahead === undefined) return null;
    return bearingDeg({ lat, lng }, it) - ahead;
  };
  /** How it goes by, from both boats' own course and speed. */
  const passes = (t: { mmsi?: string; name?: string }): Passing | null => {
    const it = target(t);
    const own = { lat: selfField(signalk, "lat"), lng: selfField(signalk, "lng"), cogDeg: selfField(signalk, "cogDeg"), sogMs: selfField(signalk, "sogMs") };
    if (!it || own.lat === undefined || own.lng === undefined || own.cogDeg === undefined || own.sogMs === undefined || it.cogDeg === undefined || it.sogMs === undefined) return null;
    return passing(own as Moving, it as Moving, selfField(signalk, "headingDeg") ?? own.cogDeg);
  };
  /** The last minutes' depths, oldest first, now at the end. */
  const depths = (now: number): number[] => {
    if (!history) return [now];
    history.version("depth");
    const all = Array.from(history.read("depth", Math.round(BACK_S / history.stepS)));
    return [...all.filter((v): v is number => v !== null), now];
  };
  const trend = (now: number): string => {
    const all = depths(now);
    if (all.length < 4) return "";
    const d = now - all[0]!;
    return Math.abs(d) < FLAT_M ? "Depth steady" : d < 0 ? "Getting shallower" : "Getting deeper";
  };
  return {
    "ais.cpa": {
      face: () => {
        const t = threat();
        if (!t) return null;
        return {
          icon: { kind: "dial", deg: direction(t) },
          title: t.name ?? "Unnamed vessel",
          value: { v: t.cpaNm.toFixed(2), u: "nm CPA" },
          big: { v: formatTcpa(t.tcpaMin), label: "to closest" },
          sub: passes(t)?.says ?? "",
        };
      },
      more: () => {
        const t = threat();
        if (!t) return null;
        const it = target(t);
        const p = passes(t);
        const lat = selfField(signalk, "lat");
        const lng = selfField(signalk, "lng");
        const brg = it && lat !== undefined && lng !== undefined ? `${padDeg(bearingDeg({ lat, lng }, it))}°` : "—";
        const at = t.tcpaMin >= 0 ? ` at ${formatClock(t.tcpaMin * 60)}` : "";
        return {
          cells: [
            [formatRangeStr(t.rangeNm), "away now"],
            [brg, "bearing"],
            [it?.sogMs === undefined ? "—" : `${knotsFromMs(it.sogMs).toFixed(1)} kn`, "its speed"],
            [it?.cogDeg === undefined ? "—" : `${padDeg(it.cogDeg)}°`, "its course"],
          ],
          text: p ? `${p.says}, ${t.cpaNm.toFixed(2)} nm off${at}` : `Closest ${t.cpaNm.toFixed(2)} nm${at}`,
          picture: p ? { kind: "pass", at: p.at, way: p.way } : null,
        };
      },
      severity: () => {
        const t = threat();
        return t ? collisionSeverity(t.cpaNm, t.tcpaMin) : null;
      },
      worse: "closer now",
      subject: () => threat()?.id ?? "",
      sounds: () => signalk.collisionSettings().sound,
    },
    "env.depth": {
      face: () => {
        const s = signalk.shallow();
        if (!s) return null;
        return {
          icon: { kind: "depth" },
          title: "Shallow water",
          value: { v: String(Number(s.thresholdM.toFixed(1))), u: "m limit" },
          big: { v: `${metres(s.depthM)} m`, label: "depth now" },
          sub: trend(s.depthM),
        };
      },
      more: () => {
        const s = signalk.shallow();
        if (!s) return null;
        const all = depths(s.depthM);
        const ago = history ? Math.round(((all.length - 1) * history.stepS) / 60) : 0;
        const keel = selfField(signalk, "depthBelowKeelM");
        const under = s.thresholdM - s.depthM;
        return {
          cells: [
            [ago > 0 ? `${metres(all[0]!)} m` : "—", ago > 0 ? `${ago} min ago` : "earlier"],
            [`${metres(Math.min(...all))} m`, "least since"],
            ...(keel === undefined ? [] : [[`${metres(keel)} m`, "under keel"] as const]),
            [`${Number(s.thresholdM.toFixed(1))} m`, "limit"],
          ],
          text: under > 0 ? `${metres(under)} m less than your limit` : "At your limit",
          picture: { kind: "depth", samples: all, limit: s.thresholdM },
        };
      },
      severity: () => {
        const s = signalk.shallow();
        return s ? depthSeverity(s.depthM) : null;
      },
      worse: "less water",
      sounds: () => signalk.shallowSettings().sound,
    },
  };
}
