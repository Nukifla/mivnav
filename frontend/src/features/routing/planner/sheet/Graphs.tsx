// The weather and the boat's speed all along the trip.

import { createMemo, Show, type JSX } from "solid-js";
import { KIND, valueAt } from "../weather/forecast";
import { alongTrip, graphOf } from "../weather/sum";
import type { SheetModel } from "./model";

const STEPS = 160;
const H = 40;

function Graph(p: { m: SheetModel; name: string; unit: string; text: (v: number) => string; value: (ms: number) => number | null; kind: "weather" | "boat" }): JSX.Element {
  const { planner, ui } = p.m;
  // Not redone for a drag or while nobody can see it.
  const drawn = createMemo<ReturnType<typeof graphOf>>((was) => {
    if (!planner.open() || !ui.more() || planner.dragging()) return was ?? null;
    const t = planner.timeline();
    return t && graphOf(alongTrip(t, STEPS, p.value), H);
  }, null);
  const at = createMemo(() => {
    const t = planner.timeline();
    const ms = ui.at();
    return t && ms !== null ? Math.max(0, Math.min(1, (ms - t.t0) / (t.t1 - t.t0 || 1))) : 0;
  });
  return (
    <Show when={drawn()}>
      {(g) => (
        <div class="ps-graph" data-kind={p.kind}>
          <span>
            {p.name}
            <b>
              {p.text(g().low) === p.text(g().high) ? p.text(g().high) : `${p.text(g().low)} to ${p.text(g().high)}`} {p.unit}
            </b>
          </span>
          <div>
            <svg viewBox={`0 0 1000 ${H}`} preserveAspectRatio="none" aria-hidden="true">
              <path d={g().d} />
            </svg>
            <i style={{ transform: `translateX(${(at() * 100).toFixed(2)}%)` }} />
          </div>
        </div>
      )}
    </Show>
  );
}

export function Graphs(p: { m: SheetModel }): JSX.Element {
  const { planner, ctx } = p.m;
  const kind = (): NonNullable<ReturnType<typeof ctx.weather.kind>> => ctx.weather.kind() ?? "wind";
  const weather = (ms: number): number | null => {
    const f = ctx.weather.forecast();
    const t = planner.timeline();
    return f && t ? valueAt(f, kind(), t.where(ms), ms) : null;
  };
  // A stay is a stop, not a gap.
  const speed = (ms: number): number | null => planner.timeline()?.how(ms)?.kn ?? 0;
  return (
    <div class="ps-graphs">
      <Graph m={p.m} kind="weather" name={KIND[kind()].name} unit={KIND[kind()].unit} text={KIND[kind()].text} value={weather} />
      <Show when={p.m.options().some((o) => o.sum.engineSecs !== null)}>
        <Graph m={p.m} kind="boat" name="Boat speed" unit="kn" text={(v) => v.toFixed(1)} value={speed} />
      </Show>
    </div>
  );
}
