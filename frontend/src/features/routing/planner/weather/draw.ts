// The weather over the chart: asks for its colours and movement, which look as
// they do everywhere (core/forecastView.ts), and writes a few figures on a
// canvas of its own, over the map and under the planner.

import type { Map as MLMap } from "maplibre-gl";
import { createEffect, onCleanup, untrack } from "solid-js";
import { chartCover } from "../../../../core/shell/geometry";
import { askForecast } from "../../../../core/forecastView";
import type { GeoPoint } from "../../../../core/chrome/geo";
import type { ForecastGrid } from "../../routing";
import { colorsOf } from "../chart/look";
import { fromScreen, toGeo, toScreen, toWorld, viewOf, type View, type XY } from "../chart/world";
import type { PlannerCtx } from "../ctx";
import { KIND, valueAt, type Kind } from "./forecast";

/** The colours change no more often than this, ms of the trip. */
const STEP_MS = 5 * 60_000;
/** Px between two figures, about. */
const APART = { phone: 92, other: 132 } as const;
/** Figures stay this far from the route. */
const CLEAR_PX = 26;
const FONT = "600 12.5px ui-sans-serif, system-ui, sans-serif";

/** Places on a grid that is fixed to the chart, its steps powers of two and
 * half ones between, so they stay put while the chart moves. */
export function gridStep(pxPerDegree: number, apartPx: number): number {
  return 2 ** (Math.ceil(Math.log2(apartPx / pxPerDegree) * 2) / 2);
}

export function attachWeather(map: MLMap, ctx: PlannerCtx): void {
  const { planner, ui, weather } = ctx;
  const host = map.getCanvasContainer();
  const el = document.createElement("canvas");
  el.setAttribute("aria-hidden", "true");
  el.style.cssText = "position:absolute;left:0;top:0;pointer-events:none;display:none";
  host.appendChild(el);
  const fc = el.getContext("2d")!;
  let size = { w: 0, h: 0, r: 0 };
  let frame = 0;
  let drawn: readonly unknown[] = [];

  const phone = (): boolean => ctx.device() === "phone";
  /** The moment the weather is shown for. */
  const moment = (): number => ui.at() ?? planner.departMs() ?? planner.timeline()?.t0 ?? ctx.now();
  const shown = (): { kind: Kind; f: ForecastGrid } | null => {
    const kind = weather.kind();
    const f = weather.forecast();
    return planner.open() && kind && f ? { kind, f } : null;
  };

  const fit = (): void => {
    const w = map.getContainer().clientWidth;
    const h = map.getContainer().clientHeight;
    const r = Math.min(2, devicePixelRatio || 1);
    if (size.w === w && size.h === h && size.r === r) return;
    size = { w, h, r };
    el.width = Math.round(w * r);
    el.height = Math.round(h * r);
    el.style.width = `${w}px`;
    el.style.height = `${h}px`;
    fc.setTransform(r, 0, 0, r, 0, 0);
    drawn = [];
  };

  const write = (kind: Kind, f: ForecastGrid, ms: number, v: View): void => {
    fc.clearRect(0, 0, size.w, size.h);
    const cover = chartCover();
    const from = toGeo(fromScreen(v, { x: 0, y: size.h }));
    const to = toGeo(fromScreen(v, { x: size.w, y: 0 }));
    const perLng = v.k / 360;
    const apart = phone() ? APART.phone : APART.other;
    const sx = gridStep(perLng, apart);
    const sy = gridStep(perLng / Math.cos((((from.lat + to.lat) / 2) * Math.PI) / 180), apart);
    const c = colorsOf(ctx.palette());
    fc.font = FONT;
    fc.textAlign = "center";
    fc.textBaseline = "middle";
    fc.lineJoin = "round";
    fc.lineWidth = 3.2;
    fc.strokeStyle = c.halo;
    fc.fillStyle = c.text;
    const lines = [...planner.legs().flatMap((l) => (l.ways.length ? l.ways.map((w) => w.points) : [l.points]))].map((l) => l.map((p) => toScreen(v, toWorld(p))));
    const east = from.lng + (size.w / v.k) * 360;
    for (let lng = Math.ceil(from.lng / sx) * sx; lng < east; lng += sx)
      for (let lat = Math.ceil(from.lat / sy) * sy; lat < to.lat; lat += sy) {
        const p: GeoPoint = { lng, lat };
        const at = toScreen(v, toWorld(p));
        if (at.x < cover.left + 18 || at.x > size.w - cover.right - 18 || at.y < cover.top + 14 || at.y > size.h - cover.bottom - 12) continue;
        const value = valueAt(f, kind, p, ms);
        if (value === null || lines.some((l) => nearLine(l, at, CLEAR_PX))) continue;
        const text = kind === "temp" ? `${KIND.temp.text(value)}°` : kind === "wave" ? `${KIND.wave.text(value)} m` : KIND[kind].text(value);
        fc.strokeText(text, at.x, at.y);
        fc.fillText(text, at.x, at.y);
      }
  };

  const paint = (): void => {
    frame = 0;
    untrack(() => {
      const s = shown();
      if (!s || document.hidden) return;
      fit();
      const v = viewOf(map);
      const ms = moment();
      // Written again only for another chart, quarter of an hour or route.
      const now = [s.kind, s.f, v.k, v.ox, v.oy, Math.round(ms / 900_000), planner.legs(), ctx.palette(), chartCover()];
      if (now.length === drawn.length && now.every((x, i) => x === drawn[i])) return;
      write(s.kind, s.f, ms, v);
      drawn = now;
    });
  };
  const wake = (): void => {
    if (!frame && !document.hidden) frame = requestAnimationFrame(paint);
  };
  const onMove = (): void => {
    if (untrack(shown)) wake();
  };

  createEffect(() => askForecast(planner.open() ? { kind: weather.kind(), atMs: Math.round(moment() / STEP_MS) * STEP_MS } : null));
  onCleanup(() => askForecast(null));
  createEffect(() => {
    const s = shown();
    el.style.display = s ? "" : "none";
    if (!s) return;
    moment();
    planner.legs();
    ctx.palette();
    chartCover();
    untrack(wake);
  });

  map.on("move", onMove);
  map.on("resize", onMove);
  document.addEventListener("visibilitychange", wake);
  onCleanup(() => {
    cancelAnimationFrame(frame);
    map.off("move", onMove);
    map.off("resize", onMove);
    document.removeEventListener("visibilitychange", wake);
    el.remove();
  });
}

/** Does the line pass within `px` of `p`? */
export function nearLine(l: readonly XY[], p: XY, px: number): boolean {
  for (let i = 1; i < l.length; i++) {
    const [a, b] = [l[i - 1]!, l[i]!];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy || 1)));
    if (Math.hypot(a.x + dx * t - p.x, a.y + dy * t - p.y) < px) return true;
  }
  return false;
}
