// What one value says right now, as plain data: text, age, urgency and the
// words for a screen reader. Pure, so the safety rules are tested without a DOM.

import { DESK, urgencyOf, type Instrument, type ReadCtx } from "../../chrome/registry";
import type { ValueEnv } from "./types";

export const MISSING = "—";

/** `seen` = an accepted alarm, still true. */
export type FaceUrgency = "" | "notice" | "alarm" | "seen";

export interface Face {
  value: string;
  unit: string;
  /** The value is fixed lines (a position), joined by newlines. */
  lines: boolean;
  missing: boolean;
  /** Seconds, when the value is old; else `null`. */
  age: number | null;
  urgency: FaceUrgency;
}

// Full precision always: these cards measure their text and fit it, so nothing
// has to shed a digit the way the old rail did.
const CTX: ReadCtx = { density: DESK, band: "rail", room: "board" };

/** "—", "– –", "– –:– –": every way the readings say "nothing". */
const isBlank = (s: string): boolean => /^[\s\u2013\u2014\u2212:-]*$/.test(s);

const oldest = (...ages: (number | null | undefined)[]): number | null => {
  let m: number | null = null;
  for (const a of ages) if (a !== null && a !== undefined && (m === null || a > m)) m = a;
  return m;
};

/**
 * @param userAdded a value the user added themselves. It can never be urgent,
 *   whatever built it says.
 */
export function readFace(inst: Instrument, env: ValueEnv, userAdded = false): Face {
  // Nothing to tell right now (no route, no alarm): it keeps its place, empty.
  if (inst.when && !inst.when()) return { value: MISSING, unit: "", lines: false, missing: true, age: null, urgency: "" };
  const g = inst.graphics;
  let value = MISSING;
  let unit = "";
  let lines = false;
  let fromFix = false;
  if (g?.lines) {
    const l = g.lines();
    if (l && l.length > 0) {
      value = l.join("\n");
      lines = true;
    }
  } else if (g?.read) {
    const r = g.read();
    if (r) {
      value = r.value;
      unit = r.unit ?? "";
      fromFix = r.fromFix ?? false;
    }
  } else {
    const r = inst.read(CTX);
    if (r.state !== "null") {
      value = r.value;
      unit = r.unit ?? "";
      // A degree sign belongs to the number, not to the small unit after it.
      const m = /^°([TM]?)$/.exec(unit);
      if (m) {
        value += "°";
        unit = m[1];
      }
    }
  }
  const missing = isBlank(value);
  if (missing) {
    value = MISSING;
    unit = "";
    lines = false;
  }
  const stale = oldest(env.linkAge(), inst.staleAge?.(), g?.needsFix ? env.fixAge() : null);
  let urgency: FaceUrgency = "";
  // Old data never raises anything; the alarm card has its own rules.
  if (stale === null && !userAdded) {
    const u = urgencyOf(inst);
    if (u === "alarm") urgency = "alarm";
    else if (u === "notice") urgency = g?.seen?.() ? "seen" : "notice";
  }
  return { value, unit, lines, missing, age: missing ? null : oldest(stale, fromFix ? env.fixAge() : null), urgency };
}

export function ageText(s: number): string {
  if (s < 60) return `${Math.max(0, Math.round(s))} s`;
  if (s < 3600) return `${Math.floor(s / 60)} min`;
  if (s < 172_800) return `${Math.floor(s / 3600)} h`;
  return `${Math.floor(s / 86_400)} d`;
}

const SPOKEN: Record<string, string> = {
  kn: "knots",
  "m/s": "metres per second",
  "km/h": "kilometres per hour",
  m: "metres",
  ft: "feet",
  km: "kilometres",
  nm: "nautical miles",
  "nm P": "nautical miles to port",
  "nm S": "nautical miles to starboard",
  "m P": "metres to port",
  "m S": "metres to starboard",
  P: "port",
  S: "starboard",
  T: "true",
  M: "magnetic",
  "°C": "degrees Celsius",
  "°F": "degrees Fahrenheit",
  V: "volts",
  A: "amps",
  W: "watts",
  "%": "percent",
  h: "hours",
  min: "minutes",
  s: "seconds",
};

const spokenAge = (s: number): string =>
  ageText(s)
    .replace(/^1 s$/, "1 second")
    .replace(/^1 min$/, "1 minute")
    .replace(/^1 h$/, "1 hour")
    .replace(/^1 d$/, "1 day")
    .replace(/ s$/, " seconds")
    .replace(/ min$/, " minutes")
    .replace(/ h$/, " hours")
    .replace(/ d$/, " days");

/** "Depth 8.4 metres", "Speed 6.1 knots, 14 seconds old", "Closest, no data". */
export function spoken(name: string, f: Face): string {
  if (f.missing) return `${name}, no data`;
  const value = f.lines ? f.value.replace(/\n/g, ", ") : f.value.replace(/°$/, " degrees");
  const unit = f.unit ? ` ${SPOKEN[f.unit] ?? f.unit}` : "";
  const age = f.age === null ? "" : `, ${spokenAge(f.age)} old`;
  const u =
    f.urgency === "alarm"
      ? ", alarm"
      : f.urgency === "seen"
        ? ", accepted alarm"
        : f.urgency === "notice"
          ? ", warning"
          : "";
  return `${name} ${value}${unit}${age}${u}`;
}
