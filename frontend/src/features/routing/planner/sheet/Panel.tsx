// The panel along the bottom: how long the route is, Go, the trip to slide
// along, when to leave and which weather. Pulled up, the graphs and both ways.

import Pause from "lucide-solid/icons/pause";
import Play from "lucide-solid/icons/play";
import { createEffect, createMemo, createSignal, For, onCleanup, Show, type Accessor, type JSX } from "solid-js";
import { playTrip } from "../parts/play";
import { WaySlider } from "../parts/WaySlider";
import { KIND, KINDS, type Kind } from "../weather/forecast";
import { Cells, GoButtons, Message } from "./Head";
import { Stepper } from "./bits";
import { figureText, type FigureKey } from "./figures";
import { Graphs } from "./Graphs";
import { columnsFor } from "./layout";
import { departText } from "./Leave";
import type { SheetModel } from "./model";
import { Columns, Rows } from "./Routes";
import { uncheckedText } from "./text";

const SPEED = { step: 0.5, least: 0.5, most: 40 };

const SAIL: readonly FigureKey[] = ["nm", "time", "eta", "kn", "wind", "most", "gust", "wave", "rough", "engine", "tacks", "least"];
const PLAIN: readonly FigureKey[] = ["nm", "time", "eta", "wind", "most", "gust", "wave", "least"];
/** What gives way first where it is narrow. */
const GIVES: readonly FigureKey[] = ["gust", "rough", "wave", "kn", "wind", "tacks", "most", "engine"];
const EVERY: readonly FigureKey[] = ["nm", "time", "eta", "kn", "wind", "most", "gust", "wave", "rough", "cold", "engine", "starts", "tacks", "least"];
const EVERY_PLAIN = EVERY.filter((k) => !["engine", "starts", "tacks", "kn", "rough"].includes(k));

function Speed(p: { m: SheetModel }): JSX.Element {
  const { planner } = p.m;
  return (
    <Stepper
      label="Speed"
      name="Planned speed"
      value={p.m.speedKn().toFixed(1)}
      unit="kn"
      step={(by) => planner.setSpeed(Math.min(SPEED.most, Math.max(SPEED.least, (Math.round(planner.speedKn() / SPEED.step) + by) * SPEED.step)))}
    />
  );
}

function WeatherButton(p: { m: SheetModel }): JSX.Element {
  const { weather } = p.m.ctx;
  const [open, setOpen] = createSignal(false);
  let root!: HTMLDivElement;
  createEffect(() => {
    if (!open()) return;
    const away = (e: Event): void => void (!root.contains(e.target as Node) && setOpen(false));
    const key = (e: KeyboardEvent): void => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopImmediatePropagation();
      setOpen(false);
      root.querySelector("button")?.focus();
    };
    document.addEventListener("pointerdown", away, true);
    document.addEventListener("keydown", key, true);
    onCleanup(() => {
      document.removeEventListener("pointerdown", away, true);
      document.removeEventListener("keydown", key, true);
    });
  });
  createEffect(() => !p.m.planner.open() && setOpen(false));
  const choose = (k: Kind | null): void => {
    weather.setKind(k);
    setOpen(false);
  };
  const value = (): string => {
    const k = weather.kind();
    return k === null ? "Off" : k === "temp" ? "Temp" : KIND[k].name;
  };
  return (
    <div ref={root} class="ps-wx">
      <button type="button" class="ps-big" aria-expanded={open()} aria-haspopup="true" title={weather.none() ?? undefined} onClick={() => setOpen(!open())}>
        <small>Weather</small>
        <span>{value()}</span>
      </button>
      <Show when={open()}>
        <div class="ps-wm" role="group" aria-label="Weather on the chart">
          <For each={[...KINDS, null]}>
            {(k) => (
              <button type="button" aria-pressed={weather.kind() === k} onClick={() => choose(k)}>
                {k ? KIND[k].name : "Off"}
                <small>{k ? KIND[k].unit : ""}</small>
              </button>
            )}
          </For>
          <Show when={weather.none()}>{(why) => <p>Nothing to show: {why()}</p>}</Show>
        </div>
      </Show>
    </div>
  );
}

function PlayButton(p: { m: SheetModel }): JSX.Element {
  const on = p.m.ui.playing;
  return (
    <button type="button" class="ps-play" aria-label={on() ? "Pause" : "Play the trip"} title={`${on() ? "Pause" : "Play the trip"} (Space)`} onClick={() => playTrip(p.m.ctx)}>
      <Show when={on()} fallback={<Play size={20} fill="currentColor" />}>
        <Pause size={20} fill="currentColor" />
      </Show>
    </button>
  );
}

function DepartButton(p: { m: SheetModel }): JSX.Element {
  const m = p.m;
  return (
    <Show when={!m.sailing()}>
      <button type="button" class="ps-big ps-dep" aria-expanded={m.leaving()} onClick={() => m.ui.setLeaving(!m.ui.leaving())}>
        <small>Departure</small>
        <span>{departText(m)}</span>
      </button>
    </Show>
  );
}

/** What has to be known about these numbers. */
function Notes(p: { m: SheetModel }): JSX.Element {
  const m = p.m;
  const { planner } = m;
  const text = createMemo(() => {
    if (m.problem() || !m.planned()) return "";
    const offline = m.offline();
    if (offline) return uncheckedText(offline);
    if (m.travel() !== "sail" || m.busy()) return "";
    if (planner.noWind()) return `Sailing is not possible: ${planner.noWind()}. Shown under engine at ${m.speedKn().toFixed(1)} kn`;
    return planner.asSaved() ? `The line as it was saved, at ${m.speedKn().toFixed(1)} kn` : "";
  });
  return (
    <Show when={text()}>
      <div class="ps-note" role="status">
        <span>{text()}</span>
        <Show when={planner.asSaved() && !planner.noWind() && !m.offline()}>
          <button type="button" onClick={() => planner.replan()}>
            By the wind
          </button>
        </Show>
      </div>
    </Show>
  );
}

function SumLine(p: { m: SheetModel }): JSX.Element {
  const s = p.m.chosen;
  return (
    <div class="ps-sum">
      <Show when={s()} fallback={<span>&nbsp;</span>}>
        {(q) => (
          <>
            <span>{figureText("kn", q(), p.m.now())} average</span>
            <Show when={q().avgWind !== null} fallback={<span>{p.m.ctx.weather.none() ?? "Looking at the wind"}</span>}>
              <span>{figureText("wind", q(), p.m.now())} wind</span>
              <span classList={{ warn: q().tooWindy }}>{figureText("most", q(), p.m.now())} at most</span>
            </Show>
          </>
        )}
      </Show>
    </div>
  );
}

const sails = (m: SheetModel): boolean => m.options().some((o) => o.sum.engineSecs !== null);
/** The figures of the bar along the bottom, for its width. */
const inBar = (m: SheetModel, width: number): readonly FigureKey[] => columnsFor(sails(m) ? SAIL : PLAIN, GIVES, width - 130 - 110 - (m.setSpeed() ? 150 : 0));

export function Panel(p: { m: SheetModel; width: Accessor<number> }): JSX.Element {
  const m = p.m;
  const ready = (): boolean => m.planned() && !m.problem();
  const keys = createMemo(() => inBar(m, p.width()));
  return (
    <>
      <Show
        when={m.phone()}
        fallback={
          <>
            <div class="ps-r1" classList={{ busy: m.busy() }}>
              <Show when={ready()} fallback={<Message m={m} />}>
                <div class="ps-rowsbox">
                  <Rows m={m} keys={keys()} />
                </div>
                <Show when={m.setSpeed()}>
                  <Speed m={m} />
                </Show>
              </Show>
              <GoButtons m={m} main />
            </div>
            <Notes m={m} />
            <Show when={ready()}>
              <div class="ps-r2">
                <PlayButton m={m} />
                <WaySlider ctx={m.ctx} />
                <DepartButton m={m} />
                <WeatherButton m={m} />
              </div>
            </Show>
          </>
        }
      >
        <div class="ps-r1" classList={{ busy: m.busy() }}>
          <Show when={ready()} fallback={<Message m={m} />}>
            <div class="ps-cells">
              <Cells m={m} />
            </div>
          </Show>
          <GoButtons m={m} main />
        </div>
        <Notes m={m} />
        <Show when={ready()}>
          <div class="ps-r2">
            <PlayButton m={m} />
            <WaySlider ctx={m.ctx} />
          </div>
          <div class="ps-r3">
            <Show when={m.setSpeed()}>
              <Speed m={m} />
            </Show>
            <DepartButton m={m} />
            <WeatherButton m={m} />
          </div>
          <SumLine m={m} />
        </Show>
      </Show>
    </>
  );
}

/** What the route could not reckon with; "": nothing. */
function missing(m: SheetModel): string {
  const s = m.chosen();
  if (m.travel() !== "sail" || !s || s.engineSecs === null) return "";
  return [s.roughSecs === null ? "waves" : "", s.currents ? "" : "currents"].filter(Boolean).join(" and ");
}

export function More(p: { m: SheetModel; width: Accessor<number> }): JSX.Element {
  const m = p.m;
  /** All of them on a phone; elsewhere those the bar has no room for. */
  const keys = createMemo(() => {
    const all = sails(m) ? EVERY : EVERY_PLAIN;
    if (m.phone()) return all;
    const bar = inBar(m, p.width());
    return all.filter((k) => !bar.includes(k));
  });
  return (
    <Show when={m.planned() && !m.problem()}>
      <div class="ps-more">
        <Graphs m={m} />
        <Columns m={m} keys={keys()} />
        <Show when={missing(m)}>{(what) => <p class="ps-cap2">Without {what()}: they are not in this forecast. Add them to the area under Weather.</p>}</Show>
      </div>
    </Show>
  );
}
