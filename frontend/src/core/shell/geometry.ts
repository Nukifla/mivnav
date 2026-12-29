// How much of the chart the shell hides. The chart canvas never resizes for the
// shell: the shell slides over it and says here what it covers at rest, and the
// chart treats the rest as the whole chart (MapView.tsx gives the map this
// cover as camera padding).

import { batch, createSignal, untrack, type Accessor } from "solid-js";
import { prefersReducedMotion } from "../media";
import { motionBusy, whenCalm } from "./motion/busy";
import type { Motion } from "./motion/motion";

/** Px of the chart pane hidden by the shell at rest, per edge. */
export interface Cover {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export interface PaneSize {
  width: number;
  height: number;
}

export const NO_COVER: Cover = Object.freeze({ top: 0, right: 0, bottom: 0, left: 0 });

/** Less chart than this showing (either way) is a sliver, not a chart: the
 * camera keeps the last cover that left more, so opening a full-screen
 * dashboard and closing it again moves nothing. */
export const MIN_VISIBLE_PX = 120;

const EDGES = ["top", "right", "bottom", "left"] as const;

export function sameCover(a: Cover, b: Cover): boolean {
  return EDGES.every((e) => a[e] === b[e]);
}

/** Every part's cover together: the deepest one wins at each edge. */
export function mergeCovers(parts: Iterable<Partial<Cover>>): Cover {
  const out = { ...NO_COVER };
  for (const p of parts) {
    for (const e of EDGES) {
      const v = p[e];
      if (v !== undefined && Number.isFinite(v) && v > out[e]) out[e] = v;
    }
  }
  return out;
}

/** The size of what `c` leaves of the pane, never negative. */
export function visibleSize(pane: PaneSize, c: Cover): PaneSize {
  return {
    width: Math.max(0, pane.width - c.left - c.right),
    height: Math.max(0, pane.height - c.top - c.bottom),
  };
}

/** The middle of what `c` leaves, in pane px. The same point MapLibre calls
 * its centre when `c` is its padding. */
export function visibleMiddle(pane: PaneSize, c: Cover): { x: number; y: number } {
  return { x: (pane.width + c.left - c.right) / 2, y: (pane.height + c.top - c.bottom) / 2 };
}

/** The cover the camera should use: `next`, unless it leaves only a sliver. */
export function usableCover(next: Cover, last: Cover, pane: PaneSize | undefined): Cover {
  if (!pane || pane.width <= 0 || pane.height <= 0) return next;
  const leaves = (c: Cover) => {
    const v = visibleSize(pane, c);
    return v.width >= MIN_VISIBLE_PX && v.height >= MIN_VISIBLE_PX;
  };
  if (sameCover(next, NO_COVER) || leaves(next)) return next;
  return leaves(last) ? last : NO_COVER;
}

// ── State ────────────────────────────────────────────────────────────────────

const parts = new Map<string, Partial<Cover>>();
/** The same as the camera is told, where that differs. */
const cameraParts = new Map<string, Partial<Cover>>();
let pane: PaneSize | undefined;

const [coverNow, setCoverNow] = createSignal<Cover>(NO_COVER, { equals: sameCover });
const [chartCoverNow, setChartCoverNow] = createSignal<Cover>(NO_COVER, { equals: sameCover });

/** What the shell hides at rest, all parts together. */
export const cover: Accessor<Cover> = coverNow;

/** `cover` without one part's own: for a part that is placed by the others. */
export function coverBut(part: string): Cover {
  coverNow();
  return mergeCovers([...parts].filter(([id]) => id !== part).map(([, c]) => c));
}

/** Room the chart's corner buttons (./corner) need, px of the visible chart:
 * a card along the bottom stays `bottom` up or `right` in, a sheet leaves
 * `top` of the pane free. Null in the old dashboard: sheets go over the
 * buttons there instead of pushing them up. */
export const [chartRoom, setChartRoom] = createSignal<{ top: number; bottom: number; right: number } | null>(null, {
  equals: (a, b) => a === b || (!!a && !!b && a.top === b.top && a.bottom === b.bottom && a.right === b.right),
});

/** How far down the alarms' bars hang into the pane, px; 0 without any. What
 * stands along the top edge moves below them. */
export const [alarmsLow, setAlarmsLow] = createSignal(0);

/** `cover` as the camera uses it (`usableCover`). */
export const chartCover: Accessor<Cover> = chartCoverNow;

function refresh(): void {
  const camera = mergeCovers([...parts].map(([id, c]) => cameraParts.get(id) ?? c));
  batch(() => {
    setCoverNow(mergeCovers(parts.values()));
    setChartCoverNow((last) => usableCover(camera, last, pane));
  });
  placeRiders();
}

/** Say what one part of the shell (`"shelf"`, `"board"`…) covers when it is at
 * rest; `null` when it is gone. Call it when a gesture is let go, with where
 * the part will end up: the chart waits for the movement to finish itself.
 * `camera`: what the camera should reckon with instead. A part that keeps it
 * the same never moves the chart. */
export function setCover(part: string, c: Partial<Cover> | null, camera?: Partial<Cover>): void {
  if (c && camera) cameraParts.set(part, { ...camera });
  else cameraParts.delete(part);
  if (c) parts.set(part, { ...c });
  else if (!parts.delete(part)) return;
  refresh();
}

/** The chart pane's size, from MapView at mount and on a real resize. */
export function setPane(size: PaneSize): void {
  if (pane && pane.width === size.width && pane.height === size.height) return;
  pane = { ...size };
  for (const r of riders) measure(r);
  refresh();
}

// ── What rides along: map buttons, zoom control, scale, info card ────────────

export type Corner = "top-left" | "top-right" | "bottom-left" | "bottom-right";

/** Where a rider sits with nothing covered, measured at rest. */
export interface RiderBox {
  /** From its edge of the pane to its far side, px. */
  reach: number;
  /** Space it already keeps from the edges (safe areas): covered px that need
   * no moving. */
  insetX: number;
  insetY: number;
}

/** Over how many px a rider that no longer fits fades out. */
const FADE_PX = 48;
/** A rider taller than this fades by this instead: a long stack may run past
 * the top while the shell is moving, but must not vanish over a small cover. */
const FADE_REACH_PX = 200;

/** Where a rider goes for a cover. Transform and opacity only. */
export function riderStyle(
  corner: Corner,
  box: RiderBox,
  c: Cover,
  paneHeight: number | undefined,
): { transform: string; opacity: number } {
  const [v, h] = corner.split("-") as ["top" | "bottom", "left" | "right"];
  const x = Math.max(0, c[h] - box.insetX) * (h === "left" ? 1 : -1);
  const y = Math.max(0, c[v] - box.insetY) * (v === "top" ? 1 : -1);
  let opacity = 1;
  if (paneHeight !== undefined && box.reach > 0) {
    const free = paneHeight - c.top - c.bottom;
    const need = Math.min(box.reach, FADE_REACH_PX);
    opacity = Math.min(1, Math.max(0, (free - need + FADE_PX) / FADE_PX));
  }
  // `+ 0` turns -0 into 0.
  return { transform: `translate3d(${x + 0}px, ${y + 0}px, 0)`, opacity };
}

interface Rider extends RiderBox {
  el: HTMLElement;
  /** Set by hand instead of measured. */
  fixedReach?: number;
  corner: Corner;
}

interface Run {
  part: string;
  motion: Motion;
  coverAt: (v: number) => Partial<Cover>;
  offs: Map<Rider, () => void>;
}

const riders = new Set<Rider>();
const runs = new Set<Run>();
let placeLater: (() => void) | undefined;

function measure(r: Rider): void {
  const parent = r.el.offsetParent as HTMLElement | null;
  if (!parent) return; // not laid out: keep what we had
  // offset* ignores transforms, so this is the uncovered place.
  r.reach = r.fixedReach ?? (r.corner.startsWith("bottom")
    ? parent.clientHeight - r.el.offsetTop
    : r.el.offsetTop + r.el.offsetHeight);
  const s = getComputedStyle(r.el);
  const [v, h] = r.corner.split("-");
  r.insetY = parseFloat(v === "bottom" ? s.paddingBottom : s.paddingTop) || 0;
  r.insetX = parseFloat(h === "left" ? s.paddingLeft : s.paddingRight) || 0;
}

/** A cover that comes or goes without a motion of its own (a sheet) slides in
 * by CSS; the buttons move with it. After a tracked motion they stand there
 * already. */
function glide(el: HTMLElement, to: string): void {
  if (!untrack(chartRoom) || el.style.transform === to || !el.animate || untrack(prefersReducedMotion)) return;
  const from = getComputedStyle(el).transform;
  el.animate([{ transform: from }, { transform: to || "none" }], { duration: 300, easing: "cubic-bezier(0.32, 0.72, 0, 1)" });
}

function place(r: Rider): void {
  const c = coverNow();
  const s = r.el.style;
  glide(r.el, sameCover(c, NO_COVER) ? "" : riderStyle(r.corner, r, c, pane?.height).transform);
  if (sameCover(c, NO_COVER)) {
    s.transform = "";
    s.opacity = "";
    s.visibility = "";
    return;
  }
  const at = riderStyle(r.corner, r, c, pane?.height);
  s.transform = at.transform;
  s.opacity = String(at.opacity);
  // Faded out means gone: not tappable, not in the tab order.
  s.visibility = at.opacity === 0 ? "hidden" : "";
}

/** Put every rider where `cover` says, unless a movement has hold of them. */
function placeRiders(): void {
  if (riders.size === 0) return;
  if (runs.size > 0 && (motionBusy() || [...runs].some((r) => r.motion.moving()))) {
    if (!placeLater) {
      let ran = false;
      const cancel = whenCalm(() => {
        ran = true;
        placeLater = undefined;
        placeRiders();
      });
      if (!ran) placeLater = cancel;
    }
    return;
  }
  for (const r of riders) place(r);
}

function attach(run: Run, r: Rider): void {
  run.offs.set(
    r,
    run.motion.track(r.el, (v) => {
      const others = [...parts].filter(([id]) => id !== run.part).map(([, c]) => c);
      return riderStyle(r.corner, r, mergeCovers([...others, run.coverAt(v)]), pane?.height);
    }),
  );
}

/** Keep `el` (pinned to `corner` of the chart pane) inside the visible part.
 * `reach`: count only this much of it when the room gets too small. */
export function rideCover(el: HTMLElement, corner: Corner, reach?: number): () => void {
  const r: Rider = { el, corner, fixedReach: reach, reach: reach ?? 0, insetX: 0, insetY: 0 };
  riders.add(r);
  measure(r);
  const ro =
    typeof ResizeObserver === "undefined"
      ? undefined
      : new ResizeObserver(() => {
          measure(r);
          placeRiders();
        });
  ro?.observe(el);
  place(r);
  for (const run of runs) attach(run, r);
  return () => {
    ro?.disconnect();
    for (const run of runs) {
      run.offs.get(r)?.();
      run.offs.delete(r);
    }
    riders.delete(r);
    el.style.transform = "";
    el.style.opacity = "";
    el.style.visibility = "";
  };
}

/**
 * Move the map's buttons in step with a shell movement. `coverAt(v)` is what
 * `part` covers when the motion is at `v`; the other parts count as they rest.
 * Still call `setCover(part, …)` for where it ends. Only one tracked motion
 * may be moving at a time (they write the same elements).
 */
export function trackCover(
  part: string,
  motion: Motion,
  coverAt: (v: number) => Partial<Cover>,
): () => void {
  const run: Run = { part, motion, coverAt, offs: new Map() };
  runs.add(run);
  for (const r of riders) attach(run, r);
  const offRest = motion.onRest(() => placeRiders());
  return () => {
    offRest();
    for (const off of run.offs.values()) off();
    runs.delete(run);
    placeRiders();
  };
}
