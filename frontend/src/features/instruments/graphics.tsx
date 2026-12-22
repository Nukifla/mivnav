// How depth and wind look in the new dashboard.

import { formatSpeedKn, padDeg } from "../../core/format";
import { selfField, type SignalKState, type Vessel } from "../../core/signalk";
import { DEFAULT_DENSITY, DESK, type ReadCtx } from "../../core/chrome/registry";
import { ring, rose, seabed, trace, trend } from "../../core/shell/values/draw";
import { summary } from "../../core/shell/values/env";
import type { InstrumentGraphics, Stat } from "../../core/shell/values/types";
import { formatDepth, formatWindAngle, MS_TO_KN, primaryDepth } from "./model";

const FULL: ReadCtx = { density: DESK, band: "rail", room: "board" };
/** Apparent wind jumps about: from ten knots up, whole knots say enough. */
const WHOLE: ReadCtx = { ...FULL, density: DEFAULT_DENSITY };
const kn = (ms: number) => formatSpeedKn(ms * MS_TO_KN, FULL);
/** `53° S`: the side is a word of its own at this size. */
const angle = (deg: number) => formatWindAngle(deg).replace(/([PS])$/, " $1");

export function instrumentGraphics(
  signalk: SignalKState,
): Record<"depth" | "apparent" | "true" | "rose", InstrumentGraphics> {
  // Field by field, so a card runs only when its own number changed.
  const own = <K extends keyof Vessel>(k: K) => selfField(signalk, k);
  const sounder = () =>
    primaryDepth({
      lat: 0,
      lng: 0,
      depthBelowSurfaceM: own("depthBelowSurfaceM"),
      depthBelowTransducerM: own("depthBelowTransducerM"),
      depthBelowKeelM: own("depthBelowKeelM"),
      stale: own("stale"),
    });
  const depth = () => sounder()?.metres;
  const alarmAt = () => (signalk.shallowSettings().mode === "off" ? null : (signalk.shallow()?.thresholdM ?? null));
  const awa = () => own("awaDeg");
  /** A value beside the main one, only while its own sensor is live: it has no
   * room to show its age, so an old one is left out. */
  const fresh = (k: "depthBelowKeelM" | "twsMs" | "twaDeg" | "awsMs" | "awaDeg" | "headingDeg") =>
    own("stale")?.[k] === undefined ? own(k) : undefined;
  const twa = () => fresh("twaDeg");
  const hdg = () => fresh("headingDeg");

  const wind = { mini: ring({ awa }), medium: rose({ awa, twa, hdg }), large: rose({ awa, twa, hdg }), round: true };
  const bottom = seabed({ series: "depth", now: depth, alarm: alarmAt });
  const truth = trace({ series: "tws", now: () => own("twsMs"), span: 1.5 });

  const facts = (...list: ([string, string] | null)[]): Stat[] =>
    list.flatMap((f) => (f ? [{ label: f[0], value: f[1] }] : []));
  const has = <T,>(v: T | undefined, f: (v: T) => [string, string]) => (v === undefined ? null : f(v));

  return {
    depth: {
      name: "Depth",
      code: "DPT",
      usual: "00.0",
      read: () => {
        const d = depth();
        return d === undefined ? null : { value: formatDepth(d), unit: "m" };
      },
      seen: () => !!signalk.shallow()?.active && !!signalk.shallowNotice()?.acknowledged,
      mini: trend({ series: "depth", now: depth, least: (d) => Math.max(2, d * 0.15) }),
      medium: bottom,
      large: bottom,
      stats: (env) => {
        const d = sounder();
        const keel = fresh("depthBelowKeelM");
        const low = summary(env, "depth", 120);
        const a = alarmAt();
        return facts(
          // Which depth it is matters: under the keel is not under the surface.
          d && d.field !== "depthBelowKeelM" && keel !== undefined
            ? ["keel", `${formatDepth(keel)} m`]
            : d
              ? [d.words, `${formatDepth(d.metres)} m`]
              : null,
          low ? ["lowest", `${formatDepth(Math.min(low.min, d?.metres ?? low.min))} m`] : null,
          a !== null ? ["alarm", `${formatDepth(a)} m`] : null,
        );
      },
    },
    apparent: {
      ...wind,
      name: "Wind",
      code: "AWS",
      usual: "00",
      read: () => {
        const v = own("awsMs");
        return v === undefined ? null : { value: formatSpeedKn(v * MS_TO_KN, WHOLE), unit: "kn" };
      },
      stats: () => {
        return facts(
          has(fresh("awaDeg"), (v) => ["AWA", angle(v)]),
          has(fresh("twsMs"), (v) => ["TWS", `${kn(v)} kn`]),
          has(fresh("twaDeg"), (v) => ["TWA", angle(v)]),
        );
      },
    },
    true: {
      name: "True wind",
      code: "TWS",
      usual: "00.0",
      read: () => {
        const v = own("twsMs");
        return v === undefined ? null : { value: kn(v), unit: "kn" };
      },
      medium: truth,
      large: truth,
      stats: (env) => {
        const top = summary(env, "tws");
        const [h, t] = [hdg(), twa()];
        const from = t !== undefined && h !== undefined ? (h + t + 360) % 360 : undefined;
        return facts(
          has(fresh("twaDeg"), (v) => ["TWA", angle(v)]),
          has(from, (v) => ["from", `${padDeg(v)}°`]),
          top ? ["highest", `${kn(top.max)} kn`] : null,
        );
      },
    },
    // The same dial, led by the angle, so it is not a twin of the card above.
    rose: {
      ...wind,
      name: "Wind angle",
      code: "AWA",
      usual: "000°",
      read: () => {
        const v = awa();
        if (v === undefined) return null;
        const m = /^(\d+°)([PS]?)$/.exec(formatWindAngle(v));
        return m ? { value: m[1], unit: m[2] } : null;
      },
      stats: () => {
        return facts(
          has(fresh("awsMs"), (v) => ["AWS", `${kn(v)} kn`]),
          has(fresh("twsMs"), (v) => ["TWS", `${kn(v)} kn`]),
          has(fresh("twaDeg"), (v) => ["TWA", angle(v)]),
        );
      },
    },
  };
}
