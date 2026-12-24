import { createEffect, createSignal, onCleanup, onMount, Show, type Component } from "solid-js";
import { longPress, whenCalm } from "../motion";
import { clockText, depthText, metres, shiftText, windText } from "./facts";
import type { Geo } from "./layout";
import { plotPaths, type Plot } from "./plot";
import { Cells } from "./RouteDetail";
import type { AnchorNav } from "./types";

/** Raising takes the guard away: a finger holds this long, a mouse or a key
 * confirms within the other. */
const HOLD_MS = 900;
const SURE_MS = 5_000;

const DragPlot: Component<{ src: AnchorNav; w: number; h: number }> = (p) => {
  const [plot, setPlot] = createSignal<Plot>({ line: "", area: "", limitY: null, empty: true });
  createEffect(() => {
    const { stepS, samples } = p.src.history();
    const limitM = p.src.limitM();
    const { w, h } = p;
    const n = Math.round(3600 / stepS);
    // Hundreds of points: never in the middle of a movement.
    onCleanup(whenCalm(() => setPlot(plotPaths(samples, { w, h, n, limitM }))));
  });
  return (
    <div class="nb-plot" classList={{ over: p.src.dragging() }}>
      <svg width={p.w} height={p.h} role="img" aria-label="Distance from the anchor over the last hour">
        <path class="area" d={plot().area} />
        <path class="line" d={plot().line} />
        <Show when={plot().limitY !== null}>
          <path class="limit" d={`M0 ${plot().limitY}H${p.w}`} />
        </Show>
      </svg>
      <Show when={plot().limitY !== null}>
        <b style={{ top: `${plot().limitY! + 3}px` }}>{Math.round(p.src.limitM() ?? 0)} m</b>
      </Show>
      <span>{plot().empty ? "Distance, last hour: nothing recorded yet" : "Distance, last hour"}</span>
    </div>
  );
};

/** On the depth alone: bow height and tide are not known here. */
const chain = (depth: number | null, scope: number) => metres(depth === null ? null : depth * scope);

export const AnchorDetail: Component<{ src: AnchorNav; g: Geo }> = (p) => (
  <>
    <div class="nb-facts">
      <Cells
        g={p.g}
        facts={
          p.src.dropping()
            ? [
                [depthText(p.src.depthM()), "depth"],
                [chain(p.src.depthM(), 5), "chain 5:1"],
                [chain(p.src.depthM(), 7), "chain 7:1"],
                [clockText(p.src.droppedMs(), p.src.now()), "dropped"],
              ]
            : [
                [windText(p.src.mostWindMs()), "most wind"],
                [depthText(p.src.leastDepthM()), "least depth"],
                [shiftText(p.src.windShiftDeg()), "wind shift"],
                [clockText(p.src.droppedMs(), p.src.now()), "dropped"],
              ]
        }
      />
    </div>
    <DragPlot
      src={p.src}
      w={Math.round(p.g.two ? p.g.w - 32 : p.g.w * 0.54 - 20)}
      h={p.g.two ? 128 : p.g.pc ? 108 : 128}
    />
  </>
);

const Raise: Component<{ src: AnchorNav; pc: boolean }> = (p) => {
  let el!: HTMLButtonElement;
  const [holding, setHolding] = createSignal(false);
  const [sure, setSure] = createSignal(false);
  let t: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(t));
  const touch = () => !p.pc;
  const release = () => setHolding(false);
  onMount(() => {
    onCleanup(
      longPress(el, HOLD_MS, () => {
        if (!holding()) return;
        release();
        p.src.raise();
      }),
    );
    // A drag that starts here takes the pointer: then nothing is being held.
    const ends = ["pointerup", "pointercancel", "pointerleave", "lostpointercapture"] as const;
    for (const e of ends) el.addEventListener(e, release);
  });
  const confirm = () => {
    clearTimeout(t);
    if (sure()) {
      setSure(false);
      p.src.raise();
      return;
    }
    setSure(true);
    t = setTimeout(() => setSure(false), SURE_MS);
  };
  return (
    <button
      ref={el}
      type="button"
      class="end hold"
      classList={{ sure: sure(), holding: holding() }}
      disabled={!p.src.ready()}
      onPointerDown={(e) => touch() && e.button === 0 && p.src.ready() && setHolding(true)}
      // detail 0: Enter, Space or a screen reader, which can't hold.
      onClick={(e) => (p.pc || e.detail === 0) && confirm()}
    >
      <span>{sure() ? "Confirm raise" : p.pc ? "Raise anchor" : holding() ? "Keep holding" : "Hold to raise"}</span>
    </button>
  );
};

export const AnchorButtons: Component<{ src: AnchorNav; g: Geo; fold: () => void }> = (p) => {
  const here = () => {
    const m = p.src.hereM();
    const at = m === null ? "—" : `${m} m`;
    if (!p.src.dropping()) return `Set to ${at}`;
    return `Set alarm, ${at}`;
  };
  // "Set to 28 m" measures from where we are, so an old position won't do.
  const measured = () => p.src.ready() && p.src.stale() === null && p.src.hereM() !== null;
  return (
    <div class="nb-buttons anchor">
      <button type="button" aria-label="Alarm 5 metres closer" disabled={!p.src.ready()} onClick={() => p.src.step(-5)}>
        −5 m
      </button>
      <button type="button" aria-label="Alarm 5 metres further" disabled={!p.src.ready()} onClick={() => p.src.step(5)}>
        +5 m
      </button>
      <button type="button" classList={{ main: p.src.dropping() }} disabled={!measured()} onClick={() => p.src.setHere()}>
        {here()}
      </button>
      <button
        type="button"
        aria-label="Move the anchor on the chart"
        disabled={!p.src.ready()}
        onClick={() => {
          p.fold();
          p.src.move();
        }}
      >
        {p.g.two ? "Move on chart" : "Move"}
      </button>
      <Raise src={p.src} pc={p.g.pc} />
      <Show when={p.src.message()}>
        {(m) => (
          <div class="nb-note" data-tone={m().tone} role="alert">
            <span>{m().text}</span>
            <button type="button" aria-label="Close message" onClick={() => p.src.dismissMessage()}>
              OK
            </button>
          </div>
        )}
      </Show>
    </div>
  );
};
