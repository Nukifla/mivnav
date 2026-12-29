// The forecast somebody wants to see on the chart, and for when. Whoever can
// draw one follows it, so it looks the same wherever it is asked for.

import { createSignal } from "solid-js";

export type ForecastKind = "wind" | "gust" | "wave" | "temp";

export interface AskedForecast {
  /** null: none at all, not even one that is otherwise kept on the chart. */
  readonly kind: ForecastKind | null;
  readonly atMs: number;
}

/** null: nobody asks. */
export const [askedForecast, askForecast] = createSignal<AskedForecast | null>(null, {
  equals: (a, b) => a === b || (!!a && !!b && a.kind === b.kind && a.atMs === b.atMs),
});
