import { createEffect, createMemo, createSignal, For, Index, onCleanup, Show, type Component } from "solid-js";
import { emWidth } from "../values/fit";
import { clock, clockText, degrees, lasting, offTrackText, rangeText, speedText } from "./facts";
import type { Geo } from "./layout";
import type { NavMark, RouteNav } from "./types";

/** The off-track scale ends here, nm. */
const SCALE_NM = 0.2;
/** How long "Steer here" waits for its second tap. */
const ASK_MS = 5_000;

export const Cells: Component<{ facts: readonly (readonly [value: string, label: string, warn?: boolean])[]; g: Geo }> = (p) => {
  // Two rows on a phone hold every fact on one line: the longest decide.
  const size = createMemo(() => {
    if (!p.g.two) return undefined;
    const em = p.facts.reduce((s, f) => s + emWidth(f[0], 600, -0.025), 0);
    const room = p.g.w - 28 - (p.facts.length - 1) * 9;
    return `${Math.max(13, Math.min(17, Math.floor((room / em) * 2) / 2))}px`;
  });
  return (
    <div class="nb-cells" style={{ "font-size": size() }} data-n={p.facts.length}>
      <Index each={p.facts}>
        {(f) => (
          <div>
            <b classList={{ warn: f()[2] === true }}>{f()[0]}</b>
            <span>{f()[1]}</span>
          </div>
        )}
      </Index>
    </div>
  );
};

/** One leg still to sail. A tap offers to steer there, a second one does it:
 * changing the course by brushing a list would be far too easy. */
const Leg: Component<{ m: NavMark; src: RouteNav; asked: boolean; ask: (id: string | null) => void; point: (i: number | null) => void; pc: boolean }> = (p) => {
  const on = () => p.src.target() === p.m.index;
  const live = p.src.live;
  return (
    <div class="nb-leg" classList={{ on: on() }} onMouseEnter={() => p.pc && p.point(p.m.index)} onMouseLeave={() => p.point(null)}>
      <button type="button" disabled={on()} title={p.m.name} onClick={() => p.ask(p.asked ? null : p.m.id)}>
        <i />
        <b>{p.m.name}</b>
        <span>{degrees(on() ? (live()?.brgDeg ?? null) : p.m.courseDeg)}</span>
        <span>{rangeText(on() ? live()?.dtwNm : p.m.legNm)}</span>
        <span>{clockText(p.src.etaMs(p.m.index), p.src.now())}</span>
      </button>
      <Show when={p.asked && !on()}>
        <button
          type="button"
          class="go"
          onClick={() => {
            p.ask(null);
            void p.src.startAt(p.m.id);
          }}
        >
          Steer here
        </button>
      </Show>
    </div>
  );
};

export const RouteDetail: Component<{ src: RouteNav; g: Geo; point: (i: number | null) => void }> = (p) => {
  const live = () => p.src.live();
  const ahead = createMemo(() => p.src.marks().slice(Math.max(0, p.src.target())));
  const [asked, setAsked] = createSignal<string | null>(null);
  createEffect(() => {
    if (asked() === null) return;
    const t = setTimeout(() => setAsked(null), ASK_MS);
    onCleanup(() => clearTimeout(t));
  });
  onCleanup(() => p.point(null));
  /** Another day needs a wider column. */
  const days = createMemo(() => {
    const now = p.src.now();
    const last = ahead().at(-1);
    return !!last && clock(p.src.etaMs(last.index), now).day !== "";
  });
  const beside = () => {
    const x = live()?.xte;
    return x ? Math.min(1, x.nm / SCALE_NM) * (x.side === "R" ? 1 : -1) : null;
  };
  return (
    <>
      <div class="nb-facts">
        <Cells
          g={p.g}
          facts={[
            [rangeText(live()?.dtgNm), "distance left"],
            [lasting(live()?.ttwSec), "to mark"],
            [degrees(live()?.brgDeg ?? null), "bearing"],
            [offTrackText(live()?.xte), "off track", p.src.offTrack()],
            [speedText(live()?.sogKn ?? null), "speed"],
          ]}
        />
        <Show when={beside() !== null} fallback={<div class="nb-dev" />}>
          {/* The boat against the line. Percentages: no size to measure. */}
          <div class="nb-dev" classList={{ warn: p.src.offTrack() }}>
            <div style={{ transform: `translateX(${(beside()! * 50).toFixed(1)}%)` }}>
              <i />
            </div>
          </div>
        </Show>
      </div>
      <div class="nb-legs" classList={{ days: days() }}>
        <For each={ahead()}>
          {(m) => <Leg m={m} src={p.src} pc={p.g.pc} asked={asked() === m.id} ask={setAsked} point={p.point} />}
        </For>
      </div>
    </>
  );
};

export const RouteButtons: Component<{ src: RouteNav; hide: () => void }> = (p) => {
  const [busy, setBusy] = createSignal(false);
  const run = (f: () => Promise<unknown>) => () => {
    if (busy()) return;
    setBusy(true);
    void f()
      .catch((e) => console.error("route bar:", e))
      .finally(() => setBusy(false));
  };
  return (
    <div class="nb-buttons" classList={{ five: !!p.src.edit?.() }}>
      <button type="button" disabled={p.src.target() <= 0} aria-busy={busy()} onClick={run(p.src.previous)}>
        Previous
      </button>
      <button type="button" disabled={p.src.target() >= p.src.marks().length - 1} aria-busy={busy()} onClick={run(p.src.next)}>
        Next
      </button>
      <button type="button" aria-busy={busy()} onClick={run(p.src.stop)}>
        Stop
      </button>
      <Show when={p.src.edit?.()}>
        {(edit) => (
          <button
            type="button"
            onClick={() => {
              p.hide();
              edit()();
            }}
          >
            Edit route
          </button>
        )}
      </Show>
      <button type="button" class="end" onClick={() => p.hide()}>
        Hide
      </button>
    </div>
  );
};
