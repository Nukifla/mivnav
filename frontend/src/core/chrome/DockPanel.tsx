// The docked desktop panel (route list, etc): slides over the left of the
// chart, which keeps its size and is told what is covered (core/shell/
// geometry.ts), so nothing is laid out or resized on the way. Desktop only:
// compact screens keep the bottom `Sheet`. See docs/architecture/dock-panel.md.

import { Show, createEffect, createSignal, onCleanup, onMount, type Component, type JSX } from "solid-js";
import { cover, setCover, trackCover } from "../shell/geometry";
import { createMotion, SPRING, type Motion } from "../shell/motion";
import { isFreeEscape } from "./escape";

/** The docked column's width — the `22rem` the floating edge-drawer used, so the
 * change is purely overlay→docked and nothing about the surface's size moves. */
export const PANEL_WIDTH = "22rem";

export interface DockPanelProps {
  open: boolean;
  onClose: () => void;
  /** Header text + the panel's accessible name. */
  title: string;
  /** Which edge the panel docks to: the dashboard has the right one. */
  side: "left";
  children: JSX.Element;
}

/** All panels are one dock: going from one list to another swaps them in place
 * instead of sliding one out past the other. */
interface Dock {
  motion: Motion;
  width: number;
  open: Set<object>;
  users: number;
  dispose: () => void;
}
let dock: Dock | undefined;

function joinDock(): Dock {
  if (!dock) {
    const motion = createMotion(0, SPRING.sheet);
    // `PANEL_WIDTH` in px: the cover and the movement are.
    const width = 22 * (parseFloat(getComputedStyle(document.documentElement).fontSize) || 16);
    const off = trackCover("dock", motion, (v) => ({ left: width * v }));
    dock = {
      motion,
      width,
      open: new Set(),
      users: 0,
      dispose() {
        off();
        setCover("dock", null);
        motion.dispose();
      },
    };
  }
  dock.users++;
  return dock;
}

const DockPanel: Component<DockPanelProps> = (props) => {
  // Built through the slide out; dropped when the dock has come to rest.
  const [mounted, setMounted] = createSignal(false);
  let root!: HTMLDivElement;
  const me = {};
  const d = joinDock();
  const settle = (): void => {
    const on = d.open.size > 0;
    setCover("dock", on ? { left: d.width } : null);
    if (d.motion.target() !== (on ? 1 : 0)) void d.motion.to(on ? 1 : 0);
  };
  let was = false;
  createEffect(() => {
    if (props.open === was) return;
    was = props.open;
    if (was) {
      d.open.add(me);
      setMounted(true);
    } else d.open.delete(me);
    // One list closes and the next opens in the same beat: move once, after.
    queueMicrotask(() => {
      if (!d.users) return;
      if (!props.open && d.open.size > 0) setMounted(false);
      settle();
    });
  });
  const offRest = d.motion.onRest(() => !props.open && setMounted(false));
  onMount(() =>
    onCleanup(d.motion.track(root, (v) => ({ transform: `translate3d(${((v - 1) * d.width).toFixed(1)}px, 0, 0)` }))),
  );
  onCleanup(() => {
    offRest();
    d.open.delete(me);
    if (--d.users === 0) {
      d.dispose();
      dock = undefined;
    } else settle();
  });

  return (
    // Takes no width of its own; over the shell, under an alarm.
    <div class="relative z-[35] h-full w-0 shrink-0">
      <div
        ref={root}
        class="absolute top-0 left-0"
        style={{
          bottom: `${cover().bottom}px`,
          visibility: mounted() ? undefined : "hidden",
          "box-shadow": mounted() ? "0 0 24px var(--color-shadow)" : undefined,
        }}
      >
      <Show when={mounted()}>
        <div
          class={`flex h-full flex-col $ border-line bg-chrome text-sm text-fg`}
          style={{ width: PANEL_WIDTH }}
          // Escape with focus INSIDE closes this panel, as the edge-drawer it
          // replaces did (with focus elsewhere it closes as the topmost layer,
          // via ./escape.ts). Claimed with `preventDefault` so the app-level
          // Escape does not close a second window on the same press; and only a
          // free Escape — a non-empty filter field clears first. No focus trap
          // and no scroll lock — a docked panel is non-modal by nature (the chart
          // beside it stays live), matching the board.
          onKeyDown={(e) => {
            if (!isFreeEscape(e)) return;
            e.preventDefault();
            props.onClose();
          }}
        >
          <div class="flex items-center justify-between gap-2 border-b border-line-2 py-1 pl-4 pr-1">
            <h2 class="font-semibold">{props.title}</h2>
            <button
              type="button"
              onClick={() => props.onClose()}
              aria-label="Close"
              class="flex size-11 items-center justify-center rounded-full text-2xl leading-none text-fg-2 hover:bg-chrome-2"
            >
              ×
            </button>
          </div>
          <div class="min-h-0 flex-1 overflow-y-auto overscroll-contain p-4 pb-[max(1rem,env(safe-area-inset-bottom))]">
            {props.children}
          </div>
        </div>
      </Show>
      </div>
    </div>
  );
};

export default DockPanel;
