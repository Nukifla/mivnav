// What a man overboard shows in its alarm bar: how far back, and which way.

import { knotsFromMs } from "../../core/cpa";
import { formatClock, formatDuration, formatRange, padDeg } from "../../core/format";
import type { AlarmLook } from "../../core/shell/alarm";
import { selfField, type SignalKState } from "../../core/signalk";
import type { MobModel } from "./index";
import { elapsedS, formatElapsed, markPoint } from "./model";

export function createMobLook(signalk: SignalKState, m: Pick<MobModel, "mark" | "fix" | "now" | "unsent" | "navigate" | "clearAsked" | "pressClear">): AlarmLook {
  const since = () => formatElapsed(elapsedS(m.mark()?.at ?? "", m.now()));
  /** From the bow, −180 … 180. */
  const side = (bearing: number): number | null => {
    const bow = selfField(signalk, "headingDeg") ?? selfField(signalk, "cogDeg");
    return bow === undefined ? null : ((((bearing - bow + 180) % 360) + 360) % 360) - 180;
  };
  const where = (deg: number): string => {
    const d = Math.round(Math.abs(deg));
    return d > 165 ? "Right behind you" : d < 15 ? "Right ahead" : `${d}° to ${deg > 0 ? "starboard" : "port"}`;
  };
  return {
    // Raised by another display there is no mark of ours to steer to or clear.
    actions: () => {
      const mark = m.mark();
      if (!mark) return [];
      const clear = { label: m.clearAsked() ? "Tap again" : "Clear", run: m.pressClear };
      return markPoint(mark) && !m.unsent() ? [{ label: "Steer", run: () => void m.navigate() }, clear] : [clear];
    },
    // Without a position there is only the time: the plain words say it best.
    face: () => {
      const f = m.fix();
      if (!m.mark() || !f) return null;
      const r = formatRange(f.rangeNm);
      return {
        icon: { kind: "mob" },
        title: "Man overboard",
        value: { v: `${padDeg(f.bearingDeg)}°`, u: "bearing" },
        big: { v: `${r.value} ${r.unit}`, label: "away" },
        sub: `${since()} in the water`,
      };
    },
    more: () => {
      const mark = m.mark();
      const f = m.fix();
      if (!mark || !f) return null;
      const deg = side(f.bearingDeg);
      const kn = knotsFromMs(selfField(signalk, "sogMs") ?? 0);
      return {
        cells: [
          [formatClock(0, Date.parse(mark.at)), "went over"],
          [`${kn.toFixed(1)} kn`, "your speed"],
          [kn > 0.5 ? formatDuration((f.rangeNm / kn) * 3600) : "—", "back at this speed"],
        ],
        text: deg === null ? "No heading: steer by the bearing" : where(deg),
        picture: deg === null ? null : { kind: "bearing", deg },
      };
    },
  };
}
