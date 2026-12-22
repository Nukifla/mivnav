// The dashboard for mouse and keyboard: a row of values along the bottom and a
// panel beside the chart. Mount it over the chart pane, inside ValuesProvider.

import { createEffect, createMemo, createSignal, on, onCleanup, Show, untrack, type Accessor, type JSX } from "solid-js";
import { useBackDismiss } from "../../chrome/backStack";
import type { Command } from "../../chrome/command";
import type { GeoPoint } from "../../chrome/geo";
import type { ShellCtx } from "../ctx";
import { createMotion, SPRING } from "../motion";
import { createGlider } from "./glide";
import { Help } from "./Help";
import { pcLayout } from "./layout";
import { Panel } from "./Panel";
import { Popup } from "./Popup";
import { createBuildQueue } from "./queue";
import { pcCommands, pcPanelWidth, pcState } from "./state";
import { Strip } from "./Strip";
import { createTips } from "./Tips";
import type { PopupSpec, Ui } from "./ui";
import "./pc.css";

export interface PcShellProps {
  ctx: ShellCtx;
  /** Where the pointer is on the chart; the row's first field shows it. */
  pointer?: Accessor<GeoPoint | null>;
  /** The app's commands, for the list of shortcuts. */
  commands?: Accessor<readonly Command[]>;
}

export function PcShell(p: PcShellProps): JSX.Element {
  const ctx = p.ctx;
  const state = pcState(ctx);
  let root!: HTMLDivElement;
  let low!: HTMLDivElement;
  const queue = createBuildQueue();
  const glider = createGlider();
  onCleanup(() => {
    queue.dispose();
    glider.dispose();
  });

  const freeW = createMemo(() => ctx.size().w - (ctx.isOpen() ? pcLayout(ctx.size(), pcPanelWidth()).panel.w : 0));
  const tips = createTips({ root: () => root, freeW });

  const [popup, setPopup] = createSignal<PopupSpec | null>(null);
  /** The press that closed a popup by its own button must not open it again. */
  let pressed: HTMLElement | null = null;
  const forget = (): void => void (pressed = null);
  window.addEventListener("pointerdown", forget, true);
  onCleanup(() => window.removeEventListener("pointerdown", forget, true));

  const ui: Ui = {
    ctx,
    state,
    queue,
    glider,
    popup,
    open(spec) {
      const again = pressed && spec.at.opener === pressed;
      pressed = null;
      if (again) return;
      tips.glance(null);
      setPopup(spec);
    },
    close: () => void setPopup(null),
    pin: tips.pin,
    glance: tips.glance,
    hasGlance: tips.hasGlance,
    pinned: tips.pinned,
  };

  // Lowest first: Escape closes the last one that opened.
  useBackDismiss(ctx.isOpen, () => ctx.setOpen(false));
  useBackDismiss(state.editing, () => state.setEditing(false));

  const helpList = (): readonly Command[] => p.commands?.() ?? pcCommands(ctx, () => true);
  createEffect(
    on(state.help, (want) => {
      if (!want) return;
      ui.open({
        at: { x: 0, y: 0, opener: document.activeElement instanceof HTMLElement ? document.activeElement : undefined },
        label: "Shortcuts",
        role: "dialog",
        width: 340,
        center: true,
        onClose: () => state.setHelp(false),
        body: () => <Help commands={untrack(helpList)} close={ui.close} />,
      });
    }),
  );
  createEffect(on(state.help, (want, was) => was && !want && setPopup((s) => (s?.center ? null : s)), { defer: true }));
  createEffect(on(ctx.size, () => setPopup(null), { defer: true }));

  // A chart tool may need the bottom edge: the row makes way for it.
  const away = createMotion(untrack(ctx.yielded) ? 1 : 0, SPRING.sheet);
  onCleanup(() => away.dispose());
  createEffect(on(ctx.yielded, (y) => void away.to(y ? 1 : 0), { defer: true }));

  return (
    <div ref={root} class="pc-shell">
      <Panel ui={ui} />
      <div
        ref={(el) => {
          low = el;
          onCleanup(away.track(low, (v) => ({ transform: `translate3d(0, ${+(v * 110).toFixed(2)}%, 0)` })));
        }}
        class="pc-low"
        inert={ctx.yielded()}
      >
        <Strip ui={ui} pointer={p.pointer} />
      </div>
      {tips.view(ui)}
      <Show when={popup()} keyed>
        {(spec) => (
          <Popup spec={spec} root={root} chartW={freeW} onClose={() => setPopup((s) => (s === spec ? null : s))} onOpenerPress={(el) => (pressed = el)} />
        )}
      </Show>
    </div>
  );
}
