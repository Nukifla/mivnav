// Both ways of the trip beside each other: as rows where there is room, as
// columns in a phone's panel. A tap on one chooses it.

import { For, Show, type JSX } from "solid-js";
import { FIGURES, figureText, type FigureKey } from "./figures";
import type { Option, SheetModel } from "./model";
import { depthText } from "./text";

function Name(p: { m: SheetModel; o: Option }): JSX.Element {
  const hot = (over: boolean): void => {
    const { pick, on } = p.o;
    if (p.m.pc()) p.m.ui.setHot(over && pick && !on ? pick : null);
  };
  return (
    <Show when={p.o.pick} fallback={<span class="ps-rn on only">{p.o.name}</span>}>
      <button type="button" class="ps-rn" classList={{ on: p.o.on }} aria-pressed={p.o.on} title={p.o.on ? undefined : "Go this way"} onMouseEnter={() => hot(true)} onMouseLeave={() => hot(false)}>
        <span>{p.o.name}</span>
      </button>
    </Show>
  );
}

/** Measured along the chosen way only. */
export function Least(p: { m: SheetModel }): JSX.Element {
  const { m } = p;
  const on = (): boolean => !!m.least() && m.ui.spot()?.at === m.least()!.at;
  return (
    <Show when={!m.problem() && m.least()} fallback="–">
      {(l) => (
        <button type="button" class="ps-least" aria-pressed={on()} title="Show where" onClick={(e) => (e.stopPropagation(), m.ui.setSpot(on() ? null : { at: l().at, text: `${depthText(l().m)} m` }))}>
          {depthText(l().m)} m
        </button>
      )}
    </Show>
  );
}

function Value(p: { m: SheetModel; o: Option; k: FigureKey }): JSX.Element {
  return (
    <Show when={p.k === "least"} fallback={figureText(p.k as Exclude<FigureKey, "least">, p.o.sum, p.m.now())}>
      <Show when={p.o.on} fallback="–">
        <Least m={p.m} />
      </Show>
    </Show>
  );
}
const warns = (k: FigureKey, o: Option): boolean => (k === "most" && o.sum.tooWindy) || (k === "wave" && o.sum.tooHigh);

const choose = (m: SheetModel, o: Option): void => {
  m.ui.setHot(null);
  if (o.pick && !o.on) m.planner.chooseWay(o.pick.leg, o.pick.way);
};

export function Rows(p: { m: SheetModel; keys: readonly FigureKey[] }): JSX.Element {
  const m = p.m;
  return (
    <table class="ps-rows">
      <thead>
        <tr>
          <td />
          <For each={p.keys}>{(k) => <th scope="col">{FIGURES[k].short}</th>}</For>
        </tr>
      </thead>
      <tbody>
        <For each={m.options()}>
          {(o) => (
            <tr classList={{ on: o.on, two: !!o.pick }} onClick={() => choose(m, o)}>
              <th scope="row">
                <Name m={m} o={o} />
              </th>
              <For each={p.keys}>
                {(k) => (
                  <td classList={{ warn: warns(k, o), first: k === "nm" }}>
                    <Value m={m} o={o} k={k} />
                  </td>
                )}
              </For>
            </tr>
          )}
        </For>
      </tbody>
    </table>
  );
}

export function Columns(p: { m: SheetModel; keys: readonly FigureKey[] }): JSX.Element {
  const m = p.m;
  return (
    <table class="ps-columns">
      <Show when={m.options().length > 1}>
        <thead>
          <tr>
            <td />
            <For each={m.options()}>
              {(o) => (
                <th scope="col" onClick={() => choose(m, o)}>
                  <Name m={m} o={o} />
                </th>
              )}
            </For>
          </tr>
        </thead>
      </Show>
      <tbody>
        <For each={p.keys}>
          {(k) => (
            <tr>
              <th scope="row">{FIGURES[k].name}</th>
              <For each={m.options()}>
                {(o) => (
                  <td classList={{ on: o.on, warn: warns(k, o) }} onClick={() => choose(m, o)}>
                    <Value m={m} o={o} k={k} />
                  </td>
                )}
              </For>
            </tr>
          )}
        </For>
      </tbody>
    </table>
  );
}
