// What moves with a finger or the mouse: one 2D canvas exactly over the map's.
// Drawn from the pointer's own position in the same frame, not through
// MapLibre's worker (which is two to four frames late). At rest it is empty and
// takes no memory; ./overlay.ts draws the plan then.

import type { Map as MLMap } from "maplibre-gl";
import type { GeoPoint } from "../../../../../frontend/src/core/chrome/geo";
import { beginMotion } from "../../../../../frontend/src/core/shell/motion";
import type { PlannerCtx } from "../ctx";
import type { LiveFrame, LiveLeg, PlanLeg, PlanStop, Preview } from "../types";
import { legKey, shapeOf, stopKey, wayKey, type StopShape } from "./features";
import { createGlider, N, runsOf, type Glider } from "./glide";
import { colorsOf, isAmber, isPale, isSolid, LOOK, strokeOf, type Colors, type Stroke } from "./look";
import type { PlanOverlay } from "./overlay";
import { copyOf, pathOf, sameView, splitAt, toScreen, toWorld, viewOf, type Path, type View, type XY } from "./world";

/** After letting go: how long the line may take to settle before the map's own
 * takes over, ms. */
const SETTLE_MAX = 900;
/** Close enough to the final line that the change can not be seen, px. */
const SETTLED = 0.35;
/** A rough line is only shown paler when no checked one comes, s. */
const PALE_AFTER = 0.3;
const RUN_ORDER: readonly Stroke[] = ["line", "dash", "check", "guess", "none"];

/** One leg of the drag. */
interface Leg {
  glide: Glider;
  stroke: Stroke;
  /** Pieces drawn otherwise, in order along the line. */
  runs: Run[];
  /** Drawn from the far stop to the finger, whatever the answers say. */
  straight: boolean;
  /** The stop at the other end. */
  far: XY;
  /** The newest answer is a rough one; for how long none was checked, s. */
  rough: boolean;
  unchecked: number;
  alpha: number;
}

type Run = readonly [from: number, to: number, stroke: Stroke];
type Marks = Pick<LiveLeg, "approximate" | "checkManually">;

function marksOf(path: Path, { approximate = [], checkManually = [] }: Marks, guess: Stroke, check: Stroke): Run[] {
  const only = checkManually.map((c, i) => c && !approximate[i]);
  return [
    ...runsOf(path, approximate).map(([a, b]): Run => [a, b, guess]),
    ...runsOf(path, only).map(([a, b]): Run => [a, b, check]),
  ].sort((x, y) => x[0] - y[0]);
}
const legMarks = (path: Path, leg: PlanLeg, marks: Marks = leg): Run[] =>
  marksOf(path, marks, strokeOf(leg, true), strokeOf(leg, false, true));

interface Drag {
  kind: "drag";
  id: string;
  shape: StopShape;
  q: XY;
  into: Leg | null;
  out: Leg | null;
  /** Let go at this time (ms); the lines settle and the map takes over. */
  over: number | null;
}
/** The one place pointed at: the route to it, before anything is planned. */
interface Aim {
  kind: "aim";
  q: XY;
  lines: { glide: Glider }[];
  text: string;
  bad: boolean;
  touch: boolean;
  /** Picked: it stays until the map shows the plan. */
  over: number | null;
}
/** By hand with a mouse: the leg a click would make. */
interface Band {
  kind: "band";
  from: XY;
  q: XY;
  text: string;
}
type Scene = Drag | Aim | Band;

export interface Live {
  /** A stop is taken: `legs`/`stops` as they are before the drag. */
  grab(o: { id: string; index: number; at: GeoPoint; pulled: number | null }): void;
  move(at: GeoPoint): void;
  drop(at: GeoPoint): void;
  cancel(): void;
  aim(at: GeoPoint, touch: boolean): void;
  aimed(p: Preview | null, to: GeoPoint, text: string): void;
  band(from: GeoPoint, at: GeoPoint, text: string): void;
  /** The aim or the band is gone. `picked`: the plan takes the aim's place. */
  clear(picked?: boolean): void;
  dispose(): void;
}

export function createLive(map: MLMap, ctx: PlannerCtx, plan: PlanOverlay): Live {
  const { planner } = ctx;
  const el = document.createElement("canvas");
  el.style.cssText = "position:absolute;left:0;top:0;pointer-events:none;display:none";
  el.dataset.plannerLive = "";
  const base = map.getCanvas();
  base.insertAdjacentElement("afterend", el);
  const g = el.getContext("2d")!;

  let scene: Scene | null = null;
  let frame = 0;
  let last = 0;
  let drawn: View | null = null;
  let ratio = 1;
  let colors: Colors = colorsOf(ctx.palette());

  // While something is held the chart below draws at most twice a second: a
  // redraw costs more than all of this together.
  let quiet: (() => void) | null = null;
  const loud = () => {
    map.off("render", hush);
    quiet?.();
    quiet = null;
  };
  const hush = () => {
    quiet ??= beginMotion();
  };

  const show = (s: Scene) => {
    if (el.style.display === "none") {
      const w = base.clientWidth;
      const h = base.clientHeight;
      ratio = map.getPixelRatio();
      el.width = Math.round(w * ratio);
      el.height = Math.round(h * ratio);
      el.style.width = `${w}px`;
      el.style.height = `${h}px`;
      el.style.display = "";
      colors = colorsOf(ctx.palette());
    }
    scene = s;
    drawn = null;
    run();
  };
  const hide = () => {
    loud();
    scene = null;
    cancelAnimationFrame(frame);
    frame = 0;
    el.style.display = "none";
    el.width = el.height = 0;
  };
  const run = () => {
    if (frame) return;
    last = 0;
    frame = requestAnimationFrame(tick);
  };

  function tick(now: number): void {
    frame = 0;
    if (!scene) return;
    const dt = last ? Math.min(0.1, (now - last) / 1000) : 1 / 60;
    last = now;
    const v = viewOf(map);
    const more = step(scene, dt, v);
    draw(v);
    // Still going, or a finger holds it: the next answer may come any time.
    if (more) frame = requestAnimationFrame(tick);
    if (scene.kind === "drag" && scene.over !== null) settle(scene, now, v);
    if (scene?.kind === "aim" && scene.over !== null && (plan.ready() || now - scene.over > SETTLE_MAX)) handOver();
  }

  /** The camera moves under a drag (a pinch that ended it, a resize). */
  const onRender = () => {
    if (!scene) return;
    const v = viewOf(map);
    if (!sameView(drawn, v)) draw(v);
  };
  map.on("render", onRender);

  function step(s: Scene, dt: number, v: View): boolean {
    if (s.kind === "band") return false;
    if (s.kind === "aim") {
      let far = 0;
      for (const l of s.lines) {
        l.glide.step(beside(s.q, l.glide.pts[0]!), dt);
        far = Math.max(far, l.glide.left());
      }
      return s.over !== null || far * v.k > SETTLED;
    }
    if (s.over !== null) follow(s);
    let far = 0;
    for (const l of [s.into, s.out]) {
      if (!l) continue;
      l.glide.step(beside(s.q, l.far.x), dt);
      far = Math.max(far, toGo(l));
      l.unchecked = l.rough ? l.unchecked + dt : 0;
      const goal = l.unchecked > PALE_AFTER ? LOOK.pale : 1;
      l.alpha += (goal - l.alpha) * (1 - Math.exp(-dt * 6));
    }
    return s.over !== null || far * v.k > SETTLED || !!(s.into && s.into.alpha < 0.99) || !!(s.out && s.out.alpha < 0.99) || held(s);
  }
  const toGo = (l: Leg | null): number => (l && !l.straight ? l.glide.left() : 0);
  // Rough answers turn pale by time alone.
  const held = (s: Drag): boolean => [s.into, s.out].some((l) => l && l.rough && l.unchecked < PALE_AFTER + 0.1);

  /** After letting go: head for the plan as it now is. */
  function follow(s: Drag): void {
    const stops = planner.stops();
    const i = stops.findIndex((p) => p.id === s.id);
    if (i < 0) return;
    const legs = planner.legs();
    const to = (l: Leg | null, leg: PlanLeg | undefined) => {
      if (!l || !leg || leg.points.length < 2) return;
      const path = pathOf(leg.points);
      l.glide.aim(path);
      l.runs = legMarks(path, leg);
      l.straight = leg.mode === "straight";
      l.stroke = strokeOf(leg, false);
      l.rough = isPale(leg);
      if (l.rough) l.unchecked = PALE_AFTER + 1;
    };
    to(s.into, legs[i - 1]);
    to(s.out, legs[i]);
    s.shape = shapeOf(stops, i);
    s.q = toWorld(stops[i]!);
  }

  function settle(s: Drag, now: number, v: View): void {
    const far = Math.max(toGo(s.into), toGo(s.out)) * v.k;
    const late = now - s.over! > SETTLE_MAX;
    if ((far > SETTLED && !late) || (!plan.ready() && now - s.over! < 3 * SETTLE_MAX)) return;
    handOver();
  }

  /** The map shows its own again; the canvas goes in the very frame it does. */
  function handOver(): void {
    loud();
    cancelAnimationFrame(frame);
    frame = 0;
    const s = scene;
    plan.release();
    map.once("render", () => {
      if (scene === s) hide();
    });
    map.triggerRepaint();
  }

  // ── Drawing ────────────────────────────────────────────────────────────────

  function trace(p: Path, v: View, from = 0, to = p.length / 2 - 1): void {
    const ox = copyOf(v, p[0]!) * v.k + v.ox;
    g.beginPath();
    g.moveTo(p[from * 2]! * v.k + ox, p[from * 2 + 1]! * v.k + v.oy);
    for (let i = from * 2 + 2; i <= to * 2; i += 2) g.lineTo(p[i]! * v.k + ox, p[i + 1]! * v.k + v.oy);
  }
  const dashes = (d: readonly number[], w: number) => g.setLineDash(d.map((n) => n * w));

  function ring(at: XY, r: number, fill: string, width: number, edge: string): void {
    g.beginPath();
    g.arc(at.x, at.y, r, 0, 7);
    g.fillStyle = fill;
    g.fill();
    if (!width) return;
    g.lineWidth = width;
    g.strokeStyle = edge;
    g.stroke();
  }

  function words(text: string, x: number, y: number, align: CanvasTextAlign, color: string): void {
    if (!text) return;
    g.font = `600 13px ${getFont()}`;
    g.textAlign = align;
    g.lineWidth = 3.5;
    g.strokeStyle = colors.halo;
    g.strokeText(text, x, y);
    g.fillStyle = color;
    g.fillText(text, x, y);
  }
  let font = "";
  const getFont = (): string => (font ||= getComputedStyle(document.body).fontFamily);

  function draw(v: View): void {
    drawn = v;
    g.setTransform(ratio, 0, 0, ratio, 0, 0);
    g.clearRect(0, 0, el.width, el.height);
    const s = scene;
    if (!s) return;
    g.lineCap = g.lineJoin = "round";
    const q = toScreen(v, s.q);
    if (s.kind === "drag") drawDrag(s, q, v);
    else if (s.kind === "aim") {
      for (const [color, width, alpha] of [
        [colors.halo, LOOK.preview.halo, 1],
        [colors.route, LOOK.preview.line, LOOK.preview.opacity],
      ] as const) {
        g.strokeStyle = color;
        g.lineWidth = width;
        g.globalAlpha = alpha;
        for (const l of s.lines) {
          trace(l.glide.pts, v);
          g.stroke();
        }
      }
      g.globalAlpha = 1;
      ring(q, LOOK.preview.dot, colors.route, 2, colors.halo);
      // A finger covers what is beside it.
      if (s.touch) words(s.text, q.x, q.y - 48, "center", s.bad ? colors.amber : colors.route);
      else {
        const left = q.x > el.width / ratio - 170;
        words(s.text, q.x + (left ? -14 : 14), q.y - 10, left ? "right" : "left", s.bad ? colors.amber : colors.route);
      }
    } else {
      const a = toScreen(v, s.from);
      g.beginPath();
      g.moveTo(a.x, a.y);
      g.lineTo(q.x, q.y);
      g.lineWidth = LOOK.band.line;
      g.strokeStyle = colors.route;
      dashes(LOOK.band.dash, LOOK.band.line);
      g.stroke();
      g.setLineDash([]);
      words(s.text, q.x + 14, q.y - 10, "left", colors.route);
    }
  }

  function whole(l: Leg, q: XY, v: View): void {
    if (!l.straight) return trace(l.glide.pts, v);
    // Dashes start at the stop that stays, so they do not run.
    const a = toScreen(v, l.far);
    g.beginPath();
    g.moveTo(a.x, a.y);
    g.lineTo(q.x, q.y);
  }
  function inked(s: Stroke): void {
    g.lineWidth = LOOK.line;
    g.strokeStyle = isAmber(s) ? colors.amber : colors.route;
    if (!isSolid(s)) dashes(s === "none" ? LOOK.dots : LOOK.dash, LOOK.line);
    g.stroke();
    g.setLineDash([]);
  }

  function drawDrag(s: Drag, q: XY, v: View): void {
    const legs = [s.into, s.out].filter((l): l is Leg => !!l);
    for (const l of legs) {
      whole(l, q, v);
      g.lineWidth = LOOK.halo;
      g.strokeStyle = colors.halo;
      g.stroke();
    }
    for (const l of legs) {
      g.globalAlpha = l.alpha;
      if (l.straight || l.stroke !== "line" || !l.runs.length) {
        whole(l, q, v);
        inked(l.stroke);
      } else {
        let from = 0;
        for (const a of [...l.runs.map((r) => r[0]), N - 1]) {
          if (a > from) {
            trace(l.glide.pts, v, from, a);
            inked(l.stroke);
          }
          from = Math.max(from, l.runs.find((r) => r[0] === a)?.[1] ?? a);
        }
        // Over the rest, in the order of the map's layers: the round ends show.
        for (const kind of RUN_ORDER)
          for (const [a, b, stroke] of l.runs) {
            if (stroke !== kind) continue;
            trace(l.glide.pts, v, a, b);
            inked(stroke);
          }
      }
      g.globalAlpha = 1;
    }
    // The boat lies on the map below: do not paint over it.
    const boat = planner.boatAt();
    if (boat) {
      const b = toScreen(v, toWorld(boat));
      if (Math.hypot(b.x - q.x, b.y - q.y) > 24) {
        g.globalCompositeOperation = "destination-out";
        ring(b, 8, "black", 0, "");
        g.globalCompositeOperation = "source-over";
      }
    }
    // The stops at the far ends are on the map too: the line ends under them.
    for (const l of legs) {
      const far = farStop(s, l === s.into ? -1 : 1);
      if (far) stopMark(toScreen(v, toWorld(far.at)), far.shape);
    }
    stopMark(q, s.shape);
  }

  function farStop(s: Drag, by: -1 | 1): { at: PlanStop; shape: StopShape } | null {
    const stops = planner.stops();
    let i = stops.findIndex((p) => p.id === s.id);
    // Pulled out of a leg: not among the stops before it is let go.
    if (i < 0) i = pulledFrom + (by < 0 ? 1 : 0);
    const p = stops[i + by];
    return !p || p.boat ? null : { at: p, shape: shapeOf(stops, i + by) };
  }
  let pulledFrom = 0;

  function stopMark(at: XY, shape: StopShape): void {
    const r = shape === "last" ? LOOK.last : shape === "quiet" ? LOOK.quiet : LOOK.stop;
    const w = shape === "quiet" ? LOOK.quietStroke : LOOK.stopStroke;
    ring(at, r + LOOK.stopHalo - (shape === "quiet" ? 1 : 0), colors.halo, 0, "");
    ring(at, r, shape === "last" ? colors.route : colors.halo, w, colors.route);
    if (shape === "last") ring(at, LOOK.lastDot, colors.halo, 0, "");
  }

  // ── The drag ───────────────────────────────────────────────────────────────

  const legOf = (path: Path, end: "first" | "last", leg: PlanLeg, marks?: Marks): Leg => {
    const f = end === "last" ? 0 : path.length - 2;
    return {
      glide: createGlider(path, end),
      stroke: strokeOf(leg, false),
      runs: legMarks(path, leg, marks),
      straight: leg.mode === "straight",
      far: { x: path[f]!, y: path[f + 1]! },
      rough: false,
      unchecked: 0,
      alpha: isPale(leg) ? LOOK.pale : 1,
    };
  };

  const answer = (l: Leg | null, a: LiveLeg | null) => {
    if (!l || !a) return;
    l.straight = a.mode === "straight";
    l.rough = !a.checked && !a.none && !l.straight;
    // Rough lines come between two "no way": they do not say there is one.
    if (!l.rough || l.stroke !== "none") l.stroke = a.none ? "none" : l.straight ? "dash" : "line";
    // No way: the last good line stays and only changes its look.
    if (!l.straight && a.points.length > 1 && !a.none) {
      const path = pathOf(a.points);
      if (l.glide.aim(path, a.checked)) {
        l.runs = marksOf(path, a, "guess", "check");
      }
    }
    if (!frame) run();
  };
  const offLive = planner.onLive((f: LiveFrame | null) => {
    if (!f || scene?.kind !== "drag" || scene.over !== null || f.stopId !== scene.id) return;
    answer(scene.into, f.into);
    answer(scene.out, f.out);
  });

  const keysFor = (id: string, next: PlanStop | undefined): string[] => [
    stopKey(id),
    legKey(id),
    wayKey(id),
    ...(next ? [legKey(next.id), wayKey(next.id)] : []),
  ];

  return {
    grab({ id, index, at, pulled }) {
      const stops = planner.stops();
      const legs = planner.legs();
      const q = toWorld(at);
      let into: Leg | null = null;
      let out: Leg | null = null;
      if (pulled !== null) {
        const leg = legs[pulled];
        pulledFrom = pulled;
        if (leg) {
          const [a, b] = splitAt(pathOf(leg.points), q);
          const cut = a.length / 2 - 1;
          into = legOf(a, "last", leg, {
            approximate: leg.approximate.slice(0, cut),
            checkManually: leg.checkManually.slice(0, cut),
          });
          out = legOf(b, "first", leg, {
            approximate: leg.approximate.slice(cut - 1),
            checkManually: leg.checkManually.slice(cut - 1),
          });
        }
      } else {
        const a = legs[index - 1];
        const b = legs[index];
        if (a && a.points.length > 1) into = legOf(pathOf(a.points), "last", a);
        if (b && b.points.length > 1) out = legOf(pathOf(b.points), "first", b);
      }
      plan.hold(keysFor(id, stops[pulled === null ? index + 1 : pulled + 1]));
      const shape = pulled !== null ? "quiet" : shapeOf(stops, index);
      show({ kind: "drag", id, shape, q, into, out, over: null });
      // Not before the map has drawn itself without them.
      map.once("render", hush);
    },
    move(at) {
      if (scene?.kind !== "drag") return;
      scene.q = toWorld(at);
      run();
    },
    drop(at) {
      if (scene?.kind !== "drag") return;
      loud();
      scene.q = toWorld(at);
      scene.over = performance.now();
      run();
    },
    cancel() {
      if (scene?.kind === "drag") handOver();
    },
    aim(at, touch) {
      const q = toWorld(at);
      if (scene?.kind === "aim" && scene.over === null) {
        scene.q = q;
        run();
      } else if (scene?.kind !== "drag") {
        show({ kind: "aim", q, lines: [], text: "", bad: false, touch, over: null });
        if (touch) hush();
      }
    },
    aimed(p, to, text) {
      if (scene?.kind !== "aim" || scene.over !== null) return;
      const s = scene;
      s.text = text;
      s.bad = !p || p.none;
      if (s.bad || p!.points.length < 2) s.lines = [];
      else {
        const [a, b] = splitAt(pathOf(p!.points), toWorld(to));
        const parts = (
          [
            [a, "last"],
            [b, "first"],
          ] as const
        ).filter(([path]) => spread(path) > 1e-9);
        if (parts.length === s.lines.length) parts.forEach(([path], i) => s.lines[i]!.glide.aim(path));
        else s.lines = parts.map(([path, end]) => ({ glide: createGlider(path, end) }));
      }
      run();
    },
    band(from, at, text) {
      if (scene?.kind === "drag" || (scene?.kind === "aim" && scene.over !== null)) return;
      const s: Band = { kind: "band", from: toWorld(from), q: toWorld(at), text };
      show(s);
    },
    clear(picked) {
      if (!scene || scene.kind === "drag") return;
      if (scene.kind !== "aim" || !picked) {
        // Already on its way out: let it go in its own frame.
        if (scene.kind === "aim" && scene.over !== null) return;
        return hide();
      }
      if (scene.over !== null) return;
      loud();
      scene.over = performance.now();
      scene.text = "";
      run();
    },
    dispose() {
      offLive();
      loud();
      map.off("render", onRender);
      cancelAnimationFrame(frame);
      el.remove();
    },
  };
}

/** A line over the date line runs on: the point in the same copy of the world. */
const beside = (p: XY, x: number): XY => ({ x: p.x + Math.round(x - p.x), y: p.y });

function spread(p: Path): number {
  let s = 0;
  for (let i = 2; i < p.length; i += 2) s += Math.abs(p[i]! - p[i - 2]!) + Math.abs(p[i + 1]! - p[i - 1]!);
  return s;
}
