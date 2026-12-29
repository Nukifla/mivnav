// When to leave. By the wind: squares for every third hour of four days, all
// for the chosen route, the better ones darker. Else the plain slider.

import LoaderCircle from "lucide-solid/icons/loader-circle";
import { createEffect, createMemo, createSignal, For, onCleanup, Show, untrack, type JSX } from "solid-js";
import { clock } from "../parts/format";
import { LeaveSlider } from "../parts/LeaveSlider";
import { COMPARE, goodness, squareOf, squaresFrom, textOf, valueOf, type Compare, type Square } from "../weather/squares";
import { dayClock, weekday, type FigureKey } from "./figures";
import type { Leaving } from "../types";
import type { SheetModel } from "./model";
import { Rows } from "./Routes";

const NAME: Record<Compare, string> = { time: "Time", engine: "Engine", tacks: "Tacks", wind: "Wind", rough: "Rough" };
const UNIT: Record<Compare, string> = { time: "Hours, with the stays", engine: "Hours under engine", tacks: "Tacks and gybes", wind: "Most wind on the way, knots", rough: "Hours in rough water" };
const STEP_MS = 10 * 60_000;

const two = (n: number): string => String(n).padStart(2, "0");
/** As `datetime-local` wants it. */
const local = (ms: number): string => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}T${two(d.getHours())}:${two(d.getMinutes())}`;
};

function Squares(p: { m: SheetModel }): JSX.Element {
  const { planner } = p.m;
  const [by, setBy] = createSignal<Compare>("time");
  const step = createMemo(() => Math.floor(p.m.now() / STEP_MS));
  const rows = createMemo(() => (step(), squaresFrom(untrack(p.m.now))));
  const all = createMemo(() => rows().flatMap((r) => r.flatMap((s) => (s.departMs === null ? [] : [s.departMs]))));
  createEffect(() => {
    planner.watchLeaving(p.m.leaving() && planner.open() ? all() : null);
  });
  onCleanup(() => planner.watchLeaving(null));

  const picked = createMemo(() => squareOf(rows(), p.m.departMs()));
  /** The departure chosen is planned in full: what the route itself says, for
   * its line can differ a little from the one the others are timed along. */
  const known = createMemo<Leaving | null>((was) => {
    if (p.m.busy()) return was;
    const s = p.m.chosen();
    if (!s || s.engineSecs === null || s.tacks === null) return null;
    return { secs: s.secs, engineSecs: s.engineSecs, tacks: s.tacks, mostWindKn: s.mostWind, tooWindy: s.tooWindy, tooHigh: s.tooHigh, roughSecs: s.roughSecs ?? undefined, rough: false };
  }, null);
  const leaving = (s: Square): Leaving | null => (s.departMs === null ? null : (picked() === s && !p.m.busy() && known()) || (planner.leaving(s.departMs) ?? null));

  const good = createMemo(() => goodness(all().flatMap((d) => valueOf(planner.leaving(d), by()) ?? [])));
  const pick = (s: Square): void => {
    planner.setDepart(s.now ? null : s.departMs);
    planner.endStep();
  };
  const status = createMemo(() => {
    const st = planner.leavingState();
    if (st === "failed") return "The other departures did not answer";
    // Many tacks are counted roughly at first: better none than wrong ones.
    if (st === "asking") return by() === "tacks" ? "Counting the tacks" : "Working it out";
    if (by() === "rough" && all().every((d) => planner.leaving(d)?.roughSecs === undefined)) return "No waves in this forecast";
    return UNIT[by()];
  });
  return (
    <>
      <div class="ps-tabs" role="group" aria-label="Compare by">
        <For each={COMPARE}>
          {(k) => (
            <button type="button" aria-pressed={by() === k} onClick={() => setBy(k)}>
              {NAME[k]}
            </button>
          )}
        </For>
        {/* Rough figures come first: until this is gone they may still change. */}
        <Show when={p.m.busy() || planner.leavingState() === "asking"}>
          <LoaderCircle size={16} class="ps-spin" aria-hidden="true" />
        </Show>
      </div>
      <div class="ps-cal" role="group" aria-label="Departures">
        <span />
        <For each={rows()[0]}>{(s) => <span>{clock(s.ms).slice(0, 2)}</span>}</For>
        <For each={rows()}>
          {(row) => (
            <>
              <span>{weekday(row[0]!.ms)}</span>
              <For each={row}>
                {(s) => {
                  const t = createMemo(() => leaving(s));
                  const v = createMemo(() => valueOf(t(), by()));
                  const g = createMemo(() => (v() === null ? 0 : good()(v()!)));
                  const over = (): boolean => (by() === "wind" && !!t()?.tooWindy) || (by() === "rough" && !!t()?.tooHigh);
                  return (
                    <button
                      type="button"
                      class="ps-sq"
                      classList={{ on: picked() === s, gone: s.departMs === null, over: over(), deep: g() > 0.62 && !over() }}
                      style={v() === null || over() ? undefined : { "--good": `${Math.round(6 + g() * 84)}%` }}
                      disabled={s.departMs === null}
                      aria-pressed={picked() === s}
                      aria-label={`${s.now ? "Now" : `${weekday(s.ms)} ${clock(s.ms)}`}: ${v() === null ? "not known" : `${textOf(v()!, by())}, ${UNIT[by()]}`}${over() ? ", over your limit" : ""}`}
                      onClick={() => pick(s)}
                    >
                      {v() === null ? (t() === null && s.departMs !== null ? "–" : "") : textOf(v()!, by())}
                    </button>
                  );
                }}
              </For>
            </>
          )}
        </For>
      </div>
      <p class="ps-cap2" role="status">
        {status()}
      </p>
    </>
  );
}

const SHOWN: readonly FigureKey[] = ["time", "eta", "engine", "tacks", "most"];
const PLAIN: readonly FigureKey[] = ["nm", "time", "eta", "most"];

/** Why there is nothing to compare; "": there is. */
function noSquares(m: SheetModel): string {
  const { planner } = m;
  if (planner.leavingState() !== "none") return "";
  if (planner.noWind()) return `Nothing to compare: ${planner.noWind()}`;
  return planner.asSaved() ? "Nothing to compare for a line as it was saved" : "Nothing to compare: some of the route is not by the wind";
}

export function Leave(p: { m: SheetModel }): JSX.Element {
  const m = p.m;
  const { planner, ui } = m;
  let field!: HTMLInputElement;
  const none = createMemo((was: string) => (m.busy() ? was : noSquares(m)), "");
  const depart = (): number => m.departMs() ?? m.now();
  createEffect(() => {
    const v = local(depart());
    // Not under the fingers of whoever is typing.
    if (document.activeElement !== field && field.value !== v) field.value = v;
  });
  const typed = (last: boolean): void => {
    const ms = Date.parse(field.value);
    if (Number.isFinite(ms) && Math.abs(ms - depart()) >= 60_000) planner.setDepart(ms > m.now() ? ms : null);
    if (last) {
      planner.endStep();
      field.value = local(depart());
    }
  };
  return (
    <div class="ps-leaving" role="group" aria-label="Departure">
      <div class="ps-lh">
        <button
          type="button"
          class="ps-btn"
          aria-pressed={m.departMs() === null}
          onClick={() => {
            planner.setDepart(null);
          }}
        >
          Now
        </button>
        <input ref={field} type="datetime-local" class="ps-in" aria-label="Departure, date and time" min={local(m.now())} onChange={() => typed(false)} onBlur={() => typed(true)} />
        <button type="button" class="ps-btn ink" onClick={() => ui.setLeaving(false)}>
          Done
        </button>
      </div>
      <Show
        when={m.travel() === "sail" && !none()}
        fallback={
          <>
            <div class="ps-slide">
              <LeaveSlider ctx={m.ctx} />
            </div>
            <Show when={m.travel() === "sail"}>
              <p class="ps-cap2" role="status">
                {none()}
              </p>
            </Show>
          </>
        }
      >
        <Squares m={m} />
      </Show>
      <div class="ps-both" classList={{ busy: m.busy() }}>
        <Rows m={m} keys={m.options().some((o) => o.sum.engineSecs !== null) ? SHOWN : PLAIN} />
      </div>
    </div>
  );
}

/** "Now, 07:00", "Tue 16:00" */
export const departText = (m: SheetModel): string => (m.departMs() === null ? `Now, ${clock(m.now())}` : dayClock(m.departMs()!, m.now()));
