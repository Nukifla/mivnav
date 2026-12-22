// The menu: the app's own items (`ctx.menu()`), after the two that are ours.

import { clearTop } from "./layout";
import LayoutGrid from "lucide-solid/icons/layout-grid";
import Pencil from "lucide-solid/icons/pencil";
import { createMemo, createSignal, For, onCleanup, onMount, Show, type Component } from "solid-js";
import { prefersReducedMotion } from "../../media";
import type { MenuItem } from "../ctx";
import type { Touch } from "./touch";

const GROUPS: readonly MenuItem["group"][] = ["chart", "lists", "screen", "app"];

export const MenuList: Component<{ t: Touch; onClose: (byPress?: boolean) => void }> = (p) => {
  const { t } = p;
  let el!: HTMLDivElement;
  const [armed, setArmed] = createSignal("");
  const own: MenuItem[] = [
    { id: "ts-open", label: "Dashboard", icon: () => <LayoutGrid size={22} />, run: () => t.open(true), group: "screen" },
    {
      id: "ts-edit",
      label: "Change the dashboard",
      icon: () => <Pencil size={22} />,
      run: () => {
        t.open(true);
        t.setEdit("board");
      },
      group: "screen",
    },
  ];
  const groups = createMemo(() => {
    const all = [...own, ...t.ctx.menu()];
    return GROUPS.map((g) => all.filter((i) => i.group === g)).filter((g) => g.length);
  });
  const run = (i: MenuItem): void => {
    if (i.confirm && armed() !== i.id) return void setArmed(i.id);
    i.run();
    // A switch stays, so you see it take.
    if (!i.on) p.onClose();
  };
  onMount(() => {
    if (!prefersReducedMotion()) el.animate({ opacity: [0, 1], transform: ["translate(12px, 8px) scale(.94)", "none"] }, { duration: 170, easing: "cubic-bezier(.2,.9,.3,1)" });
    const opener = document.activeElement;
    el.querySelector<HTMLElement>("button")?.focus({ preventScroll: true });
    const away = (e: PointerEvent): void => {
      const at = e.target as Element;
      if (!el.contains(at) && !at.closest("[data-ts-menu]")) p.onClose(true);
    };
    window.addEventListener("pointerdown", away, true);
    onCleanup(() => {
      window.removeEventListener("pointerdown", away, true);
      if (opener instanceof HTMLElement && opener.isConnected && (document.activeElement === document.body || el.contains(document.activeElement))) opener.focus({ preventScroll: true });
    });
  });
  return (
    <div
      ref={el}
      class="ts-menu"
      role="menu"
      aria-label="Menu"
      style={t.L().phone ? { right: "12px", bottom: `${t.L().shelf + 72}px`, "max-height": `${t.ctx.size().h - t.L().shelf - 74 - clearTop(t.ctx.topUsed())}px` } : { right: `${t.L().shelf + 10}px`, bottom: "10px", "max-height": `${t.ctx.size().h - 10 - clearTop(t.ctx.topUsed())}px` }}
      onKeyDown={(e) => {
        const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
        if (!step) return;
        e.preventDefault();
        const all = [...el.querySelectorAll<HTMLElement>("button")];
        all[(all.indexOf(document.activeElement as HTMLElement) + step + all.length) % all.length]?.focus();
      }}
    >
      <For each={groups()}>
        {(g) => (
          <div role="group">
            <For each={g}>
              {(i) => (
                <Show
                  when={i.choices}
                  fallback={
                    <button type="button" role={i.on ? "menuitemcheckbox" : "menuitem"} aria-checked={i.on?.()} classList={{ "ts-armed": armed() === i.id }} onClick={() => run(i)}>
                      {i.icon()}
                      <span>{armed() === i.id ? i.confirm : i.label}</span>
                      <Show when={i.detail && armed() !== i.id}>
                        <small>{i.detail?.()}</small>
                      </Show>
                      <Show when={i.on}>
                        <i class="ts-switch" classList={{ "ts-yes": i.on?.() }} />
                      </Show>
                    </button>
                  }
                >
                  {(choices) => (
                    <div class="ts-choice" role="group" aria-label={i.label}>
                      <div>
                        {i.icon()}
                        <span>{i.label}</span>
                        <Show when={i.detail}>
                          <small>{i.detail?.()}</small>
                        </Show>
                      </div>
                      <div class="ts-seg">
                        <For each={choices()}>
                          {(c) => (
                            <button type="button" role="menuitemradio" aria-checked={i.chosen?.() === c.id} title={c.title} onClick={() => i.choose?.(c.id)}>
                              {c.label}
                            </button>
                          )}
                        </For>
                      </div>
                    </div>
                  )}
                </Show>
              )}
            </For>
          </div>
        )}
      </For>
    </div>
  );
};
