// The cards pulled off the shelf. See ./pulls.ts.

import Pin from "lucide-solid/icons/pin";
import X from "lucide-solid/icons/x";
import { createEffect, For, onCleanup, onMount, Show, type Component } from "solid-js";
import { bindDrag } from "../motion";
import { ValueCard } from "../values";
import type { Pull, Pulls } from "./pulls";
import type { Touch } from "./touch";

const Card: Component<{ t: Touch; pulls: Pulls; o: Pull }> = (p) => {
  const { t, pulls, o } = p;
  const inst = t.inst(o.id);
  let outer!: HTMLDivElement;
  let inner!: HTMLElement;
  onMount(() => {
    onCleanup(o.y.track(outer, (v) => ({ transform: `translateY(${v.toFixed(2)}px)` })));
    onCleanup(o.t.track(inner, (v) => pulls.style(o, v)));
    createEffect(() => {
      let from = 0;
      onCleanup(
        bindDrag(inner, {
          axis: t.L().phone ? "y" : "x",
          moving: () => o.t.moving(),
          onStart: () => (from = pulls.drag.start(o)),
          onMove: (d) => pulls.drag.move(o, from, d.dx, d.dy),
          onEnd: (d) => pulls.drag.end(o, d.vx, d.vy),
        }),
      );
    });
  });
  const box = () => (pulls.rev(), { x: o.x, w: o.w });
  return (
    <div ref={outer} class="ts-pull" style={{ left: `${box().x}px`, width: `${box().w}px`, height: `${o.h}px` }}>
      <section ref={inner} aria-label={t.nameOf(o.id)} inert={!o.want()}>
        <Show when={inst()}>
          {(i) => <ValueCard inst={i()} size="L" form="pull" w={box().w} h={o.h} active={() => true} chrome={t.chrome} widgetReg={t.ctx.widgetReg} />}
        </Show>
        <div class="ts-pull-b">
          <button type="button" class="ts-ib" classList={{ "ts-ink": o.pin() }} aria-label="Keep this card open" aria-pressed={o.pin()} onClick={() => pulls.togglePin(o)}>
            <Pin size={21} fill={o.pin() ? "currentColor" : "none"} />
          </button>
          <button type="button" class="ts-ib" aria-label="Close this card" onClick={() => pulls.settle(o, false)}>
            <X size={21} />
          </button>
        </div>
      </section>
    </div>
  );
};

export const PullCards: Component<{ t: Touch; pulls: Pulls }> = (p) => (
  <div class="ts-pulls">
    <For each={p.pulls.list()}>{(o) => <Card t={p.t} pulls={p.pulls} o={o} />}</For>
  </div>
);
