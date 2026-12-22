import type { SignalKState } from "../../signalk";
import type { ValueEnv } from "../values/types";
import type { NavStale } from "./types";

/** Are the numbers old, and why. A dead link comes first: behind it nobody
 * knows about the GPS. This only changes how numbers LOOK. */
export function createStale(
  signalk: Pick<SignalKState, "fixAge" | "fixLost" | "gnssSettings">,
  env: Pick<ValueEnv, "linkAge" | "fixAge">,
): () => NavStale | null {
  return () => {
    const link = env.linkAge();
    if (link !== null) return { why: "link", age: link };
    const here = env.fixAge();
    const there = signalk.fixAge();
    if (here === null && there === null && !signalk.fixLost()) return null;
    return { why: "gps", age: Math.max(here ?? 0, there ?? 0, signalk.fixLost() ? signalk.gnssSettings().delay_s : 0) };
  };
}
