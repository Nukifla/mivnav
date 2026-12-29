// The forecast for the waters around the trip, and which kind of weather is
// shown. A few megabytes for a long one: asked for once, and again when the
// trip leaves it or a newer one is due.

import { createEffect, createMemo, createSignal, on, onCleanup, untrack, type Accessor } from "solid-js";
import { deviceSetting } from "../../../../core/persist";
import { fetchForecast, type Box, type ForecastGrid, type PlanFetch } from "../../routing";
import type { Planner } from "../types";
import { boxOf, contains, KINDS, normal, widened, type Kind } from "./forecast";

const SETTLE_MS = 350;
const RETRY_MS = 20_000;
/** The models come every few hours. */
const FRESH_MS = 60 * 60_000;

export interface Weather {
  /** What is drawn on the chart; null: nothing. */
  readonly kind: Accessor<Kind | null>;
  setKind(k: Kind | null): void;
  readonly forecast: Accessor<ForecastGrid | null>;
  /** Why there is none; null while that is not known. */
  readonly none: Accessor<string | null>;
}

export function createWeather(planner: Pick<Planner, "open" | "legs" | "dragging" | "busy">, fetchImpl?: PlanFetch): Weather {
  const [kind, setKind] = deviceSetting<Kind | null>("planner.weather", {
    coerce: (v) => (v === null ? null : KINDS.find((k) => k === v) ?? "wind"),
  });
  const [forecast, setForecast] = createSignal<ForecastGrid | null>(null);
  const [none, setNone] = createSignal<string | null>(null);
  const [again, retry] = createSignal(0);
  let have: { box: Box; at: number } | null = null;
  let flight: AbortController | null = null;
  /** Asked for, not here yet. */
  let coming: Box | null = null;

  /** The trip with all its ways. A drag asks for nothing: its end does. */
  const need = createMemo<Box | null>((was) => {
    if (!planner.open()) return null;
    if (planner.dragging()) return was;
    const legs = planner.legs();
    // Straight across first, and by engine before by the wind: the way may
    // run far around.
    if (planner.busy() || legs.some((l) => l.state === "planning")) return was;
    return boxOf(legs.flatMap((l) => [...l.points, ...l.ways.flatMap((w) => w.points)]));
  }, null);

  createEffect(
    on([need, again], ([box]) => {
      if (!box) return;
      if (have && contains(have.box, box) && Date.now() - have.at < FRESH_MS) return;
      if (coming && contains(coming, box)) return;
      const timer = setTimeout(async () => {
        flight?.abort();
        const mine = (flight = new AbortController());
        const wide = (coming = widened(box, 0.3, 0.6));
        try {
          const r = await fetchForecast(normal(wide), { fetch: fetchImpl, signal: mine.signal });
          if (flight !== mine) return;
          // Without one it is asked for again with the next tick.
          have = r.forecast ? { box: wide, at: Date.now() } : null;
          setForecast(r.forecast);
          coming = null;
          setNone(r.forecast ? null : (r.noWind ?? "no forecast"));
        } catch {
          if (flight !== mine) return;
          coming = null;
          if (!untrack(forecast)) setNone("the forecast did not answer");
          setTimeout(() => flight === mine && retry((n) => n + 1), RETRY_MS);
        }
      }, SETTLE_MS);
      onCleanup(() => clearTimeout(timer));
    }),
  );
  createEffect(() => {
    if (!planner.open()) return;
    const t = setInterval(() => retry((n) => n + 1), 5 * 60_000);
    onCleanup(() => clearInterval(t));
  });
  onCleanup(() => flight?.abort());
  return { kind, setKind: (k) => void setKind(() => k), forecast, none };
}
