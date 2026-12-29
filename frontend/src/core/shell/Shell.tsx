// The new dashboard, laid over the chart pane: shelf or strip, dashboard, the
// bar at the top and the alarms. This file only places them against each other
// and tells the chart what they cover; each part does its own work.

import { createEffect, createMemo, createSignal, on, onCleanup, onMount, Show, untrack, type Accessor, type Component } from "solid-js";
import type { Command } from "../chrome/command";
import type { GeoPoint } from "../chrome/geo";
import { useAlarms, type AlarmLook } from "./alarm";
import { AlarmLayer, createBars, NAV, NavLayer } from "./bars";
import { cover, setAlarmsLow, setCover, trackCover, type Cover } from "./geometry";
import type { NavSource, ShellRect } from "./nav";
import { pcLayout, pcPanelWidth, PcShell } from "./pc";
import type { ShellState } from "./state";
import { TouchShell } from "./touch";
import { isPhoneShape, NO_INSETS, touchCover, touchLayout, type Insets } from "./touch/layout";
import { ValuesProvider, type ValueEnv } from "./values";

export interface ShellProps {
  state: ShellState;
  env: ValueEnv;
  /** Most important first: the anchor, then the route. */
  nav: readonly NavSource[];
  looks: Readonly<Record<string, AlarmLook>>;
  pointer?: Accessor<GeoPoint | null>;
  commands?: Accessor<readonly Command[]>;
}

/** The screen's own edges (notch, home bar), read when the pane changes size. */
function readInsets(probe: HTMLElement): Insets {
  const s = getComputedStyle(probe);
  const px = (v: string) => parseFloat(v) || 0;
  return { top: px(s.paddingTop), right: px(s.paddingRight), bottom: px(s.paddingBottom), left: px(s.paddingLeft) };
}

/** What the dashboard covers with it open and closed. */
export function restingCovers(o: {
  size: { w: number; h: number };
  coarse: boolean;
  shelf: number;
  insets: Insets;
  panelW: number;
  yielded: boolean;
}): { phone: boolean; closed: Partial<Cover>; tucked: Partial<Cover>; open: Partial<Cover> } {
  const phone = isPhoneShape(o.size.w, o.size.h);
  if (!o.coarse && !phone) {
    const l = pcLayout(o.size, o.panelW);
    const strip = o.yielded ? 0 : l.strip.h;
    return { phone, closed: { bottom: strip }, tucked: { bottom: strip }, open: { bottom: strip, right: l.panel.w } };
  }
  const l = touchLayout(o.size, o.shelf, o.insets);
  return {
    phone,
    closed: o.yielded ? {} : touchCover(l, false),
    tucked: o.yielded ? {} : touchCover(l, false, true),
    open: touchCover(l, true),
  };
}

export const Shell: Component<ShellProps> = (p) => {
  const { ctx, setSize } = p.state;
  let root!: HTMLDivElement;
  let probe!: HTMLDivElement;
  const [insets, setInsets] = createSignal<Insets>(NO_INSETS);

  onMount(() => {
    const measure = () => {
      setInsets(readInsets(probe));
      setSize({ w: root.clientWidth, h: root.clientHeight });
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(root);
    onCleanup(() => ro.disconnect());
  });

  const coarse = () => ctx.chrome().pointerCoarse;
  const phone = createMemo(() => isPhoneShape(ctx.size().w, ctx.size().h));
  const touch = () => coarse() || phone();
  const covers = createMemo(() =>
    restingCovers({
      size: ctx.size(),
      coarse: coarse(),
      shelf: ctx.chrome().shell?.shelf.length ?? 0,
      insets: insets(),
      panelW: pcPanelWidth(),
      yielded: ctx.yielded(),
    }),
  );

  const shut = () => (ctx.tucked() ? covers().tucked : covers().closed);
  createEffect(() => {
    if (ctx.size().w === 0) return;
    // A phone's shelf never moves the chart: to the camera it is always the card.
    setCover("dashboard", ctx.isOpen() ? covers().open : shut(), covers().phone ? covers().closed : undefined);
  });
  onCleanup(() => setCover("dashboard", null));
  // The map's buttons slide in step with the panel.
  onCleanup(
    trackCover("dashboard", ctx.open, (v) => {
      const c = untrack(covers);
      const low = untrack(ctx.low);
      // Down to the tab the shelf gives less than the finger travels.
      const [to, k] = v < 0 ? [c.tucked, low < 0 ? Math.min(1, v / low) : 0] : [c.open, v];
      const mix = (e: keyof Cover) => (c.closed[e] ?? 0) + ((to[e] ?? 0) - (c.closed[e] ?? 0)) * k;
      return { right: mix("right"), bottom: mix("bottom") };
    }),
  );

  // On a phone the open dashboard leaves a strip of chart: the bar stays as it
  // was, on top, rather than being squeezed into it.
  const rect = createMemo((): ShellRect => {
    const { w, h } = ctx.size();
    const c = ctx.isOpen() && !covers().phone ? covers().open : shut();
    const i = insets();
    const left = Math.max(i.left, cover().left); // a list docked at the left
    return {
      left,
      top: i.top,
      width: Math.max(0, w - left - (c.right ?? i.right)),
      height: Math.max(0, h - i.top - (c.bottom ?? i.bottom)),
    };
  }, undefined, { equals: (a, b) => a.left === b.left && a.top === b.top && a.width === b.width && a.height === b.height });

  const alarms = useAlarms({ reg: ctx.reg, looks: p.looks });
  const measured = () => ctx.size().w > 0;
  const bars = createBars({
    sources: () => p.nav,
    alarms,
    // The alarms are there even before the pane has been measured.
    rect: () => (measured() ? rect() : { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight }),
    coarse: touch,
    phone,
    // On a phone the open dashboard needs all but the line itself.
    most: () => (phone() && ctx.isOpen() ? 0 : 2),
    ready: measured,
  });

  createEffect(on(ctx.barAsked, () => bars.set(NAV, 2), { defer: true }));
  createEffect(on(ctx.foldAsked, () => bars.fold(), { defer: true }));
  createEffect(() => p.state.setTopUsed(bars.low() + (measured() ? insets().top : 0)));
  createEffect(() => setAlarmsLow(bars.alarms().length > 0 ? bars.low() + (measured() ? insets().top : 0) : 0));
  onCleanup(() => {
    p.state.setTopUsed(0);
    setAlarmsLow(0);
  });

  return (
    <ValuesProvider value={p.env}>
      {/* Above the chart's own buttons and cards, below the sheets that open
          over everything (SHEET_Z.info and up). */}
      <div ref={root} class="pointer-events-none absolute inset-0 z-30 overflow-hidden">
        <div
          ref={probe}
          aria-hidden="true"
          class="invisible absolute pt-[env(safe-area-inset-top)] pr-[env(safe-area-inset-right)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)]"
        />
        <Show when={ctx.size().w > 0}>
          <Show when={touch()} fallback={<PcShell ctx={ctx} pointer={p.pointer} commands={p.commands} />}>
            <TouchShell ctx={ctx} />
          </Show>
          <NavLayer bars={bars} />
        </Show>
      </div>
      {/* Its own layer, last: nothing may cover an alarm. */}
      <AlarmLayer bars={bars} alarms={alarms} />
    </ValuesProvider>
  );
};

export default Shell;
