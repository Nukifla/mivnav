// The line along the top edge: solid behind the boat, a notch for every mark.
// At anchor it is the swing circle instead: how much of the limit is used, and
// a notch at the furthest. Always as wide as the chart that can be seen.

import { createMemo, createSignal, For, Show, type Component } from "solid-js";
import { clockText, notches } from "./facts";
import { furthestShare, lineShare } from "./head";
import type { NavMark, NavSource } from "./types";

export const NavLine: Component<{
  src: NavSource;
  w: number;
  pc: boolean;
  /** Mark pointed at in the list. */
  lit: number | null;
}> = (p) => {
  const [hot, setHot] = createSignal<number | null>(null);
  const share = createMemo(() => lineShare(p.src));
  const most = createMemo(() => furthestShare(p.src));
  const marks = createMemo<readonly NavMark[]>(() => (p.src.kind === "route" ? notches(p.src.marks(), p.w, p.src.target()) : []));
  const target = () => (p.src.kind === "route" ? p.src.target() : -1);
  const says = (m: NavMark): string => {
    if (p.src.kind !== "route") return "";
    if (m.index < target()) return "passed";
    if (p.src.stale()) return "no position";
    return clockText(p.src.etaMs(m.index), p.src.now());
  };
  const tip = () => marks().find((m) => m.index === hot());

  // One stop for the Tab key; the arrows go from mark to mark.
  let line!: HTMLDivElement;
  const onKey = (e: KeyboardEvent, i: number) => {
    const to = e.key === "ArrowRight" ? i + 1 : e.key === "ArrowLeft" ? i - 1 : -1;
    const el = line.querySelectorAll<HTMLElement>("[data-mark]")[to];
    if (!el) return;
    e.preventDefault();
    el.focus();
  };

  return (
    <div
      ref={line}
      class="nb-line"
      classList={{ old: p.src.stale() !== null, over: p.src.kind === "anchor" && p.src.dragging() }}
      data-pc={p.pc ? "" : undefined}
    >
      <i style={{ transform: `scaleX(${(share() ?? 0).toFixed(4)})` }} />
      <For each={marks()}>
        {(m, i) => (
          <s
            data-mark={m.index}
            classList={{ past: m.index < target(), lit: p.pc && (hot() === m.index || p.lit === m.index) }}
            style={{ left: `${(m.at * 100).toFixed(3)}%` }}
            role="img"
            aria-label={p.pc ? `${m.name}, ${says(m)}` : m.name}
            tabindex={p.pc ? ((hot() ?? marks()[0]?.index) === m.index ? 0 : -1) : undefined}
            onMouseEnter={() => p.pc && setHot(m.index)}
            onMouseLeave={() => setHot(null)}
            onFocus={() => p.pc && setHot(m.index)}
            onBlur={() => setHot(null)}
            onKeyDown={(e) => onKey(e, i())}
          />
        )}
      </For>
      <Show when={most() !== null}>
        <s class="most" style={{ left: `${(most()! * 100).toFixed(2)}%` }} />
      </Show>
      <Show when={share() !== null}>
        <svg width="18" height="12" viewBox="0 0 18 12" aria-hidden="true" style={{ transform: `translateX(${Math.min(p.w - 18, Math.max(0, share()! * p.w - 10)).toFixed(1)}px)` }}>
          <path d="M1 1.5h8.5Q14 3 17 6q-3 3-7.5 4.5H1z" />
        </svg>
      </Show>
      <Show when={tip()}>
        {(m) => {
          // Kept inside by its own width, which CSS knows and we need not read.
          const at = () => `${(m().at * 100).toFixed(3)}%`;
          return (
            <div class="nb-tip" style={{ left: at(), transform: `translateX(-${at()})` }}>
              <b>{m().name}</b> {says(m())}
            </div>
          );
        }}
      </Show>
    </div>
  );
};
