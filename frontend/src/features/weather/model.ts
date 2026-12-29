// The weather view's state: the areas, the one shown, the moment shown, and
// the area being added. DOM- and map-free; map.tsx feeds it the camera.

import { createEffect, createMemo, createSignal, on, onCleanup, untrack, type Accessor } from "solid-js";
import type { FeatureCollection } from "geojson";
import type { GeoPoint } from "../../core/chrome/geo";
import type { Mode } from "../../core/chrome/registry";
import * as api from "./api";
import type { Area, AreaJob, Box, Detail, Estimate, Extra } from "./api";
import { fieldById, fieldsOf, type FieldDef, type FieldId } from "./fields";
import { linesAt, NO_LINES } from "./lines";
import { forecastBounds, pointForecast, type Forecast, type PointForecast } from "./packed";

export const FORECAST_MODE_ID = "forecast";

const HOUR = 3600;
const POLL_MS = 60_000;
const POLL_BAKING_MS = 1_500;
const ESTIMATE_DELAY_MS = 250;
const SETTLE_MS = 1_500;
/** Forecast hours a second while playing. */
export const PLAY_SPEED = 3;

/** How much of `view` an area covers, 0–1. */
export function coverage(area: Area, view: Box): number {
  if (!area.forecast) return 0;
  const [w, s, e, n] = forecastBounds(area.forecast.grid);
  const [vw, vs, ve, vn] = view;
  const span = (ve - vw + 360) % 360 || 360;
  // The view moved a whole turn either way: the area may cross the date line.
  let lng = 0;
  for (const turn of [-360, 0, 360]) {
    lng = Math.max(lng, Math.min(e, vw + turn + span) - Math.max(w, vw + turn));
  }
  const lat = Math.min(n, vn) - Math.max(s, vs);
  if (lng <= 0 || lat <= 0 || vn <= vs) return 0;
  return (lng * lat) / (span * (vn - vs));
}

/** The area to draw for a view: the finest that fills most of it, else the one
 * that fills the most. */
export function pickArea(areas: readonly Area[], view: Box | null): Area | null {
  const ready = areas.filter((a) => a.forecast);
  if (!view) return ready[0] ?? null;
  const scored = ready.map((area) => ({ area, part: coverage(area, view) })).filter((s) => s.part > 0);
  const step = (a: Area) => a.forecast!.grid.dlat;
  const full = scored.filter((s) => s.part >= 0.6).sort((a, b) => step(a.area) - step(b.area) || b.part - a.part);
  if (full.length > 0) return full[0]!.area;
  return scored.sort((a, b) => b.part - a.part)[0]?.area ?? null;
}

/** The moments that can be shown: from now (or the forecast's start) to its
 * end. `null` once the whole forecast is in the past. */
export function timeRange(times: readonly number[], now: number): [number, number] | null {
  if (times.length === 0) return null;
  const from = Math.max(times[0]!, Math.floor(now / HOUR) * HOUR);
  const to = times[times.length - 1]!;
  return to > from ? [from, to] : null;
}

export interface Draft {
  /** The area being changed; its box stays. A new one has none. */
  area?: Area;
  name: string;
  detail: Detail;
  extras: Extra[];
  auto: boolean;
}

export interface ForecastModel {
  areas: Accessor<readonly Area[]>;
  jobs: Accessor<ReadonlyMap<string, AreaJob>>;
  /** The first answer is in, so the sheet can open at its right height. */
  settled: Accessor<boolean>;
  /** The server didn't answer the last time it was asked. */
  offline: Accessor<boolean>;
  /** The area on the chart, and its forecast once loaded. */
  shown: Accessor<Area | null>;
  forecast: Accessor<Forecast | null>;
  loading: Accessor<boolean>;
  /** What the forecast on the chart can show, and what is shown. */
  fields: Accessor<readonly FieldDef[]>;
  field: Accessor<FieldDef>;
  setField: (id: FieldId) => void;
  /** Isobars or isotherms for the moment shown, if the field has them. */
  lines: Accessor<FeatureCollection>;
  range: Accessor<[number, number] | null>;
  /** What is asked for from outside is not in this forecast. */
  missing: Accessor<boolean>;
  /** The moment shown, unix seconds, within `range`. */
  time: Accessor<number>;
  setTime: (t: number) => void;
  playing: Accessor<boolean>;
  setPlaying: (on: boolean) => void;
  /** The place under the mouse (where it was last) or tapped, and what is forecast there. */
  at: Accessor<GeoPoint | null>;
  setAt: (p: GeoPoint | null) => void;
  point: Accessor<PointForecast | null>;
  setView: (view: Box) => void;
  /** Adding an area: the map moves under a fixed frame. */
  draft: Accessor<Draft | null>;
  startAdding: () => void;
  startChanging: (area: Area) => void;
  cancelAdding: () => void;
  editDraft: (patch: Partial<Draft>) => void;
  frame: Accessor<Box | null>;
  setFrame: (box: Box | null) => void;
  estimate: Accessor<Record<Detail, Estimate> | null>;
  saveDraft: () => Promise<void>;
  download: (id: string) => Promise<void>;
  remove: (id: string) => Promise<void>;
  /** What went wrong last, for the sheet. */
  problem: Accessor<string>;
  exit: () => void;
  bindExit: (fn: () => void) => void;
}

export function createForecastModel(deps: {
  /** Is the wind to be drawn at all: the view is open, or kept on. */
  wanted: Accessor<boolean>;
  /** What the sailor picked; kept in the settings. */
  picked: Accessor<FieldId>;
  setPicked: (id: FieldId) => void;
  /** The moment somebody else asks for, unix seconds. Then only what was picked
   * is shown, and only as far as the forecast reaches. */
  asked?: Accessor<number | null>;
}): { model: ForecastModel; mode: Mode } {
  const [areas, setAreas] = createSignal<readonly Area[]>([]);
  const [jobs, setJobs] = createSignal<ReadonlyMap<string, AreaJob>>(new Map());
  const [offline, setOffline] = createSignal(false);
  const [asked, setAsked] = createSignal(false);
  const [settled, setSettled] = createSignal(false);
  const [view, setView] = createSignal<Box | null>(null);
  const [forecast, setForecast] = createSignal<Forecast | null>(null);
  const [loading, setLoading] = createSignal(false);
  const [now, setNow] = createSignal(Date.now() / 1000);
  // null = follow the clock.
  const [chosen, setChosen] = createSignal<number | null>(null);
  const [playing, setPlaying] = createSignal(false);
  const [at, setAt] = createSignal<GeoPoint | null>(null);
  const [draft, setDraft] = createSignal<Draft | null>(null);
  const [frame, setFrame] = createSignal<Box | null>(null, {
    equals: (a, b) => a === b || (!!a && !!b && a.every((v, i) => Math.abs(v - b[i]!) < 1e-4)),
  });
  const [estimate, setEstimate] = createSignal<Record<Detail, Estimate> | null>(null);
  const [problem, setProblem] = createSignal("");
  let exit = () => {};

  const clock = setInterval(() => setNow(Date.now() / 1000), 30_000);
  onCleanup(() => clearInterval(clock));

  const refresh = async () => {
    try {
      const [a, j] = await Promise.all([api.fetchAreas(), api.fetchJobs()]);
      setAreas(a);
      setJobs(j);
      setOffline(false);
    } catch {
      // Keep what is known: the forecast on the screen still holds.
      setOffline(true);
    }
    setAsked(true);
  };
  const baking = createMemo(() => [...jobs().values()].some((j) => j.baking));
  createEffect(() => {
    if (!deps.wanted()) return;
    void refresh();
    const timer = setInterval(() => void refresh(), baking() ? POLL_BAKING_MS : POLL_MS);
    onCleanup(() => clearInterval(timer));
  });

  const shown = createMemo(() => pickArea(areas(), view()), null, {
    // A poll brings new objects for the same forecast.
    equals: (a, b) => a === b || (!!a && !!b && forecastKey(a) === forecastKey(b)),
  });
  const loaded = new Map<string, { key: string; forecast: Forecast }>();
  createEffect(
    on([shown, deps.wanted], ([area, wanted]) => {
      if (!area || !wanted) {
        if (!area) setForecast(null);
        setLoading(false);
        return;
      }
      const key = forecastKey(area);
      const have = loaded.get(area.id);
      if (have) setForecast(have.forecast);
      if (have?.key === key) {
        setLoading(false);
        return;
      }
      let stale = false;
      onCleanup(() => (stale = true));
      if (!have) setForecast(null);
      setLoading(true);
      api
        .fetchForecast(area.id)
        .then((fc) => {
          loaded.set(area.id, { key, forecast: fc });
          if (!stale) setForecast(fc);
        })
        .catch((e: Error) => !stale && setProblem(`Could not load the forecast: ${e.message}`))
        .finally(() => !stale && setLoading(false));
    }),
  );

  createEffect(() => {
    if (settled() || !deps.wanted()) return;
    if (asked() && (!shown() || forecast() || problem())) setSettled(true);
    // A slow server may not keep the sheet shut.
    const timer = setTimeout(() => setSettled(true), SETTLE_MS);
    onCleanup(() => clearTimeout(timer));
  });

  const fields = createMemo(() => {
    const fc = forecast();
    return fc ? fieldsOf(fc) : [];
  });
  // An area may lack what is picked; the pick holds for the next one.
  const field = createMemo(() => fields().find((f) => f.id === deps.picked()) ?? fieldById("wind"));

  const range = createMemo<[number, number] | null>(
    () => {
      const fc = forecast();
      return fc ? timeRange(fc.times, now()) : null;
    },
    null,
    { equals: (a, b) => a === b || (!!a && !!b && a[0] === b[0] && a[1] === b[1]) },
  );
  const time = createMemo(() => {
    const r = range();
    const t = deps.asked?.() ?? chosen() ?? now();
    return r ? Math.max(r[0], Math.min(r[1], t)) : t;
  });
  const missing = createMemo(() => {
    const t = deps.asked?.() ?? null;
    const r = range();
    return t !== null && (field().id !== deps.picked() || !r || t > r[1]);
  });
  const lines = createMemo(() => {
    const fc = forecast();
    const f = field();
    if (!fc || !f.lines || !range() || !deps.wanted() || draft() || missing()) return NO_LINES;
    return linesAt(fc, f.plane, time(), f.lines((fc.grid.ny - 1) * fc.grid.dlat));
  });
  const setTime = (t: number) => {
    // Back at the start is "now" again, and moves with the clock.
    const r = untrack(range);
    setChosen(r && t <= Math.max(r[0], untrack(now)) ? null : t);
  };
  const point = createMemo(() => {
    const p = at();
    const fc = forecast();
    return p && fc ? pointForecast(fc, p.lng, p.lat, time()) : null;
  });

  const draftExtras = createMemo(() => draft()?.extras);
  createEffect(() => {
    const box = frame();
    const extras = draftExtras();
    if (!box || !extras) {
      setEstimate(null);
      return;
    }
    let stale = false;
    const timer = setTimeout(() => {
      api
        .fetchEstimate(box, extras)
        .then((e) => !stale && setEstimate(e))
        .catch(() => !stale && setEstimate(null));
    }, ESTIMATE_DELAY_MS);
    onCleanup(() => {
      stale = true;
      clearTimeout(timer);
    });
  });

  const attempt = async (what: string, run: () => Promise<unknown>): Promise<boolean> => {
    setProblem("");
    try {
      await run();
      return true;
    } catch (e) {
      setProblem(`${what}: ${(e as Error).message}`);
      return false;
    } finally {
      await refresh();
    }
  };
  const stopAdding = () => {
    setDraft(null);
    setFrame(null);
  };

  const model: ForecastModel = {
    areas,
    jobs,
    settled,
    offline,
    shown,
    forecast,
    loading,
    fields,
    field,
    lines,
    setField: deps.setPicked,
    range,
    missing,
    time,
    setTime,
    playing,
    setPlaying,
    at,
    setAt,
    point,
    setView,
    draft,
    startAdding: () => {
      setProblem("");
      setAt(null);
      setPlaying(false);
      setDraft({ name: `Area ${areas().length + 1}`, detail: "9km", extras: ["waves", "currents"], auto: true });
    },
    startChanging: (area) => {
      setProblem("");
      setPlaying(false);
      setDraft({ area, name: area.name, detail: area.detail, extras: area.extras, auto: area.schedule === "ttl" });
      setFrame(area.bbox);
    },
    cancelAdding: stopAdding,
    editDraft: (patch) => setDraft((d) => (d ? { ...d, ...patch } : d)),
    frame,
    setFrame,
    estimate,
    saveDraft: async () => {
      const d = draft();
      const bbox = frame();
      if (!d || !bbox) return;
      const id = d.area?.id ?? `area-${Date.now().toString(36)}`;
      const name = d.name.trim() || "Area";
      const ok = await attempt("Could not save the area", async () => {
        await api.saveArea(id, { name, bbox, detail: d.detail, extras: d.extras, auto: d.auto });
        await api.startDownload(id);
      });
      if (ok) stopAdding();
    },
    download: async (id) => void (await attempt("Could not download", () => api.startDownload(id))),
    remove: async (id) => {
      if (await attempt("Could not delete the area", () => api.deleteArea(id))) loaded.delete(id);
    },
    problem,
    exit: () => exit(),
    bindExit: (fn) => (exit = fn),
  };

  const mode: Mode = {
    id: FORECAST_MODE_ID,
    label: "Weather",
    solo: true,
    enter: () => {
      setAt(null);
      setProblem("");
    },
    leave: () => {
      setAt(null);
      setPlaying(false);
      stopAdding();
    },
    onClick: (click) => {
      if (!draft()) setAt({ lng: click.lngLat.lng, lat: click.lngLat.lat });
      return true;
    },
  };
  return { model, mode };
}

const forecastKey = (a: Area): string =>
  `${a.id} ${a.forecast?.run} ${a.forecast?.wave_run} ${a.forecast?.bytes}`;
