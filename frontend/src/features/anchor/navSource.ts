// The anchor watch for the bar at the top of the chart (core/shell/nav).
// SignalK watches and alarms; this only reads it and passes commands on.

import { createEffect, createMemo, createSignal, on, type Accessor } from "solid-js";
import { anchorSeverity } from "../../core/shell/alarm/state";
import type { AlarmLook } from "../../core/shell/alarm/types";
import { createStale } from "../../core/shell/nav/stale";
import type { AnchorNav, NavMessage } from "../../core/shell/nav/types";
import type { HistorySource, ValueEnv } from "../../core/shell/values/types";
import { anchorWatch, selfField, type SignalKState } from "../../core/signalk";
import type { AnchorController, AnchorFeedback } from "./client";
import { anchorAlertText, anchorLive, anchorPhase, armRadiusFromHere, clampRadius, fromAnchorM, isAlarming, isAnchored } from "./model";

export interface AnchorNavDeps {
  signalk: SignalKState;
  controller: AnchorController;
  /** `AnchorFeature.control.maxSeenM`. */
  maxSeenM: () => number | undefined;
  /** `AnchorFeature.placeOnChart`. */
  placeOnChart: (radiusM: number | null) => void;
  history: HistorySource;
  env: Pick<ValueEnv, "linkAge" | "fixAge">;
  now: Accessor<number>;
}

/** After the server took a new limit, how long SignalK may need to show it. */
const CONFIRM_MS = 8_000;

const orNull = (v: number | null | undefined): number | null => (v === undefined || v === null || !Number.isFinite(v) ? null : v);

/** Did it happen or not: that comes first, then the reason. */
export function feedbackMessage(fb: AnchorFeedback | null): NavMessage | null {
  if (!fb || fb.kind === "pending" || fb.kind === "ok") return null;
  const failed = fb.kind === "unreachable" || fb.kind === "error";
  return { text: `${fb.label} did not work. ${fb.message}`, tone: failed ? "alarm" : "notice" };
}

export function createAnchorNav(d: AnchorNavDeps): AnchorNav {
  const a = d.signalk.anchor;
  const watch = () => anchorWatch(d.signalk);
  const boat = () => {
    const lat = selfField(d.signalk, "lat");
    const lng = selfField(d.signalk, "lng");
    return lat === undefined || lng === undefined ? null : { lat, lng };
  };
  const phase = createMemo(() => anchorPhase(a()));
  const stale = createMemo(createStale(d.signalk, d.env));
  const ready = () => anchorLive(d.signalk.status()) && d.env.linkAge() === null;
  const limitM = () => orNull(a()?.maxRadiusM);

  // Chosen with -5/+5 while the chain goes out; forgotten with the phase.
  const [chosen, setChosen] = createSignal<number | null>(null);
  createEffect(on(phase, () => setChosen(null)));
  const here = () => orNull(armRadiusFromHere(a(), boat()));
  const hereM = () => (phase() === "dropping" ? (chosen() ?? here()) : here());

  // Limits go out one at a time and only the newest waits, so quick taps can
  // neither overtake each other nor all start from the same old number.
  const [wanted, setWanted] = createSignal<number | null>(null);
  let sending = false;
  let giveUp: ReturnType<typeof setTimeout> | undefined;
  const forget = () => {
    clearTimeout(giveUp);
    setWanted(null);
  };
  const send = async () => {
    if (sending) return;
    sending = true;
    try {
      for (let m = wanted(); m !== null; ) {
        const out = await d.controller.setRadius(m);
        if (out.status !== "ok") return forget();
        const next = wanted();
        if (next === m) {
          // SignalK may have been quicker than the answer.
          if (Math.round(limitM() ?? -1) === m) return forget();
          clearTimeout(giveUp);
          giveUp = setTimeout(forget, CONFIRM_MS);
          return;
        }
        m = next;
      }
    } finally {
      sending = false;
    }
  };
  const ask = (m: number) => {
    clearTimeout(giveUp);
    setWanted(clampRadius(m));
    void send();
  };
  createEffect(() => {
    const l = limitM();
    const w = wanted();
    if (w !== null && l !== null && Math.round(l) === w && !sending) forget();
  });
  createEffect(on(phase, (p) => p !== "down" && p !== "dropping" && forget()));

  const [dismissed, setDismissed] = createSignal<AnchorFeedback | null>(null);

  return {
    kind: "anchor",
    active: createMemo(() => isAnchored(a())),
    stale,
    now: d.now,
    dropping: () => phase() === "dropping",
    dragging: createMemo(() => isAlarming(a())),
    outM: () => orNull(fromAnchorM(a(), boat())),
    limitM,
    furthestM: () => {
      const all = [d.maxSeenM(), watch()?.furthestM].filter((v): v is number => typeof v === "number");
      return all.length > 0 ? Math.max(...all) : null;
    },
    bearingDeg: () => orNull(a()?.bearingTrueDeg),
    mostWindMs: () => orNull(watch()?.mostWindMs),
    leastDepthM: () => orNull(watch()?.leastDepthM),
    depthM: () => orNull(selfField(d.signalk, "depthBelowSurfaceM") ?? selfField(d.signalk, "depthBelowTransducerM")),
    windShiftDeg: () => {
      const then = watch()?.windDirAtDropDeg;
      const hdg = selfField(d.signalk, "headingDeg");
      const twa = selfField(d.signalk, "twaDeg");
      const old = selfField(d.signalk, "stale");
      if (then === undefined || then === null || hdg === undefined || twa === undefined) return null;
      if (old?.headingDeg !== undefined || old?.twaDeg !== undefined) return null;
      return ((((hdg + twa - then + 180) % 360) + 360) % 360) - 180;
    },
    droppedMs: () => orNull(Date.parse(watch()?.droppedAt ?? "")),
    history: () => {
      d.history.version("anchor");
      const stepS = d.history.stepS;
      return { stepS, samples: d.history.read("anchor", Math.round(3600 / stepS)) };
    },
    hereM,
    wantedM: wanted,
    ready,
    step: (delta) => {
      if (phase() === "dropping") {
        const from = hereM();
        if (from !== null) setChosen(clampRadius(from + delta));
        return;
      }
      const from = wanted() ?? limitM();
      if (from !== null) ask(from + delta);
    },
    setHere: () => {
      const m = hereM();
      if (m !== null) ask(m);
    },
    raise: () => void d.controller.raise(),
    move: () => {
      const m = wanted() ?? limitM();
      d.placeOnChart(m === null ? null : clampRadius(m));
    },
    message: createMemo(() => {
      const fb = d.controller.feedback();
      return fb === dismissed() ? null : feedbackMessage(fb);
    }),
    dismissMessage: () => setDismissed(d.controller.feedback()),
  };
}

/** The anchor alarm's card: how far out, of how much. For the instrument
 * `anchor.watch`. Whether there is an alarm at all is SignalK's to say. */
export function createAnchorLook(signalk: SignalKState, env: Pick<ValueEnv, "linkAge" | "fixAge">): AlarmLook {
  const a = signalk.anchor;
  const stale = createStale(signalk, env);
  const out = () => orNull(a()?.currentRadiusM);
  return {
    face: () => {
      const limit = orNull(a()?.maxRadiusM);
      const m = out();
      // "No position received" and the like are not about a distance.
      if (m === null || limit === null || !/DRAGGING$/.test(anchorAlertText(a())[0])) return null;
      return {
        icon: { kind: "anchor" },
        title: "Anchor dragging",
        value: { v: String(Math.round(limit)), u: "m limit" },
        big: { v: `${Math.round(m)} m`, label: "from the anchor" },
        old: stale() !== null,
      };
    },
    severity: () => {
      const m = out();
      return m === null || stale() !== null ? null : anchorSeverity(m);
    },
    worse: "further out",
    sounds: () => true,
  };
}
