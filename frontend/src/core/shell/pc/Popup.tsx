// The one popup: a menu, or a small dialog. A mouse opens it without a focus
// ring; opened by key, its first line is ready for the arrows.

import { createSignal, For, onCleanup, onMount, Show, type JSX } from "solid-js";
import Check from "lucide-solid/icons/check";
import { useBackDismiss } from "../../chrome/backStack";
import { STRIP_H } from "./layout";
import type { PopupSpec } from "./ui";

export interface MenuLine {
  label: string;
  /** Absent: shown, but cannot be chosen now. */
  run?: () => void;
  hint?: string;
  icon?: () => JSX.Element;
  /** A switch, and whether it is on. */
  on?: () => boolean;
  /** Asked in place of the label by the first press; the second one runs. */
  confirm?: string;
  /** Instead of `run`: a few choices side by side. Picking keeps it open. */
  choices?: readonly { id: string; label: string; title?: string }[];
  chosen?: () => string;
  choose?: (id: string) => void;
}
/** `null` is a dividing line; other falsy entries are left out. */
export type MenuEntry = MenuLine | null | false | undefined;

const FOCUSABLE = "button:not([disabled]), input, select, [tabindex='0']";
/** A popup that grows keeps at least this much room below its top. */
const ROOM = 340;

export function Popup(p: {
  spec: PopupSpec;
  root: HTMLElement;
  /** Width of the chart no open panel covers. */
  chartW: () => number;
  onClose: () => void;
  /** Closed by a press on the button that opened it. */
  onOpenerPress: (el: HTMLElement) => void;
}): JSX.Element {
  let el!: HTMLDivElement;
  const spec = p.spec;
  const opener = spec.at.opener;

  useBackDismiss(() => true, () => p.onClose());

  const lines = (): HTMLElement[] => [...el.querySelectorAll<HTMLElement>(FOCUSABLE)];

  const place = (): void => {
    const pane = p.root.getBoundingClientRect();
    const o = opener?.getBoundingClientRect();
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    const floor = pane.height - STRIP_H - 6;
    let x = (spec.at.x ?? o?.left ?? 0) - pane.left;
    let y = (spec.at.y ?? (o ? o.bottom + 4 : 0)) - pane.top;
    if (spec.at.right && o) {
      x = o.right - pane.left - w;
      y = o.bottom + 4 - pane.top;
    }
    if (spec.center) {
      x = (p.chartW() - w) / 2;
      y = Math.max(8, Math.min(150, (floor - h) / 2));
    }
    const s = el.style;
    s.left = `${Math.round(Math.max(8, Math.min(x, pane.width - w - 8)))}px`;
    if (y > floor) {
      // From the row it opens upward, and grows upward too.
      s.bottom = `${STRIP_H + 6}px`;
      s.maxHeight = `${floor - 8}px`;
      return;
    }
    // Under its button it scrolls rather than cover the button.
    const need = spec.width ? Math.max(h, ROOM) : h;
    const top = Math.max(8, Math.min(y, floor - (o && spec.at.x === undefined ? Math.min(need, ROOM) : need)));
    s.top = `${Math.round(top)}px`;
    s.maxHeight = `${Math.round(Math.min(640, floor - top))}px`;
  };

  onMount(() => {
    place();
    el.style.visibility = "";
    const first = lines()[0];
    if ((spec.focus || spec.at.x === undefined) && first) first.focus({ preventScroll: true });
    else el.focus({ preventScroll: true });

    const away = (e: PointerEvent): void => {
      const t = e.target as Node | null;
      if (el.contains(t)) return;
      if (opener?.contains(t)) p.onOpenerPress(opener);
      p.onClose();
    };
    window.addEventListener("pointerdown", away, true);
    onCleanup(() => {
      window.removeEventListener("pointerdown", away, true);
      const had = el.contains(document.activeElement) || document.activeElement === document.body;
      if (had && opener?.isConnected) opener.focus({ preventScroll: true });
      spec.onClose?.();
    });
  });

  const onKey = (e: KeyboardEvent): void => {
    if (e.key === "Escape" || e.ctrlKey || e.metaKey || e.altKey) return;
    // The chart and the shortcuts must not hear keys meant for this.
    e.stopPropagation();
    const at = e.target as HTMLElement;
    if (e.key === "Tab" && spec.role === "menu") {
      e.preventDefault();
      p.onClose();
      return;
    }
    if (at.tagName === "SELECT") return;
    const list = lines();
    const i = list.indexOf(at);
    const go = (to: number): void => {
      e.preventDefault();
      list[(to + list.length) % list.length]?.focus();
    };
    if (e.key === "ArrowDown") go(i + 1);
    else if (e.key === "ArrowUp") go(i < 0 ? -1 : i - 1);
    else if (at.tagName === "INPUT") return;
    else if (e.key === "Home") go(0);
    else if (e.key === "End") go(-1);
  };

  return (
    <div
      ref={el}
      class="pc-pop"
      style={{ visibility: "hidden", width: spec.width ? `${spec.width}px` : undefined }}
      role={spec.role}
      aria-label={spec.label}
      tabindex={-1}
      onKeyDown={onKey}
      onContextMenu={(e) => e.preventDefault()}
    >
      {spec.body()}
    </div>
  );
}

function Line(p: { e: MenuLine; close: () => void }): JSX.Element {
  const [asked, setAsked] = createSignal(false);
  const e = p.e;
  const icon = (
    <Show when={e.icon}>
      {(i) => (
        <span class="pc-ic" aria-hidden="true">
          {i()()}
        </span>
      )}
    </Show>
  );
  if (e.choices)
    return (
      <div class="pc-pick" role="group" aria-label={e.label}>
        <div class="pc-pick-l">
          {icon}
          <span>{e.label}</span>
        </div>
        <div class="pc-seg">
          <For each={e.choices}>
            {(c) => (
              <button
                type="button"
                role="menuitemradio"
                title={c.title}
                aria-checked={e.chosen?.() === c.id}
                onClick={() => e.choose?.(c.id)}
              >
                {c.label}
              </button>
            )}
          </For>
        </div>
      </div>
    );
  return (
    <button
      type="button"
      class="pc-line"
      classList={{ "pc-asked": asked() }}
      role={e.on ? "menuitemcheckbox" : "menuitem"}
      aria-checked={e.on?.()}
      disabled={!e.run}
      onClick={() => {
        if (e.confirm && !asked()) return void setAsked(true);
        p.close();
        e.run?.();
      }}
    >
      {icon}
      <span class="pc-grow">{asked() ? e.confirm : e.label}</span>
      <Show when={e.hint && !asked()}>
        <kbd>{e.hint}</kbd>
      </Show>
      <Show when={e.on?.()}>
        <Check size={15} aria-hidden="true" />
      </Show>
    </button>
  );
}

export function Menu(p: { entries: readonly MenuEntry[]; close: () => void }): JSX.Element {
  // No line first, last, or twice in a row.
  const list = (): (MenuLine | null)[] => {
    const all = p.entries.filter((e): e is MenuLine | null => e === null || !!e);
    return all.filter((e, i) => e !== null || (i > 0 && i < all.length - 1 && all[i - 1] !== null));
  };
  return <For each={list()}>{(e) => (e ? <Line e={e} close={p.close} /> : <hr />)}</For>;
}

/** "Really?" for what cannot be undone, where there is no menu to ask in. */
export function Confirm(p: { text: string; yes: string; onYes: () => void; close: () => void }): JSX.Element {
  return (
    <div class="pc-ask">
      <p>{p.text}</p>
      <div class="pc-btns">
        <button type="button" class="pc-b" onClick={() => p.close()}>
          Keep it
        </button>
        <button
          type="button"
          class="pc-b pc-red"
          onClick={() => {
            p.close();
            p.onYes();
          }}
        >
          {p.yes}
        </button>
      </div>
    </div>
  );
}
