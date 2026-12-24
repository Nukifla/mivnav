// The chart tool that is on: its name, what it measured, and the way out. In
// the place of Menu on a touch screen, in the strip on a PC. A tool with a
// surface of its own (`solo`) has these there.

import X from "lucide-solid/icons/x";
import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show, type Component } from "solid-js";
import { Dynamic } from "solid-js/web";
import { modeIcon } from "../../chrome/modeIcons";
import type { ModeAction } from "../../chrome/modes";
import { HELM, type Mode } from "../../chrome/registry";
import { toolButtons } from "./place";
import type { Corner } from "./state";
import "./corner.css";

export const ToolPill: Component<{ corner: Corner }> = (p) => {
  const c = p.corner;
  let root!: HTMLDivElement;
  const now = createMemo(() => {
    const m = c.modes.current();
    return m && !m.solo ? m : null;
  });
  /** On its way out it still shows what it was. */
  const [held, setHeld] = createSignal<Mode | null>(now());
  createEffect(() => now() && setHeld(now()));
  const view = createMemo(() => now()?.pill?.({ density: HELM }));
  const buttons = createMemo(() => toolButtons(view()?.actions ?? []));
  const row = (): boolean => c.device() === "phone" && buttons().rest.length > 0;

  onMount(() => {
    const size = (): void => c.setTool(now() ? { w: root.offsetWidth, h: root.offsetHeight } : { w: 0, h: 0 });
    const ro = new ResizeObserver(size);
    ro.observe(root);
    createEffect(() => {
      now();
      row();
      size();
    });
    onCleanup(() => {
      ro.disconnect();
      c.setTool({ w: 0, h: 0 });
    });
  });

  const Btn: Component<{ a: ModeAction; ink?: boolean }> = (q) => (
    <button
      type="button"
      class={q.ink ? "cc-ink" : "cc-act"}
      aria-pressed={q.a.kind === "toggle" ? !!q.a.on : undefined}
      disabled={q.a.disabled}
      onClick={() => q.a.run()}
    >
      {q.a.label}
    </button>
  );
  const rest = () => <For each={buttons().rest}>{(a) => <Btn a={a} />}</For>;

  return (
    <div
      ref={root}
      class="cc-tool"
      classList={{ "cc-on": !!now(), "cc-under": c.device() !== "pc" && c.menuOpen() }}
      data-keep-clear={now() ? "" : undefined}
      role="group"
      aria-label={held()?.label}
    >
      <Show when={held()}>
        {(m) => (
          <>
            <Show when={view()?.note}>{(s) => <p class="cc-note" role="alert">{s()}</p>}</Show>
            <Show when={row()}>
              <div class="cc-acts">{rest()}</div>
            </Show>
            <div class="cc-pill">
              <span class="cc-ic" aria-hidden="true">
                <Dynamic component={modeIcon(m().id)} size={c.device() === "pc" ? 18 : 22} />
              </span>
              <span class="cc-tx" title={m().hint?.()}>
                <small>{m().label}</small>
                <Show when={view()?.status}>{(s) => <b>{s()}</b>}</Show>
              </span>
              <Show when={!row()}>{rest()}</Show>
              <Show when={buttons().leave}>
                <button type="button" class="cc-x" aria-label={`Leave ${m().label}`} title="Leave" onClick={() => c.modes.leave()}>
                  <X size={c.device() === "pc" ? 16 : 20} aria-hidden="true" />
                </button>
              </Show>
              <Show
                when={buttons().done}
                fallback={
                  <button type="button" class="cc-ink" onClick={() => c.modes.leave()}>
                    Done
                  </button>
                }
              >
                {(a) => <Btn a={a()} ink />}
              </Show>
            </div>
          </>
        )}
      </Show>
    </div>
  );
};
