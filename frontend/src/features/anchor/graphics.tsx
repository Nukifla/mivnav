// How the anchor watch looks in the new dashboard. SignalK alone decides when
// the anchor drags: the colour comes from its alarm, never from these numbers.

import { anchorWatch, type SignalKState } from "../../core/signalk";
import { formatSpeedKn } from "../../core/format";
import { knotsFromMs } from "../../core/cpa";
import { DESK } from "../../core/chrome/registry";
import { bearingDeg, type GeoPoint } from "../../core/chrome/geo";
import { gauge, swing } from "../../core/shell/values/draw";
import type { InstrumentGraphics, Stat } from "../../core/shell/values/types";
import { anchorPhase, anchorPoint, fromAnchorM, isAlarming } from "./model";

export function anchorGraphics(src: {
  signalk: SignalKState;
  boat: () => GeoPoint | null;
  maxSeenM: () => number | undefined;
}): InstrumentGraphics {
  const a = () => src.signalk.anchor();
  const watch = () => anchorWatch(src.signalk);
  /** The furthest anyone has seen: this screen, or the server. */
  const furthest = () => {
    const [x, y] = [src.maxSeenM(), watch()?.furthestM ?? undefined];
    return x === undefined ? y : y === undefined ? x : Math.max(x, y);
  };
  const out = () => fromAnchorM(a(), src.boat());
  const limit = () => a()?.maxRadiusM;
  const share = (m: number | undefined) => {
    const l = limit();
    return m === undefined || !l ? null : m / l;
  };
  const over = () => isAlarming(a());
  const used = () => share(out());
  const most = () => share(furthest());
  const m = (v: number) => `${Math.round(v)} m`;

  return {
    name: "Anchor",
    usual: "00",
    round: "large",
    read: () => {
      const phase = anchorPhase(a());
      if (phase !== "down" && phase !== "dropping") return null;
      const d = out();
      const l = limit();
      // Marked, but nothing is watching yet: that is the thing to say.
      if (phase === "dropping" || l === undefined) return { value: "No alarm" };
      return d === undefined ? null : { value: String(Math.round(d)), unit: `of ${Math.round(l)} m`, fromFix: true };
    },
    seen: () => over() && !!a()?.alarm?.acknowledged,
    medium: gauge({ used, most, over }),
    large: swing({
      at: () => {
        const p = anchorPoint(a());
        const b = src.boat();
        const s = used();
        return p && b && s !== null ? { brg: bearingDeg(p, b), share: s } : null;
      },
      most,
      over,
    }),
    stats: () => {
      const list: Stat[] = [];
      const seen = furthest();
      const brg = a()?.bearingTrueDeg;
      if (anchorPhase(a()) === "dropping") {
        const d = out();
        if (d !== undefined) list.push({ label: "from anchor", value: m(d) });
      }
      if (seen !== undefined) list.push({ label: "furthest", value: m(seen) });
      if (brg !== undefined) list.push({ label: "to anchor", value: `${String(Math.round(brg) % 360).padStart(3, "0")}°` });
      const wind = watch()?.mostWindMs;
      if (wind != null)
        list.push({ label: "most wind", value: `${formatSpeedKn(knotsFromMs(wind), { density: DESK, band: "rail", room: "board" })} kn` });
      return list;
    },
  };
}
