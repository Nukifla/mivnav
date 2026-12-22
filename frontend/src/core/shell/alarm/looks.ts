// The looks of the alarms whose numbers come with the SignalK stream itself,
// by instrument id. The anchor's is `createAnchorLook` in features/anchor.

import { bearingDeg } from "../../chrome/geo";
import { formatTcpa } from "../../format";
import { selfField, type SignalKState } from "../../signalk";
import { collisionSeverity, depthSeverity } from "./state";
import type { AlarmLook } from "./types";

const metres = (m: number) => (m >= 100 ? m.toFixed(0) : m.toFixed(1));

export function createLooks(signalk: SignalKState): Record<string, AlarmLook> {
  const threat = () => signalk.collision()?.threat ?? null;
  /** Where it is, seen from the wheel. */
  const direction = (t: { mmsi?: string; name?: string }): number | null => {
    const it = signalk.targets().find((v) => (t.mmsi ? v.mmsi === t.mmsi : t.name !== undefined && v.name === t.name));
    const lat = selfField(signalk, "lat");
    const lng = selfField(signalk, "lng");
    const ahead = selfField(signalk, "headingDeg") ?? selfField(signalk, "cogDeg");
    if (!it || lat === undefined || lng === undefined || ahead === undefined) return null;
    return bearingDeg({ lat, lng }, it) - ahead;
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
