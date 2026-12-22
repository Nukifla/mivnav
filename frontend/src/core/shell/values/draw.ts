// The drawings: built once as SVG, then only attributes change. They know
// nothing of boats: a feature hands them the numbers to read. Colours are the
// `--v-*` tokens of values.css, so urgency and palette recolour them for free.

import type { Draw, DrawCtx, Drawing } from "./types";

const NS = "http://www.w3.org/2000/svg";
type Attrs = Record<string, string | number>;
type Num = () => number | null | undefined;

function s<K extends keyof SVGElementTagNameMap>(tag: K, a: Attrs = {}, ...kids: SVGElement[]): SVGElementTagNameMap[K] {
  const el = document.createElementNS(NS, tag);
  for (const k in a) el.setAttribute(k, String(a[k]));
  el.append(...kids);
  return el;
}
const box = (w: number, h: number, ...kids: SVGElement[]) =>
  s("svg", { width: w, height: h, viewBox: `0 0 ${w} ${h}`, "aria-hidden": "true" }, ...kids);

/** Write an attribute only when it changed. */
function writer(el: Element, name: string): (v: string) => void {
  let last: string | undefined;
  return (v) => {
    if (v === last) return;
    last = v;
    el.setAttribute(name, v);
  };
}
/** Show or hide without touching layout. */
function shower(el: Element): (on: boolean) => void {
  const w = writer(el, "visibility");
  // Not "visible": that would show through a hidden page.
  return (on) => w(on ? "inherit" : "hidden");
}
const ok = (v: number | null | undefined): v is number => v !== null && v !== undefined && Number.isFinite(v);
const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v));
const RAD = Math.PI / 180;

/* ---------------- lines over time ---------------- */

/** History plus the live value at its end. Angles are unwrapped, so a course
 * that passes north does not jump across the card. */
export function samples(a: ArrayLike<number | null>, now: number | null | undefined, wrap: boolean): (number | null)[] {
  const out: (number | null)[] = [];
  let prev: number | null = null;
  const push = (v: number | null | undefined) => {
    if (!ok(v)) return void out.push(null);
    const x: number = wrap && prev !== null ? prev + ((((v - prev) % 360) + 540) % 360) - 180 : v;
    prev = x;
    out.push(x);
  };
  for (let i = 0; i < a.length; i++) push(a[i]);
  if (ok(now)) push(now);
  // Leading gaps are only "not known yet": start where the data does.
  let i = 0;
  while (i < out.length && out[i] === null) i++;
  return i ? out.slice(i) : out;
}

/** An SVG path through the points, broken at gaps. */
export function linePath(v: readonly (number | null)[], x: (i: number) => number, y: (v: number) => number): string {
  let d = "";
  let pen = false;
  for (let i = 0; i < v.length; i++) {
    const p = v[i];
    if (p === null) {
      pen = false;
      continue;
    }
    d += `${pen ? "L" : "M"}${x(i).toFixed(1)} ${y(p).toFixed(1)}`;
    pen = true;
  }
  return d;
}

/** The same points as closed areas down to `h`, one per unbroken run. */
export function areaPath(
  v: readonly (number | null)[],
  x: (i: number) => number,
  y: (v: number) => number,
  h: number,
): string {
  let d = "";
  let from = -1;
  for (let i = 0; i <= v.length; i++) {
    const p = i < v.length ? v[i] : null;
    if (p !== null) {
      if (from < 0) {
        from = i;
        d += `M${x(i).toFixed(1)} ${h}`;
      }
      d += `L${x(i).toFixed(1)} ${y(p).toFixed(1)}`;
    } else if (from >= 0) {
      d += `L${x(i - 1).toFixed(1)} ${h}z`;
      from = -1;
    }
  }
  return d;
}

const MIN_POINTS = 4;

/** A trend line. `span` is the smallest range it is ever stretched over, so
 * noise on a steady value stays flat. */
export function trace(o: { series: string; now: Num; span: number; wrap?: boolean }): Draw {
  return (c) => {
    const big = c.detail > 1;
    const area = s("path", { fill: "var(--v-soft)" });
    const line = s("path", {
      fill: "none",
      stroke: "var(--v-ink)",
      "stroke-width": 2.2,
      "stroke-linejoin": "round",
      "stroke-linecap": "round",
    });
    const base = s("path", { d: `M0 ${c.h - 1}H${c.w}`, stroke: "var(--v-bed)", "stroke-width": 2 });
    const el = box(c.w, c.h, ...(big ? [base, area, line] : [line]));
    const setLine = writer(line, "d");
    const setArea = writer(area, "d");
    const showBase = shower(base);
    const n = big ? 180 : 60;
    let blank = true;
    const draw = () => {
      const v = samples(c.env.history.read(o.series, n), o.now(), !!o.wrap);
      blank = v.length < MIN_POINTS;
      showBase(blank);
      if (blank) {
        setLine("");
        if (big) setArea("");
        return;
      }
      let lo = Infinity;
      let hi = -Infinity;
      for (const p of v) if (p !== null) (lo = Math.min(lo, p)), (hi = Math.max(hi, p));
      const mid = (lo + hi) / 2;
      if (hi - lo < o.span) (lo = mid - o.span / 2), (hi = mid + o.span / 2);
      const x = (i: number) => 1 + (i / (v.length - 1)) * (c.w - 2);
      const y = (p: number) => c.h - 4 - ((p - lo) / (hi - lo)) * (c.h - 8);
      setLine(linePath(v, x, y));
      if (big) setArea(areaPath(v, x, y, c.h));
    };
    return slowDrawing(c, el, o.series, o.now, draw, () => blank);
  };
}

/** The bottom under the boat, with the alarm depth as a dashed line. */
export function seabed(o: { series: string; now: Num; alarm?: Num }): Draw {
  return (c) => {
    const big = c.detail > 1;
    const bed = s("path", { fill: "var(--v-bed)" });
    const base = s("path", { d: `M0 ${c.h - 1}H${c.w}`, stroke: "var(--v-bed)", "stroke-width": 2 });
    const limit = s("path", {
      fill: "none",
      stroke: "var(--v-ntl)",
      "stroke-width": 1.8,
      "stroke-dasharray": "4 5",
    });
    const el = box(c.w, c.h, ...(big ? [base, bed, limit] : [bed]));
    const setBed = writer(bed, "d");
    const setLimit = writer(limit, "d");
    const showBase = shower(base);
    const showLimit = shower(limit);
    const n = big ? 120 : 50;
    let blank = true;
    const draw = () => {
      const now = o.now();
      const v = samples(c.env.history.read(o.series, n), now, false);
      blank = v.length < MIN_POINTS;
      showBase(blank);
      let deepest = 0;
      for (const p of v) if (p !== null && p > deepest) deepest = p;
      const hi = ok(now) && now < 6 ? 14 : Math.max(20, deepest) * 1.12;
      const y = (p: number) => (clamp(p, 0, hi) / hi) * c.h;
      setBed(blank ? "" : areaPath(v, (i) => (i / (v.length - 1)) * c.w, y, c.h));
      const a = o.alarm?.();
      showLimit(ok(a) && !blank);
      if (ok(a)) setLimit(`M0 ${y(a).toFixed(1)}H${c.w}`);
    };
    return slowDrawing(c, el, o.series, o.now, draw, () => blank, o.alarm);
  };
}

function slowDrawing(
  c: DrawCtx,
  el: SVGElement,
  series: string,
  now: Num,
  draw: () => void,
  empty: () => boolean,
  more?: Num,
): Drawing {
  const kick = c.slow(draw);
  let key = "";
  return {
    el,
    empty,
    update() {
      const v = `${c.env.history.version(series)}|${now()}|${more?.()}`;
      if (v === key) return;
      key = v;
      kick();
    },
  };
}

/** A small arrow, only when three minutes have really moved the number. */
export function trend(o: { series: string; now: Num; least: (now: number) => number }): Draw {
  return (c) => {
    const p = s("path", { d: "M1 7l4-6 4 6z", fill: "var(--v-in2)" });
    const el = box(10, 8, p);
    const show = shower(p);
    const turn = writer(p, "transform");
    show(false);
    let then: number | null = null;
    let seen = -1;
    return {
      el,
      update() {
        const v = c.env.history.version(o.series);
        if (v !== seen) {
          seen = v;
          const n = Math.max(1, Math.round(180 / c.env.history.stepS));
          const a = c.env.history.read(o.series, n);
          const first = a.length >= n ? a[0] : null;
          then = ok(first) ? first : null;
        }
        const now = o.now();
        const d = ok(now) && then !== null ? now - then : 0;
        const on = ok(now) && Math.abs(d) > o.least(now);
        show(on);
        if (on) turn(d > 0 ? "rotate(0)" : "rotate(180 5 4)");
      },
    };
  };
}

/* ---------------- circles ---------------- */

const hull = (c: number, k: number) =>
  s("path", {
    transform: `translate(${c} ${c}) scale(${k})`,
    d: "M0-15C7-7 7 3 5 13H-5C-7 3-7-7 0-15z",
    fill: "none",
    stroke: "var(--v-ink)",
    "stroke-width": 2 / k,
    "stroke-linejoin": "round",
  });

/** A small ring with the wind arrow on its rim. */
export function ring(o: { awa: Num }): Draw {
  return (c) => {
    const D = Math.min(c.w, c.h);
    const m = D / 2;
    const arrow = s("path", {
      d: `M${m} ${D * 0.56}L${m - D * 0.23} ${-D * 0.06}q${D * 0.23} ${D * 0.12} ${D * 0.46} 0z`,
      fill: "var(--v-ink)",
    });
    const el = box(D, D, s("circle", { cx: m, cy: m, r: m - 1.5, fill: "none", stroke: "var(--v-in3)", "stroke-width": 2 }), arrow);
    return { el, update: pointer(arrow, m, o.awa) };
  };
}

function pointer(el: SVGElement, c: number, deg: Num): () => void {
  const turn = writer(el, "transform");
  const show = shower(el);
  return () => {
    const a = deg();
    show(ok(a));
    if (ok(a)) turn(`rotate(${a.toFixed(1)} ${c} ${c})`);
  };
}

/** The boat bow up, the apparent wind solid and the true wind hollow. Large
 * adds the compass around it. */
export function rose(o: { awa: Num; twa: Num; hdg: Num }): Draw {
  return (c) => {
    const big = c.detail > 1;
    const D = Math.min(c.w, c.h);
    const m = D / 2;
    const r = m - (big ? 17 : 4);
    const half = big ? 10 : 8;
    const tip = m - r + (big ? 30 : 21);
    const ringEl = s("circle", { cx: m, cy: m, r, fill: "none", stroke: "var(--v-in3)", "stroke-width": 2 });
    const card = s("g");
    if (big)
      for (const [deg, t] of [[0, "N"], [90, "E"], [180, "S"], [270, "W"]] as const) {
        const x = s("text", {
          x: m,
          y: m - r - 5,
          "text-anchor": "middle",
          "font-size": 13,
          fill: "var(--v-in2)",
          transform: `rotate(${deg} ${m} ${m})`,
        });
        x.textContent = t;
        card.append(x);
      }
    const tw = s("path", {
      d: `M${m} ${tip - 5}l-7-17h14z`,
      fill: "var(--v-bg)",
      stroke: "var(--v-ink)",
      "stroke-width": 1.8,
      "stroke-linejoin": "round",
    });
    const aw = s("path", { d: `M${m} ${tip}L${m - half} ${m - r - 2}q${half} 4 ${half * 2} 0z`, fill: "var(--v-ink)" });
    const el = box(D, D, ringEl, card, hull(m, D / (big ? 78 : 74)), ...(big ? [tw] : []), aw);
    const turnCard = pointer(card, m, () => {
      const h = o.hdg();
      return ok(h) ? -h : null;
    });
    const turnTrue = pointer(tw, m, o.twa);
    const turnApp = pointer(aw, m, o.awa);
    return {
      el,
      update() {
        if (big) {
          turnCard();
          turnTrue();
        }
        turnApp();
      },
    };
  };
}

export interface Blip {
  /** Bearing from the bow, degrees, and range in nm. */
  brg: number;
  nm: number;
  /** Its course from our bow, degrees, and speed in knots, when known. */
  cog?: number;
  kn?: number;
  /** The one the number is about. */
  hot: boolean;
}

/** The boats around us, bow up. Medium shows only the nearest one. */
export function radar(o: {
  /** Read whatever signals the picture depends on; called on every tick. */
  track: () => void;
  /** Work out the picture; called only when it is drawn. Nearest first. */
  blips: (rangeNm: number, max: number, hotOnly: boolean) => readonly Blip[];
}): Draw {
  return (c) => {
    const big = c.detail > 1;
    const D = Math.min(c.w, c.h);
    const m = D / 2;
    const r = m - 2;
    const range = big ? 3 : 2.5;
    const max = big ? 24 : 1;
    const g = s("g");
    // A fixed set of marks, moved and shown as needed.
    const marks = Array.from({ length: max }, () => {
      const l = s("path", { stroke: "var(--v-ink)", "stroke-width": 1.6 });
      const d = s("circle", { fill: "var(--v-ink)", r: 3.5 });
      const e = s("g", { visibility: "hidden" }, l, d);
      g.append(e);
      return {
        show: shower(e),
        line: writer(l, "d"),
        cx: writer(d, "cx"),
        cy: writer(d, "cy"),
        r: writer(d, "r"),
        o: writer(e, "opacity"),
      };
    });
    const el = box(
      D,
      D,
      s("circle", { cx: m, cy: m, r, fill: "var(--v-soft)" }),
      ...(big ? [s("circle", { cx: m, cy: m, r: r / 2, fill: "none", stroke: "var(--v-in3)" })] : []),
      hull(m, D / 200),
      g,
    );
    const draw = () => {
      const list = o.blips(range, max, !big);
      marks.forEach((k, i) => {
        const b = list[i];
        k.show(!!b);
        if (!b) return;
        const far = Math.min(1, b.nm / range) * (r - 5);
        const x = m + Math.sin(b.brg * RAD) * far;
        const y = m - Math.cos(b.brg * RAD) * far;
        const len = ok(b.kn) ? (b.kn / 12) * (r / range) * 0.9 : 0;
        const a = (b.cog ?? 0) * RAD;
        k.line(ok(b.cog) && len > 1 ? `M${x.toFixed(1)} ${y.toFixed(1)}l${(Math.sin(a) * len).toFixed(1)} ${(-Math.cos(a) * len).toFixed(1)}` : "");
        k.cx(x.toFixed(1));
        k.cy(y.toFixed(1));
        k.r(String(b.hot ? (big ? 7 : 5) : 3.5));
        k.o(b.hot ? "1" : "0.4");
      });
    };
    const kick = c.slow(draw);
    return {
      el,
      update() {
        o.track();
        kick();
      },
    };
  };
}

/* ---------------- bars ---------------- */

/** The rudder: a bar growing from the middle to the side it is turned. With
 * no angle there is no mark at all, never a centred one. */
export function rudder(o: { deg: Num; max?: number }): Draw {
  return (c) => {
    const max = o.max ?? 35;
    const m = c.w / 2;
    const y = Math.round(c.h / 2) - 4;
    const half = m - 8;
    const bar = s("path", { stroke: "var(--v-ink)", "stroke-width": 6, "stroke-linecap": "round" });
    const knob = s("g", {}, s("circle", { cx: m, cy: y, r: 8, fill: "var(--v-ink)" }));
    const el = box(
      c.w,
      c.h,
      s("path", { d: `M4 ${y}H${c.w - 4}`, stroke: "var(--v-bed)", "stroke-width": 6, "stroke-linecap": "round" }),
      ...[-30, -20, -10, 0, 10, 20, 30].map((v) =>
        s("path", { d: `M${(m + (v / max) * half).toFixed(1)} ${y + 11}v${v ? 5 : 9}`, stroke: "var(--v-in3)", "stroke-width": 1.6 }),
      ),
      bar,
      knob,
    );
    const d = writer(bar, "d");
    const t = writer(knob, "transform");
    const showBar = shower(bar);
    const showKnob = shower(knob);
    return {
      el,
      update() {
        const v = o.deg();
        showBar(ok(v));
        showKnob(ok(v));
        if (!ok(v)) return;
        const x = (clamp(v, -max, max) / max) * half;
        d(`M${m} ${y}h${(x || 0.1).toFixed(1)}`);
        t(`translate(${x.toFixed(1)} 0)`);
      },
    };
  };
}

/** The boat beside its line. `off` is -1…1, negative to port. */
export function deviation(o: { off: Num; warn: () => boolean }): Draw {
  return (c) => {
    const m = c.w / 2;
    const y = Math.round(c.h / 2);
    const boat = s("rect", { x: m - 4.5, y: y - 9, width: 9, height: 18, rx: 4.5, stroke: "var(--v-bg)", "stroke-width": 2 });
    const g = s("g", {}, boat);
    const el = box(
      c.w,
      c.h,
      s("path", { d: `M3 ${y}H${c.w - 3}`, stroke: "var(--v-bed)", "stroke-width": 3, "stroke-linecap": "round" }),
      s("path", { d: `M${m} ${y - 9}v18`, stroke: "var(--v-acc)", "stroke-width": 2.5, "stroke-linecap": "round" }),
      g,
    );
    const t = writer(g, "transform");
    const f = writer(boat, "fill");
    const show = shower(g);
    return {
      el,
      update() {
        const v = o.off();
        show(ok(v));
        if (ok(v)) t(`translate(${(clamp(v, -1, 1) * (m - 8)).toFixed(1)} 0)`);
        f(o.warn() ? "var(--v-ntl)" : "var(--v-ink)");
      },
    };
  };
}

/** How far along, with a dot per mark. `marks` are shares of the whole, 0…1. */
export function progress(o: { done: Num; marks: () => readonly number[] }): Draw {
  return (c) => {
    const y = Math.round(c.h / 2);
    const w = c.w - 12;
    const bar = s("path", { stroke: "var(--v-acc)", "stroke-width": 5, "stroke-linecap": "round" });
    const dots = s("g");
    const el = box(
      c.w,
      c.h,
      s("path", { d: `M6 ${y}H${c.w - 6}`, stroke: "var(--v-bed)", "stroke-width": 5, "stroke-linecap": "round" }),
      bar,
      dots,
    );
    const d = writer(bar, "d");
    const show = shower(bar);
    let drawn: readonly number[] | null = null;
    return {
      el,
      update() {
        const v = o.done();
        show(ok(v));
        if (ok(v)) d(`M6 ${y}h${Math.max(0.1, clamp(v, 0, 1) * w).toFixed(1)}`);
        const marks = o.marks();
        if (marks === drawn) return;
        drawn = marks;
        // A long route's dots would run into each other: then only the ends.
        const shown = marks.length > w / 16 ? marks.slice(-1) : marks;
        dots.replaceChildren(
          ...shown.map((p) =>
            s("circle", { cx: (6 + p * w).toFixed(1), cy: y, r: 5, fill: "var(--v-bg)", stroke: "var(--v-acc)", "stroke-width": 2.5 }),
          ),
        );
      },
    };
  };
}

/** How much of a limit is used, with a notch at the most it has been. */
export function gauge(o: { used: Num; most: Num; over: () => boolean }): Draw {
  return (c) => {
    const y = Math.round(c.h / 2);
    const w = c.w - 12;
    const bar = s("path", { "stroke-width": 6, "stroke-linecap": "round" });
    const notch = s("path", { stroke: "var(--v-ink)", "stroke-width": 2.5, "stroke-linecap": "round" });
    const el = box(
      c.w,
      c.h,
      s("path", { d: `M6 ${y}H${c.w - 6}`, stroke: "var(--v-bed)", "stroke-width": 6, "stroke-linecap": "round" }),
      bar,
      notch,
    );
    const d = writer(bar, "d");
    const n = writer(notch, "d");
    const col = writer(bar, "stroke");
    const showBar = shower(bar);
    const showNotch = shower(notch);
    return {
      el,
      update() {
        const u = o.used();
        const m = o.most();
        showBar(ok(u));
        showNotch(ok(m));
        if (ok(u)) d(`M6 ${y}h${Math.max(0.1, clamp(u, 0, 1) * w).toFixed(1)}`);
        if (ok(m)) n(`M${(6 + clamp(m, 0, 1) * w).toFixed(1)} ${y - 10}v20`);
        col(o.over() ? "var(--v-alarm-ink)" : "var(--v-acc)");
      },
    };
  };
}

/** The swing circle, north up: the anchor in the middle, the boat around it.
 * `at` is where the boat is, as a bearing from the anchor and a share of the
 * limit; past the limit it is drawn outside the circle. */
export function swing(o: { at: () => { brg: number; share: number } | null; most: Num; over: () => boolean }): Draw {
  return (c) => {
    const D = Math.min(c.w, c.h);
    const m = D / 2;
    const r = m * 0.74;
    const limit = s("circle", { cx: m, cy: m, r, fill: "var(--v-soft)", "stroke-width": 2 });
    const most = s("circle", { cx: m, cy: m, fill: "none", stroke: "var(--v-in3)", "stroke-width": 1.6, "stroke-dasharray": "4 5" });
    const rode = s("path", { stroke: "var(--v-in2)", "stroke-width": 1.8 });
    const boat = s("circle", { r: 7, fill: "var(--v-ink)" });
    const el = box(D, D, limit, most, rode, s("circle", { cx: m, cy: m, r: 4, fill: "var(--v-acc)" }), boat);
    const col = writer(limit, "stroke");
    const mr = writer(most, "r");
    const rd = writer(rode, "d");
    const bx = writer(boat, "cx");
    const by = writer(boat, "cy");
    const showBoat = shower(boat);
    const showRode = shower(rode);
    const showMost = shower(most);
    return {
      el,
      update() {
        const a = o.at();
        const k = o.most();
        showBoat(!!a);
        showRode(!!a);
        showMost(ok(k) && k < 1.3);
        if (ok(k)) mr((clamp(k, 0, 1.3) * r).toFixed(1));
        col(o.over() ? "var(--v-alarm-ink)" : "var(--v-acc)");
        if (!a) return;
        const far = clamp(a.share, 0, 1.25) * r;
        const x = (m + Math.sin(a.brg * RAD) * far).toFixed(1);
        const y = (m - Math.cos(a.brg * RAD) * far).toFixed(1);
        rd(`M${m} ${m}L${x} ${y}`);
        bx(x);
        by(y);
      },
    };
  };
}

/** A dot: filled = on, open = off, faint = cannot tell. */
export function dot(o: { state: () => boolean | null }): Draw {
  return () => {
    const k = s("circle", { cx: 6, cy: 6, r: 4.5, stroke: "var(--v-ink)", "stroke-width": 2 });
    const el = box(12, 12, k);
    const f = writer(k, "fill");
    const op = writer(el, "opacity");
    return {
      el,
      update() {
        const v = o.state();
        f(v ? "var(--v-ink)" : "none");
        op(v === null ? "0.3" : "1");
      },
    };
  };
}
