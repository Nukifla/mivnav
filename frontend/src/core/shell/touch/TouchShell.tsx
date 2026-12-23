// The dashboard for fingers: a shelf of values that is always there, cards
// that pull out of it, and the pages it opens into. Mount it over the chart
// pane, inside ValuesProvider. Only `transform`, `opacity` and `clip-path`
// change while something moves, so the chart below never notices.

import { createEffect, createRenderEffect, createSignal, on, onCleanup, onMount, Show, untrack, type JSX } from "solid-js";
import { useBackDismiss } from "../../chrome/backStack";
import type { ShellCtx } from "../ctx";
import { createMotion, SPRING } from "../motion";
import { BigCard } from "./Big";
import { MenuList } from "./MenuList";
import { Pages } from "./Pages";
import { createPulls } from "./pulls";
import { PullCards } from "./Pulls";
import { AskRemove, Sheets } from "./Sheets";
import { Shelf, ShelfButtons, ShelfEnds } from "./Shelf";
import { createTouch } from "./touch";
import "./touch.css";

export function TouchShell(props: { ctx: ShellCtx }): JSX.Element {
  const ctx = props.ctx;
  const t = createTouch(ctx);
  const pulls = createPulls(t);
  const [menu, setMenu] = createSignal(false);
  let root!: HTMLDivElement;
  let probe!: HTMLDivElement;
  let away!: HTMLDivElement;
  let mover!: HTMLDivElement;
  let grip!: HTMLButtonElement;
  let panel!: HTMLDivElement;

  t.onBegin(() => {
    setMenu(false);
    if (untrack(pulls.anyOut)) pulls.closeAll(true);
    if (untrack(t.edit) === "shelf") t.setEdit("");
  });
  // Opened by the app itself. Before the movement is made, so its values know
  // where to go.
  createRenderEffect(on(ctx.isOpen, () => t.begin(), { defer: true }));
  onCleanup(ctx.open.onRest((v) => v < 0.002 && pulls.restorePins()));

  // Lowest first: Back and Escape close the last one that opened.
  useBackDismiss(ctx.isOpen, () => t.open(false));
  useBackDismiss(() => t.big() !== null, () => t.setBig(null));
  useBackDismiss(pulls.loose, () => pulls.closeAll(false));
  useBackDismiss(() => t.edit() !== "", () => t.setEdit(""));
  useBackDismiss(() => t.sheet() !== null, () => {
    const s = untrack(t.sheet);
    t.setSheet(null);
    if (s?.kind === "shelf") t.open(false);
  });
  useBackDismiss(() => t.ask() !== null, () => t.setAsk(null));
  useBackDismiss(menu, () => setMenu(false));

  // A press on the button that opened the menu closes it as any press outside
  // does; the click that follows must not open it again.
  let closedByPress = false;
  const newPress = (): void => void (closedByPress = false);
  window.addEventListener("pointerdown", newPress, true);
  onCleanup(() => window.removeEventListener("pointerdown", newPress, true));
  createEffect(on(ctx.topUsed, () => pulls.restack(), { defer: true }));
  createEffect(on(ctx.menuAsked, () => !closedByPress && !untrack(ctx.yielded) && setMenu(true), { defer: true }));

  const slide = createMotion(untrack(ctx.yielded) ? 1 : 0, SPRING.sheet);
  onCleanup(() => slide.dispose());

  onMount(() => {
    // The notch and the home bar, as this page got them.
    createEffect(
      on(ctx.size, () => {
        const s = getComputedStyle(probe);
        t.setInsets({ top: parseFloat(s.paddingTop) || 0, right: parseFloat(s.paddingRight) || 0, bottom: parseFloat(s.paddingBottom) || 0, left: parseFloat(s.paddingLeft) || 0 });
      }),
    );
    onCleanup(
      ctx.open.track(mover, (v) => {
        const l = untrack(t.L);
        const at = ((1 - v) * l.span).toFixed(2);
        return { transform: l.phone ? `translate3d(0px, ${at}px, 0)` : `translate3d(${at}px, 0px, 0)` };
      }),
    );
    onCleanup(
      slide.track(away, (v) => {
        const l = untrack(t.L);
        const far = (v * (l.shelf + 90)).toFixed(2);
        return { transform: l.phone ? `translate3d(0px, ${far}px, 0)` : `translate3d(${far}px, 0px, 0)` };
      }),
    );
    createEffect(
      on(
        ctx.yielded,
        (y) => {
          if (y) {
            setMenu(false);
            pulls.closeAll(true);
            if (untrack(ctx.isOpen)) t.open(false);
            t.setEdit("");
          }
          void slide.to(y ? 1 : 0).then(() => !untrack(ctx.yielded) && !untrack(ctx.isOpen) && pulls.restorePins());
        },
        { defer: true },
      ),
    );
    // Another size or another number of values: the same place, new px.
    createEffect(
      on(
        t.L,
        () => {
          const v = ctx.open.moving() ? ctx.open.target() : ctx.open.value();
          if (v > 0) t.begin();
          ctx.open.set(v);
          slide.set(slide.target());
          void ctx.open.to(untrack(ctx.isOpen) ? 1 : 0);
          pulls.relay();
          setMenu(false);
        },
        { defer: true },
      ),
    );
    createEffect(() => {
      void t.L().phone;
      onCleanup(t.bindOpen(grip));
      // The shelf itself, where no value is; and the whole panel while it moves,
      // so it can be caught anywhere.
      onCleanup(
        t.bindOpen(panel, {
          filter: (e) => {
            const at = e.target as Element;
            return ctx.open.moving() ? !at.closest(".ts-head") : !ctx.isOpen() && !at.closest(".ts-val, button");
          },
        }),
      );
    });
    // A press on the chart ends rearranging the shelf.
    const outside = (e: PointerEvent): void => {
      if (untrack(t.edit) === "shelf" && !root.contains(e.target as Node)) t.setEdit("");
    };
    window.addEventListener("pointerdown", outside, true);
    onCleanup(() => window.removeEventListener("pointerdown", outside, true));
    if (!untrack(ctx.isOpen)) pulls.restorePins();
  });

  return (
    <div ref={root} class="ts" data-phone={t.L().phone ? "" : undefined} data-edit={t.edit() || undefined} data-full={(ctx.chrome().shell?.shelf.length ?? 0) >= 7 ? "" : undefined}>
      <div ref={probe} class="ts-probe" />
      <div ref={away} class="ts-fill" inert={ctx.yielded()}>
        <PullCards t={t} pulls={pulls} />
        <Show when={t.L().phone && t.edit() === "shelf"}>
          <div class="ts-fab" style={{ bottom: `${t.L().shelf + 12}px` }}>
            <ShelfButtons t={t} menuOpen={false} onMenu={() => {}} />
          </div>
        </Show>
        <div
          ref={mover}
          class="ts-mover"
          style={{ left: `${t.L().panel.x}px`, top: `${t.L().panel.y}px`, width: `${t.L().panel.w}px`, height: `${t.L().panel.h}px` }}
        >
          <button ref={grip} type="button" class="ts-grip" aria-label={ctx.isOpen() ? "Close dashboard" : "Open dashboard"} aria-expanded={ctx.isOpen()} onClick={() => t.open(!ctx.isOpen())}>
            <i />
          </button>
          <div ref={panel} class="ts-panel" role="region" aria-label="Dashboard">
            <Pages t={t} />
            <Shelf t={t} pulls={pulls} ref={() => {}} />
            <ShelfEnds t={t} menuOpen={menu()} onMenu={() => setMenu((m) => !m)} />
            <BigCard t={t} />
            <Sheets t={t} />
            <AskRemove t={t} />
          </div>
        </div>
      </div>
      <Show when={menu()}>
        <MenuList
          t={t}
          onClose={(byPress) => {
            closedByPress = !!byPress;
            setMenu(false);
          }}
        />
      </Show>
    </div>
  );
}
