// The pilot in the new dashboard: a new skin on the SAME controller, hold and
// liveness rules as ./ui.tsx. SAFETY: docs/architecture/autopilot-ui-safety.md.
//   - every control is dead unless the pilot is live (`apMode`), and is checked
//     again at the moment it fires, not only when it was drawn;
//   - engaging is a 600 ms hold, standby is one press;
//   - "did not happen" is said loudly, in the place of the controls it is about.

import { createRoot, onCleanup, untrack } from "solid-js";
import { createHoldToFire, type ApFeedback, type AutopilotController, type Direction } from "../../core/autopilot";
import { selfField, type SignalKState } from "../../core/signalk";
import { padDeg } from "../../core/format";
import { dot, rudder } from "../../core/shell/values/draw";
import type { Body, BodyCtx, FaceReading, InstrumentGraphics, Stat } from "../../core/shell/values/types";
import { apMode, isWind, rudTxt } from "./ui";
import "./shellPilot.css";

/** The number: the course (or wind angle) it steers, "Stby", or nothing when
 * we cannot tell. A wind angle keeps its sign: which side is positive is the
 * pilot's own business (core/autopilot.ts). */
export function pilotReading(signalk: Pick<SignalKState, "status" | "autopilot">): FaceReading | null {
  const ap = signalk.autopilot();
  const mode = apMode(signalk.status(), ap);
  if (mode === "unknown") return null;
  if (mode === "standby") return { value: "Stby" };
  const t = ap?.targetDeg;
  if (t === undefined || !Number.isFinite(t)) return { value: "On" };
  if (!isWind(ap?.mode)) return { value: `${padDeg(((t % 360) + 360) % 360)}°` };
  const r = Math.round(t);
  return { value: `${r > 0 ? "+" : r < 0 ? "−" : ""}${Math.abs(r)}°`, unit: "wind" };
}

const MODE_NAMES: Record<string, string> = { nav: "Route", gps: "GPS", compass: "Compass", wind: "Wind", "true wind": "True wind" };
export const modeName = (m: string): string =>
  MODE_NAMES[m.toLowerCase()] ?? (m ? m.charAt(0).toUpperCase() + m.slice(1) : "—");

/** The outcome of the last command in plain words. `bad` must not be missed. */
export function feedbackText(fb: ApFeedback): { text: string; bad: boolean } {
  const what = fb.label
    .replace(/^Disengage$/, "Standby")
    .replace(/^Mode (.+)$/, (_, m: string) => modeName(m))
    .replace(/^→ /, "");
  switch (fb.kind) {
    case "pending":
      return { text: `${what}…`, bad: false };
    case "ok":
      return { text: `${what} ✓`, bad: false };
    case "unreachable":
      return { text: `${what} did NOT happen. The pilot did not answer.`, bad: true };
    case "refused":
      return { text: `The pilot refused: ${fb.message ?? what}`, bad: true };
    case "unavailable":
      return { text: fb.message ?? "This server cannot command the pilot.", bad: true };
    case "error":
      return { text: fb.message ?? `${what} failed.`, bad: true };
  }
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text = ""): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  e.className = cls;
  if (text) e.textContent = text;
  return e;
}
function button(cls: string, text: string, aria?: string): HTMLButtonElement {
  const b = el("button", `vp-b ${cls}`);
  b.type = "button";
  b.append(el("span", "", text));
  if (aria) b.setAttribute("aria-label", aria);
  return b;
}
const enable = (b: HTMLButtonElement | HTMLSelectElement, on: boolean) => {
  if (b.disabled === on) b.disabled = !on;
};
const show = (e: HTMLElement, on: boolean) => {
  if (e.hidden === on) e.hidden = !on;
};

/** More modes than this do not fit side by side: then a list. */
const MAX_SEGMENTS = 5;
const OK_SHOWN_MS = 4000;

function pilotBody(signalk: SignalKState, controller: AutopilotController | undefined, c: BodyCtx): Body | null {
  if (c.form === "shelf" || c.form === "row" || (c.form === "card" && c.size === "S")) return null;
  const pull = c.form === "pull";
  const large = pull || c.size === "L";
  const root = el("div", `vp${large ? " large" : ""}${pull ? " pull" : ""}${c.fine ? " fine" : ""}`);

  const ap = () => signalk.autopilot();
  const mode = () => apMode(signalk.status(), ap());
  const live = () => !!controller && mode() !== "unknown";
  const engaged = () => !!controller && mode() === "engaged";
  /** The state as it is when a finger lands, not as it was last drawn. */
  const now = (f: () => boolean) => untrack(f);

  /* engage and standby are two buttons, never one that changes its meaning
     under a finger still resting on it */
  const engage = button("go", pull && !c.fine ? "Engage" : "Hold to engage", "Engage the autopilot, hold down");
  const standby = button("stop", "Standby", "Autopilot to standby");
  engage.title = "Hold to engage";
  const width = c.fine ? (large ? 112 : 104) : pull ? (c.w > 340 ? 112 : 96) : Math.min(146, Math.round(c.w * 0.44));
  const right = c.fine ? (pull ? 44 : 12) : pull ? 104 : 14;
  const bh = c.fine ? 32 : 60;
  for (const b of [engage, standby]) {
    b.style.cssText = `right:${right}px;width:${width}px;height:${bh}px;top:${c.fine ? 14 : large ? (pull ? 32 : 14) : Math.round((c.h - bh) / 2)}px`;
  }

  root.style.setProperty("--vp-right", `${right + width + 8}px`);

  // The rAF fill of the old skin is not needed: CSS draws it.
  const hold = createRoot((dispose) => {
    const h = createHoldToFire({
      onFire: () => {
        engage.classList.remove("held");
        if (now(() => mode() === "standby")) void controller?.engage();
      },
      raf: () => 0,
      cancelRaf: () => {},
    });
    onCleanup(h.dispose);
    return { ...h, end: dispose };
  });
  const press = () => {
    if (!controller || now(() => mode() !== "standby")) return;
    engage.classList.add("held");
    hold.start();
  };
  const release = () => {
    engage.classList.remove("held");
    hold.cancel();
  };
  engage.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    engage.focus({ preventScroll: true });
    press();
  });
  for (const t of ["pointerup", "pointerleave", "pointercancel", "blur"]) engage.addEventListener(t, release);
  engage.addEventListener("contextmenu", (e) => e.preventDefault());
  // The keyboard holds too: the same 600 ms, let go to stop.
  engage.addEventListener("keydown", (e) => {
    if (e.key !== " " && e.key !== "Enter") return;
    e.preventDefault();
    if (!e.repeat) press();
  });
  engage.addEventListener("keyup", release);
  standby.addEventListener("click", () => void controller?.disengage());
  root.append(engage, standby);

  /* mode, course and tack */
  let paintLarge: (() => void) | null = null;
  if (large) {
    const rows = el("div", "vp-rows");
    const tacks = el("div", "vp-row tack");
    const moves: [string, "tack" | "gybe", Direction][] = [
      ["Tack P", "tack", "port"],
      ["Tack S", "tack", "starboard"],
      ["Gybe P", "gybe", "port"],
      ["Gybe S", "gybe", "starboard"],
    ];
    const tackButtons = moves.map(([t, act, dir]) => {
      const b = button("", t, `${act === "tack" ? "Tack" : "Gybe"} to ${dir}`);
      b.addEventListener("click", () => {
        if (now(engaged)) void controller![act](dir);
      });
      return b;
    });
    tacks.append(...tackButtons);
    const seg = el("div", "vp-seg");
    seg.setAttribute("role", "group");
    seg.setAttribute("aria-label", "Pilot mode");
    const steps = el("div", "vp-row");
    const stepButtons = [-10, -1, 1, 10].map((d) => {
      const b = button("", `${d < 0 ? "−" : "+"}${Math.abs(d)}`, `${d < 0 ? "Minus" : "Plus"} ${Math.abs(d)} degrees`);
      b.addEventListener("click", () => {
        if (now(engaged)) void controller!.adjust(d);
      });
      return b;
    });
    steps.append(...stepButtons);
    rows.append(tacks, seg, steps);
    root.append(rows);

    const set = (m: string) => {
      if (now(live) && m) void controller!.setMode(m);
    };
    let modes: readonly string[] | null = null;
    let segments: { m: string; b: HTMLButtonElement; on: boolean | null }[] = [];
    let list: HTMLSelectElement | null = null;
    const rebuild = (all: readonly string[], current: string | undefined) => {
      segments = [];
      list = null;
      seg.classList.remove("list");
      if (all.length === 0) return void seg.replaceChildren(el("span", "vp-mode"));
      if (all.length <= MAX_SEGMENTS) {
        segments = all.map((m) => {
          const b = button("", modeName(m));
          b.addEventListener("click", () => set(m));
          return { m, b, on: null };
        });
        return void seg.replaceChildren(...segments.map((x) => x.b));
      }
      const s = el("select", "vp-list");
      s.setAttribute("aria-label", "Pilot mode");
      // A mode missing from the pilot's own list still shows: the box must
      // never seem to say another one.
      const names = current && !all.includes(current) ? [current, ...all] : all;
      for (const m of names) s.append(new Option(modeName(m), m));
      s.addEventListener("change", () => set(s.value));
      seg.classList.add("list");
      seg.replaceChildren(s);
      list = s;
    };
    paintLarge = () => {
      const on = engaged();
      const ok = live();
      const current = ap()?.mode;
      const windy = ok && isWind(current);
      root.classList.toggle("windy", windy);
      show(tacks, windy);
      for (const b of tackButtons) enable(b, on);
      for (const b of stepButtons) enable(b, on);
      const all = controller?.options()?.modes ?? [];
      if (all !== modes || (list && current && ![...list.options].some((x) => x.value === current))) {
        modes = all;
        rebuild(all, current);
      }
      for (const x of segments) {
        enable(x.b, ok);
        const sel = ok && x.m === current;
        if (sel !== x.on) x.b.setAttribute("aria-pressed", String((x.on = sel)));
      }
      if (list) {
        enable(list, ok);
        if (current !== undefined && list.value !== current) list.value = current;
      }
      if (all.length === 0) {
        const t = ok && current ? modeName(current) : "—";
        const s = seg.firstElementChild!;
        if (s.textContent !== t) s.textContent = t;
      }
    };
  }

  /* what became of the last command */
  const note = el("div", "vp-note");
  note.setAttribute("role", "status");
  const bad = button("vp-bad", "");
  bad.setAttribute("role", "alert");
  bad.title = "Close";
  bad.hidden = true;
  bad.addEventListener("click", () => controller?.clearFeedback());
  root.append(note, bad);
  let fbNow: ApFeedback | null = null;
  let fade: ReturnType<typeof setTimeout> | undefined;
  const paintNote = () => {
    const fb = controller?.feedback() ?? null;
    if (fb === fbNow) return;
    fbNow = fb;
    clearTimeout(fade);
    const v = fb && feedbackText(fb);
    note.textContent = v && !v.bad ? v.text : "";
    show(bad, !!v?.bad);
    bad.firstElementChild!.textContent = v?.bad ? v.text : "";
    if (fb?.kind === "ok") fade = setTimeout(() => (note.textContent = ""), OK_SHOWN_MS);
  };

  return {
    el: root,
    right: right + width + 10,
    update() {
      const m = mode();
      if (m !== "standby") release();
      show(engage, m !== "engaged");
      show(standby, m === "engaged");
      enable(engage, !!controller && m === "standby");
      enable(standby, !!controller);
      paintLarge?.();
      paintNote();
    },
    idle: release,
    dispose() {
      clearTimeout(fade);
      hold.end();
    },
  };
}

export function pilotGraphics(
  signalk: SignalKState,
  controller?: AutopilotController,
): Record<"status" | "control" | "rudder", InstrumentGraphics> {
  const mode = () => apMode(signalk.status(), signalk.autopilot());
  const state = () => {
    const m = mode();
    return m === "unknown" ? null : m === "engaged";
  };
  const pilot: InstrumentGraphics = {
    name: "Pilot",
    usual: "000°",
    read: () => pilotReading(signalk),
    mini: dot({ state }),
    body: (c) => pilotBody(signalk, controller, c),
  };
  const angle = () => (mode() === "unknown" ? undefined : signalk.autopilot()?.rudderAngleDeg);
  const bar = rudder({ deg: angle });
  return {
    status: pilot,
    control: pilot,
    rudder: {
      name: "Rudder",
      usual: "00°",
      read: () => {
        const v = angle();
        if (v === undefined || !Number.isFinite(v)) return null;
        const m = /^(\d+°)([PS]?)$/.exec(rudTxt(v));
        return m ? { value: m[1], unit: m[2] } : null;
      },
      medium: bar,
      large: bar,
      stats: (): Stat[] => {
        const h = selfField(signalk, "headingDeg");
        return h === undefined || mode() === "unknown" ? [] : [{ label: "heading", value: `${padDeg(h)}°` }];
      },
    },
  };
}
