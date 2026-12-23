// A card tapped on its page, shown large over it: the same card the shelf
// pulls out. It grows from the card and goes back into it.

import X from "lucide-solid/icons/x";
import { createEffect, createSignal, on, onCleanup, Show, untrack, type Component } from "solid-js";
import { createMotion } from "../motion";
import { ValueCard } from "../values";
import { bigBox } from "./layout";
import { ramp, type Big, type Touch } from "./touch";

export const BigCard: Component<{ t: Touch }> = (p) => {
  const { t } = p;
  const m = createMotion(0, { stiffness: 340, damping: 35 });
  onCleanup(() => m.dispose());
  // What is drawn: it stays until it is back in its card.
  const [shown, setShown] = createSignal<Big | null>(null);
  // Its controls wait until it stands still: the second tap of a double tap
  // must not land on a pilot button that just came up under the finger.
  const [ready, setReady] = createSignal(false);
  createEffect(
    on(t.big, (b) => {
      setReady(false);
      if (b) setShown(b);
      else if (!untrack(shown)) return;
      void m.to(b ? 1 : 0).then(() => {
        if (untrack(t.big) !== b || m.value() !== (b ? 1 : 0)) return;
        if (b) setReady(true);
        else setShown(null);
      });
    }),
  );

  const Card: Component<{ b: Big }> = (q) => {
    const { b } = q;
    const inst = t.inst(b.id);
    const l = untrack(t.L);
    const box = bigBox(l, b, !!untrack(inst)?.graphics?.body);
    let close!: HTMLButtonElement;
    createEffect(() => !inst() && t.setBig(null));
    createEffect(() => ready() && close.focus({ preventScroll: true }));
    onCleanup(() => {
      if (document.activeElement === document.body) b.el.focus({ preventScroll: true });
    });
    return (
      <div class="ts-big" classList={{ "ts-going": t.big() !== b }}>
        <i ref={(el) => onCleanup(m.track(el, (v) => ({ opacity: ramp(0, 1, v) })))} onClick={() => t.setBig(null)} />
        <section
          ref={(el) =>
            onCleanup(
              m.track(el, (v) => {
                const k = b.w / box.w;
                return {
                  transform: `translate(${((1 - v) * (b.x - box.x)).toFixed(2)}px, ${((1 - v) * (b.y - box.y)).toFixed(2)}px) scale(${(k + (1 - k) * v).toFixed(4)})`,
                  opacity: ramp(0, 0.35, v),
                };
              }),
            )
          }
          role="dialog"
          aria-label={t.nameOf(b.id)}
          inert={!ready()}
          style={{ left: `${box.x}px`, top: `${box.y}px`, width: `${box.w}px`, height: `${box.h}px` }}
        >
          <Show when={inst()}>
            {(i) => <ValueCard inst={i()} size="L" form="pull" w={box.w} h={box.h} active={() => t.big() === b} chrome={t.chrome} widgetReg={t.ctx.widgetReg} />}
          </Show>
          <div class="ts-pull-b">
            <button ref={close} type="button" class="ts-ib" aria-label="Close this card" onClick={() => t.setBig(null)}>
              <X size={21} />
            </button>
          </div>
        </section>
      </div>
    );
  };
  return (
    <Show when={shown()} keyed>
      {(b) => <Card b={b} />}
    </Show>
  );
};
