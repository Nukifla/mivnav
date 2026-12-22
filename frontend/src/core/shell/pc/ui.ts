// What the parts of the PC dashboard share: one popup at a time, cards pinned
// over the row, and looking up a value without rebuilding it.

import { createMemo, untrack, type Accessor, type JSX } from "solid-js";
import { fitsRoom, isEnabled } from "../../chrome/bands";
import type { ChromeConfig } from "../../chrome/config";
import type { Instrument } from "../../chrome/registry";
import type { Widget } from "../../chrome/widget";
import type { ShellCtx } from "../ctx";
import type { Glider } from "./glide";
import type { BuildQueue } from "./queue";
import type { PcState } from "./state";

/** Where a popup opens: at the pointer, or at a button when opened by key. */
export interface PopupAt {
  opener?: HTMLElement;
  /** Window px; absent: beside the opener. */
  x?: number;
  y?: number;
  /** Line its right edge up with the opener's. */
  right?: boolean;
}

export interface PopupSpec {
  at: PopupAt;
  label: string;
  role: "menu" | "dialog";
  /** Fixed width, for contents that change while open. */
  width?: number;
  /** In the middle of the chart instead of at `at`. */
  center?: boolean;
  /** Focus goes to its first control at once, not only when a key is used. */
  focus?: boolean;
  onClose?: () => void;
  body: () => JSX.Element;
}

export interface Ui {
  ctx: ShellCtx;
  state: PcState;
  queue: BuildQueue;
  glider: Glider;
  open: (spec: PopupSpec) => void;
  close: () => void;
  popup: Accessor<PopupSpec | null>;
  /** Keep a value's card open over the row, above `el`. */
  pin: (id: string, el: HTMLElement) => void;
  /** Show or take away the passing card for a value under the pointer. */
  glance: (id: string | null, el?: HTMLElement) => void;
  /** Such a passing card is up. */
  hasGlance: () => boolean;
  pinned: (id: string) => boolean;
}

/** Where a menu asked for by this event belongs. */
export function atEvent(e: MouseEvent, opener: HTMLElement): PopupAt {
  // The menu key and Enter report no pointer.
  const byKey = e.type === "click" ? e.detail === 0 : e.button !== 2;
  return byKey ? { opener } : { opener, x: e.clientX, y: e.clientY };
}

export const nameOf = (i: Instrument): string => i.graphics?.name ?? i.label;

/** The instrument behind an id. A user's own value is built anew by every
 * lookup, so it is looked up again only when its own settings changed. */
export function useInst(ctx: ShellCtx, id: string): Accessor<Instrument | undefined> {
  const stored = createMemo(() => ctx.chrome().dashboard.widgets[id], undefined, {
    equals: (a, b) => a === b || JSON.stringify(a) === JSON.stringify(b),
  });
  return createMemo(() => {
    stored();
    const reg = ctx.reg;
    return untrack(() => reg.byId(id));
  });
}

export function widgetOf(ctx: ShellCtx, id: string): Widget | undefined {
  const w = ctx.chrome().dashboard.widgets[id];
  return w ? ctx.widgetReg.byKind(w.kind) : ctx.widgetReg.staticById(id);
}

/** The values the row shows now, in the user's order. */
export function stripIds(ctx: ShellCtx, cfg: ChromeConfig): string[] {
  return (cfg.shell?.strip ?? []).filter((id) => {
    const i = ctx.reg.byId(id);
    return !!i && isEnabled(cfg, id) && fitsRoom(i, "strip") && (i.when?.() ?? true);
  });
}

export const sameIds = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((x, i) => x === b[i]);
