// A value's bigger card over the row: passing by with the pointer, or pinned.

import { createEffect, createMemo, createSignal, For, on, onCleanup, onMount, Show, untrack, type Accessor, type JSX } from "solid-js";
import X from "lucide-solid/icons/x";
import { useBackDismiss } from "../../chrome/backStack";
import type { Instrument } from "../../chrome/registry";
import { ValueCard } from "../values";
import { GAP, placeTips, STRIP_H, TIP_H, TIP_W, tipsThatFit } from "./layout";
import { nameOf, useInst, type Ui } from "./ui";

interface Tip {
  id: string;
  /** Where its value is, px in the pane. */
  want: number;
  pinned: boolean;
}

export interface Tips {
  view: (ui: Ui) => JSX.Element;
  pin: Ui["pin"];
  glance: Ui["glance"];
  hasGlance: () => boolean;
  pinned: (id: string) => boolean;
}

export function createTips(o: { root: () => HTMLElement; freeW: Accessor<number> }): Tips {
  const [tips, setTips] = createSignal<readonly Tip[]>([]);
  const pinned = createMemo(() => tips().filter((t) => t.pinned));
  const wantOf = (el: HTMLElement): number => {
    const r = el.getBoundingClientRect();
    return r.left + r.width / 2 - o.root().getBoundingClientRect().left;
  };
  const drop = (id: string): void => void setTips((l) => l.filter((t) => t.id !== id));

  const pin = (id: string, el: HTMLElement): void => {
    if (tips().some((t) => t.id === id && t.pinned)) return drop(id);
    const t: Tip = { id, want: wantOf(el), pinned: true };
    setTips((l) => [...l.filter((x) => x.pinned), t].slice(-tipsThatFit(o.freeW())));
  };
  const glance = (id: string | null, el?: HTMLElement): void => {
    setTips((l) => {
      const kept = l.filter((t) => t.pinned);
      if (!id || !el || kept.some((t) => t.id === id)) return kept.length === l.length ? l : kept;
      return [...kept, { id, want: wantOf(el), pinned: false }];
    });
  };

  createEffect(
    on(o.freeW, (w) => {
      const max = tipsThatFit(w);
      if (untrack(pinned).length > max) setTips((l) => l.filter((t) => t.pinned).slice(-max));
    }, { defer: true }),
  );
  useBackDismiss(() => pinned().length > 0, () => setTips([]));

  const xs = createMemo(() => {
    const list = pinned();
    const at = placeTips(list.map((t) => t.want), o.freeW());
    return new Map(list.map((t, i) => [t.id, at[i]!]));
  });

  function Card(p: { tip: Tip; inst: Instrument; ui: Ui }): JSX.Element {
    let el!: HTMLDivElement;
    const { tip, ui } = p;
    const x = createMemo<number>((prev) =>
      tip.pinned
        ? (xs().get(tip.id) ?? prev)
        : Math.round(Math.max(GAP, Math.min(tip.want - TIP_W / 2, ui.ctx.size().w - TIP_W - GAP))),
      0,
    );
    onMount(() => {
      ui.glider.place(el, untrack(x), 0);
      createEffect(on(x, (to) => ui.glider.to([{ el, x: to, y: 0 }]), { defer: true }));
      onCleanup(() => ui.glider.forget(el));
    });
    return (
      <div
        ref={el}
        class="pc-tip"
        classList={{ "pc-pass": !tip.pinned }}
        style={{ bottom: `${STRIP_H + GAP}px`, width: `${TIP_W}px`, height: `${TIP_H}px` }}
      >
        <div class="pc-tip-in" inert={!tip.pinned || ui.state.editing()}>
          <ValueCard
            inst={p.inst}
            size="L"
            form="pull"
            w={TIP_W}
            h={TIP_H}
            active={() => true}
            chrome={ui.ctx.chrome}
            widgetReg={ui.ctx.widgetReg}
          />
        </div>
        <Show when={tip.pinned}>
          <button type="button" class="pc-i pc-tip-x" title="Close (Esc)" aria-label={`Close ${nameOf(p.inst)}`} onClick={() => drop(tip.id)}>
            <X size={16} aria-hidden="true" />
          </button>
        </Show>
      </div>
    );
  }

  const view = (ui: Ui): JSX.Element => (
    <For each={tips()}>
      {(t) => {
        const inst = useInst(ui.ctx, t.id);
        return <Show when={inst()}>{(i) => <Card tip={t} inst={i()} ui={ui} />}</Show>;
      }}
    </For>
  );
  return { view, pin, glance, hasGlance: () => tips().some((t) => !t.pinned), pinned: (id) => pinned().some((t) => t.id === id) };
}
