// The bars' two layers. The route lies with the rest of the shell; the alarms
// lie over everything. One motion carries both (./bars.ts).

import { createSignal, For, Show, type Component } from "solid-js";
import { AlarmBar } from "../alarm/AlarmBar";
import type { Alarms } from "../alarm/useAlarms";
import { NavBar, TopLine } from "../nav/NavBar";
import type { Bars } from "./bars";
import "./bars.css";

const [lit, setLit] = createSignal<number | null>(null);

const Line: Component<{ bars: Bars }> = (p) => (
  <Show when={p.bars.nav()}>
    {(s) => <TopLine src={s()} left={p.bars.room().left} width={p.bars.room().width} over={p.bars.room().over} pc={!p.bars.coarse()} lit={lit()} />}
  </Show>
);

export const NavLayer: Component<{ bars: Bars }> = (p) => (
  <div class="tb-layer">
    <Show when={p.bars.nav()}>{(s) => <NavBar bars={p.bars} src={s()} point={setLit} />}</Show>
    <Line bars={p.bars} />
  </div>
);

export const AlarmLayer: Component<{ bars: Bars; alarms: Alarms }> = (p) => (
  <div class="tb-layer alarms">
    <div class="ac-spoken" role="alert" aria-live="assertive">
      {p.alarms.spoken()}
    </div>
    <For each={p.bars.alarms()}>{(r) => <AlarmBar bars={p.bars} row={r} />}</For>
    {/* The route's line stays on top of the alarms too. */}
    <Show when={p.bars.alarms().length > 0}>
      <Line bars={p.bars} />
    </Show>
  </div>
);
