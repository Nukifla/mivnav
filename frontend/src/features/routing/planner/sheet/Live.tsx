// Where the trip is being looked at: a bar from the top edge, like that of a
// followed route. Shut again it goes back to the start.

import X from "lucide-solid/icons/x";
import { createMemo, Show, type JSX } from "solid-js";
import { alarmsLow } from "../../../../core/shell/geometry";
import { clock } from "../parts/format";
import { stopLooking } from "../parts/play";
import { isDark } from "../parts/sun";
import { KIND, valueAt, windTo } from "../weather/forecast";
import { weekday } from "./figures";
import type { SheetModel } from "./model";

const DEG = 180 / Math.PI;

export function Live(p: { m: SheetModel }): JSX.Element {
  const m = p.m;
  const { planner, ui, ctx } = m;
  const on = (): boolean =>
    planner.open() && ui.view() === "route" && ui.at() !== null && !ui.leaving() && !!planner.timeline() && !(m.phone() && (m.open() || m.card() !== null));

  interface Now {
    ms: number;
    kn: number | null;
    /** Where the wind blows to, degrees. */
    to: number | null;
    kind: { text: string; unit: string; word: string } | null;
    speed: number | null;
    word: string;
    dark: boolean;
  }
  const now = createMemo<Now | null>((was) => {
    const at = ui.at();
    const t = planner.timeline();
    // Leaving, it keeps what it said.
    if (at === null || !t) return was;
    const ms = Math.max(t.t0, Math.min(t.t1, at));
    const place = t.where(ms);
    const how = t.how(ms);
    const f = ctx.weather.forecast();
    const w = f && windTo(f, place, ms);
    const kind = ctx.weather.kind();
    const value = f && kind && kind !== "wind" ? valueAt(f, kind, place, ms) : null;
    return {
      ms,
      kn: w ? Math.hypot(w[0], w[1]) : (how?.wind?.kn ?? null),
      to: w ? Math.atan2(w[0], w[1]) * DEG : how?.wind ? place.courseDeg + how.wind.off + 180 : null,
      kind: kind && kind !== "wind" ? { text: value === null ? "–" : KIND[kind].text(value), unit: value === null ? "" : kind === "temp" ? "°" : KIND[kind].unit, word: KIND[kind].short } : null,
      speed: how?.kn ?? null,
      word: !how ? "in harbour" : !how.byWind ? "speed" : how.engine ? "engine" : "sailing",
      dark: isDark(ms, place),
    };
  }, null);

  return (
    <div class="ps-live" classList={{ on: on() }} inert={!on()} style={{ top: `${alarmsLow()}px` }} role="group" aria-label="On the way">
      <Show when={now()}>
        {(n) => (
          <>
            <i class="ps-arrow" role="img" aria-label={n().to === null ? "No wind forecast" : `Wind from ${Math.round((n().to! + 540) % 360)} degrees`}>
              <Show when={n().to !== null} fallback="–">
                <svg viewBox="0 0 24 24" width="26" height="26" style={{ transform: `rotate(${n().to!.toFixed(0)}deg)` }}>
                  <path d="M12 20V4M5.500 10.500L12 4l6.500 6.500" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" />
                </svg>
              </Show>
            </i>
            <div class="ps-lv time" classList={{ dark: n().dark }}>
              <b>{clock(n().ms)}</b>
              <span>{weekday(n().ms)}</span>
            </div>
            <div class="ps-lv">
              <b>
                {n().kn === null ? "–" : n().kn!.toFixed(0)}
                <small>{n().kn === null ? "" : "kn"}</small>
              </b>
              <span>wind</span>
            </div>
            <Show when={n().kind}>
              {(k) => (
                <div class="ps-lv">
                  <b>
                    {k().text}
                    <small>{k().unit}</small>
                  </b>
                  <span>{k().word}</span>
                </div>
              )}
            </Show>
            <div class="ps-lv last">
              <b>
                {(n().speed ?? 0).toFixed(1)}
                <small>kn</small>
              </b>
              <span>{n().word}</span>
            </div>
          </>
        )}
      </Show>
      <button type="button" class="ps-ib" aria-label="Back to the start" title="Back to the start (Esc)" onClick={() => stopLooking(ctx)}>
        <X size={m.pc() ? 18 : 21} />
      </button>
    </div>
  );
}
