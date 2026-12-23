// The dashboard for fingers: a shelf of values that is always there, cards
// that pull out of it, and the pages it opens into. Mount it over the chart
// pane, inside ValuesProvider. Only `transform`, `opacity` and `clip-path`
// change while something moves, so the chart below never notices.

import { createEffect, createRenderEffect, createSignal, on, onCleanup, onMount, Show, untrack, type JSX } from "solid-js";
import { useBackDismiss } from "../../chrome/backStack";
import type { ShellCtx } from "../ctx";
import { createMotion, SPRING } from "../motion";
import { ROUND, showGrip } from "../nav/layout";
import { BigCard } from "./Big";
import { MenuList } from "./MenuList";
import { Pages } from "./Pages";
import { createPulls } from "./pulls";
import { PullCards } from "./Pulls";
import { AskRemove, Sheets } from "./Sheets";
import { Shelf, ShelfButtons, ShelfEnds } from "./Shelf";
import { barEdge, barGrown, type Stop } from "./bar";
import { BarEnds, BarShade, bindOutline, createBar, follow } from "./shelfBar";
import { createTouch } from "./touch";
import "./touch.css";

export function TouchShell(props: { ctx: ShellCtx }): JSX.Element {
  const ctx = props.ctx;
  const t = createTouch(ctx);
  const pulls = createPulls(t);
  const bar = createBar(t);
  const [menu, setMenu] = createSignal(false);
  let root!: HTMLDivElement;
  let probe!: HTMLDivElement;
  let away!: HTMLDivElement;
  let mover!: HTMLDivElement;
  let grip!: HTMLButtonElement;
  let handle!: HTMLElement;
  let cut!: HTMLDivElement;
  let panel!: HTMLDivElement;
  let body!: HTMLDivElement;

  t.onBegin(() => {
    setMenu(false);
    if (untrack(pulls.anyOut)) pulls.closeAll(true);
    if (untrack(t.edit) === "shelf") t.setEdit("");
  });
  // Opened by the app itself. Before the movement is made, so its values know
  // where to go.
  createRenderEffect(on(ctx.isOpen, () => t.begin(), { defer: true }));
  const card = (): boolean => !untrack(ctx.isOpen) && !untrack(ctx.tucked);
  onCleanup(ctx.open.onRest((v) => v < 0.002 && card() && pulls.restorePins()));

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
        const at = (l.phone ? l.panel.h - barEdge(l, v) : (1 - v) * l.span).toFixed(2);
        return { transform: l.phone ? `translate3d(0px, ${at}px, 0)` : `translate3d(${at}px, 0px, 0)` };
      }),
    );
    bindOutline(t, bar, { left: cut, right: panel, body });
    // Only the card has a handle, the tab has not.
    follow(t, [[handle, (v) => ({ opacity: showGrip(barGrown(untrack(t.L), v)) })]]);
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
          void slide.to(y ? 1 : 0).then(() => !untrack(ctx.yielded) && card() && pulls.restorePins());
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
          void ctx.open.to(untrack(ctx.isOpen) ? 1 : untrack(ctx.shut));
          pulls.relay();
          setMenu(false);
        },
        { defer: true },
      ),
    );
    createEffect(() => {
      void t.L().phone;
      onCleanup(t.bindOpen(grip, { tap: press }));
      // The shelf itself, where no value is; and the whole panel while it moves,
      // so it can be caught anywhere.
      onCleanup(
        t.bindOpen(panel, {
          // On its way down to the tab: a tap brings it back, as on the tab.
          tap: () => tab() && press(),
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
    if (card()) pulls.restorePins();
  });
  const tab = (): boolean => ctx.tucked() && !ctx.isOpen();
  const press = (): void => (tab() ? t.go(1) : t.open(!ctx.isOpen()));
  const onKey = (e: KeyboardEvent): void => {
    if (t.L().low >= 0) return;
    const now = ctx.isOpen() ? 2 : ctx.tucked() ? 0 : 1;
    const to = e.key === "ArrowUp" ? now + 1 : e.key === "ArrowDown" ? now - 1 : -1;
    if (to < 0 || to > 2) return;
    e.preventDefault();
    t.go(to as Stop);
  };

  return (
    <div ref={root} class="ts" data-phone={t.L().phone ? "" : undefined} data-edit={t.edit() || undefined} data-bent={t.bent() ? "" : undefined} data-risen={t.risen() ? "" : undefined} data-full={(ctx.chrome().shell?.shelf.length ?? 0) >= 7 ? "" : undefined} style={{ "--ts-round": `${ROUND}px` }}>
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
          <Show when={t.L().phone}>
            <BarShade t={t} bar={bar} />
          </Show>
          <button
            ref={grip}
            type="button"
            class="ts-grip"
            classList={{ "ts-tab": tab() }}
            style={tab() ? { width: `${Math.max(210, bar.tab().w + 30)}px` } : undefined}
            aria-label={ctx.isOpen() ? "Close dashboard" : tab() ? "Show the shelf" : "Open dashboard"}
            aria-expanded={ctx.isOpen()}
            onClick={press}
            onKeyDown={onKey}
          >
            <i ref={handle} />
          </button>
          <div ref={cut} class="ts-cut">
            <div ref={panel} class="ts-panel" role="region" aria-label="Dashboard">
              <div ref={body} class="ts-body">
                <Pages t={t} />
                <Shelf t={t} pulls={pulls} bar={bar} ref={() => {}} />
                <Show when={t.L().phone} fallback={<ShelfEnds t={t} menuOpen={menu()} onMenu={() => setMenu((m) => !m)} />}>
                  <BarEnds t={t} bar={bar} />
                </Show>
                <BigCard t={t} />
                <Sheets t={t} />
                <AskRemove t={t} />
              </div>
            </div>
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
