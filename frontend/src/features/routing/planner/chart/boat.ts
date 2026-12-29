// The boat at the moment looked at: it glides along the route to where the
// slider or the mouse is, and turns with the course. Drawn over the map, not in
// it: MapLibre's worker is too slow for something that moves in every frame.

import type { Map as MLMap } from "maplibre-gl";
import { createEffect, onCleanup, untrack, type Accessor } from "solid-js";
import { prefersReducedMotion } from "../../../../core/media";
import { chartCover } from "../../../../core/shell/geometry";
import { BOAT } from "../../../../core/shell/nav/boat";
import type { PlannerCtx } from "../ctx";
import { clock } from "../parts/format";
import { isDark } from "../parts/sun";
import { colorsOf } from "./look";
import { toScreen, toWorld, viewOf } from "./world";

/** About how long the boat takes to catch up, s. */
const CATCH_UP = 0.09;
/** How fast it turns, 1/s. */
const TURN = 11;
/** Standing still this long, the place is named, ms. */
const NAME_AFTER = 160;
/** Room its words need, px. */
const WORDS = 130;

/** One frame of a spring that never overshoots: where it is and how fast. */
export function catchUp(at: number, speed: number, goal: number, dt: number, takes = CATCH_UP): [number, number] {
  const w = 2 / takes;
  const k = Math.exp(-w * dt);
  const off = at - goal;
  const push = (speed + w * off) * dt;
  return [goal + (off + push) * k, (speed - w * push) * k];
}

/** Degrees from `a` to `b`, the short way round. */
export const turnTo = (a: number, b: number): number => ((((b - a) % 360) + 540) % 360) - 180;

/** As large as on the line along the top, times this. */
const SIZE = 1.7;

function make<K extends keyof SVGElementTagNameMap>(tag: K, into: Element, attrs: Record<string, string> = {}): SVGElementTagNameMap[K] {
  const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  into.appendChild(el);
  return el;
}

/** `over`: the moment under the mouse on the line. */
export function attachBoat(map: MLMap, ctx: PlannerCtx, over: Accessor<number | null>): void {
  const { planner, places, ui } = ctx;
  const svg = make("svg", map.getCanvasContainer(), { "aria-hidden": "true", width: "1", height: "1", class: "planner-boat" });
  svg.style.cssText = "position:absolute;left:0;top:0;overflow:visible;pointer-events:none;display:none;will-change:transform";
  const boat = make("g", svg);
  const hull = make("path", boat, { d: BOAT, transform: `scale(${SIZE}) rotate(-90) translate(-9 -6)`, "stroke-width": "2.6", "stroke-linejoin": "round", "paint-order": "stroke" });
  const words = { "paint-order": "stroke", "stroke-width": "3.5", "stroke-linejoin": "round", "font-family": "ui-sans-serif, system-ui, sans-serif", "font-weight": "650" };
  const time = make("text", svg, { ...words, "font-size": "16", y: "5" });
  const place = make("text", svg, { ...words, "font-size": "12.5", y: "21" });

  let frame = 0;
  let last = 0;
  /** null: not on the chart. */
  let now: { ms: number; speed: number; course: number } | null = null;
  let left = false;
  let nameTimer: ReturnType<typeof setTimeout> | undefined;

  /** The moment to be at, or null for no boat. */
  const goal = (): number | null => {
    const t = planner.timeline();
    const ms = ui.at() ?? over();
    if (ms === null || !t || !planner.open() || ui.view() !== "route" || planner.dragging()) return null;
    return Math.max(t.t0, Math.min(t.t1, ms));
  };

  const draw = (dt: number): boolean => {
    const t = planner.timeline();
    const to = goal();
    if (to === null || !t) {
      now = null;
      svg.style.display = "none";
      return false;
    }
    const calm = !now || prefersReducedMotion();
    let { ms, speed, course } = now ?? { ms: to, speed: 0, course: 0 };
    if (calm) [ms, speed] = [to, 0];
    else [ms, speed] = catchUp(ms, speed, to, dt);
    ms = Math.max(t.t0, Math.min(t.t1, ms));
    // Near enough: a thousandth of the trip is a pixel or so on the slider.
    const near = Math.abs(to - ms) < (t.t1 - t.t0) / 50_000;
    if (near) [ms, speed] = [to, 0];

    const p = t.where(ms);
    const turn = turnTo(course, p.courseDeg);
    course += calm ? turn : turn * (1 - Math.exp(-dt * TURN));
    now = { ms, speed, course };

    const c = colorsOf(ctx.palette());
    const color = isDark(ms, p) ? c.amber : c.route;
    const at = toScreen(viewOf(map), toWorld(p));
    const edge = map.getContainer().clientWidth - chartCover().right - WORDS;
    // Changes sides a little late, so it does not flicker at the edge.
    left = at.x > edge + (left ? -24 : 0);
    svg.style.display = "";
    svg.style.transform = `translate(${at.x}px,${at.y}px)`;
    boat.setAttribute("transform", `rotate(${course.toFixed(1)})`);
    hull.setAttribute("fill", c.text);
    hull.setAttribute("stroke", c.halo);
    for (const [el, fill] of [
      [time, color],
      [place, c.text],
    ] as const) {
      el.setAttribute("x", left ? "-26" : "26");
      el.setAttribute("text-anchor", left ? "end" : "start");
      el.setAttribute("fill", fill);
      el.setAttribute("stroke", c.halo);
    }
    time.textContent = clock(ms);
    return !calm && (!near || Math.abs(turn) > 0.5);
  };

  const step = (at: number): void => {
    frame = 0;
    // A tab that slept does not jump.
    const dt = Math.min(0.05, Math.max(0, (at - last) / 1000));
    last = at;
    if (untrack(() => draw(dt))) frame = requestAnimationFrame(step);
  };
  const wake = (): void => {
    if (frame) return;
    last = performance.now();
    frame = requestAnimationFrame(step);
  };
  const onMove = (): void => {
    if (now) untrack(() => draw(0));
  };

  createEffect(() => {
    goal();
    ctx.palette();
    chartCover();
    wake();
  });
  createEffect(() => {
    const at = goal();
    const t = planner.timeline();
    clearTimeout(nameTimer);
    place.textContent = "";
    if (at === null || !t || ui.playing()) return;
    nameTimer = setTimeout(async () => {
      const text = await places.nameAt(t.where(at));
      if (text && untrack(goal) === at) place.textContent = text;
    }, NAME_AFTER);
  });

  map.on("move", onMove);
  map.on("resize", onMove);
  onCleanup(() => {
    cancelAnimationFrame(frame);
    clearTimeout(nameTimer);
    map.off("move", onMove);
    map.off("resize", onMove);
    svg.remove();
  });
}
