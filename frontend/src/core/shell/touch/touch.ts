// What the parts of the touch dashboard share: which page, which state, what
// is on the shelf. Signals change when something is decided, never per frame.

import { createMemo, createRenderEffect, createSignal, onCleanup, untrack, type Accessor } from "solid-js";
import type { ChromeConfig, StoredWidget } from "../../chrome/config";
import type { Instrument } from "../../chrome/registry";
import { DRAG_SLOP_PX } from "../../gesture";
import type { ShellCtx } from "../ctx";
import { bindDrag, type DragInfo } from "../motion";
import { createAhead, type Ahead } from "./ahead";
import { trimShelf } from "../config";
import { barLands, barPulled, calm, type Stop } from "./bar";
import { landsOpen, NO_INSETS, rubber, shelfMax, touchLayout, type Box, type Insets, type TouchLayout } from "./layout";

export type Sheet =
  | { kind: "add"; tab: string }
  | { kind: "shelf" }
  | { kind: "pages" }
  | { kind: "change"; id: string };

/** Where a card's number stands, so the shelf's can travel to it. */
export interface NumberSpot {
  x: number;
  y: number;
  fs: number;
}
/** A card shown large, and the place in the panel it came from. */
export interface Big extends Box {
  id: string;
  el: HTMLElement;
}
export interface PageApi {
  /** `twin`: also take another card that shows the same thing by name (the
   * pilot's state on the shelf, its controls on the page). */
  spot(id: string, twin?: string): NumberSpot | null;
}
export interface TabsApi {
  /** Reads where the tabs are; call before a drag, not during. */
  measure(): void;
  hit(x: number, y: number): string | null;
  mark(tab: string | null): void;
}

export const same = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

/** 0 before `a`, 1 after `b`, smooth between. */
export const ramp = (a: number, b: number, t: number): number => {
  const k = Math.min(1, Math.max(0, (t - a) / (b - a)));
  return k * k * (3 - 2 * k);
};

export const buzz = (ms = 10): void => {
  if (typeof navigator !== "undefined") navigator.vibrate?.(ms);
};

export const LONG_PRESS_MS = 480;

/** The config as the cards need it. Another tab's change arrives as a whole new
 * object; a card must only be rebuilt when its own part is different. */
export function steadyChrome(chrome: Accessor<ChromeConfig>): Accessor<ChromeConfig> {
  return createMemo<ChromeConfig>((prev) => {
    const next = chrome();
    if (!prev) return next;
    const old = prev.dashboard.widgets;
    const now = next.dashboard.widgets;
    let changed = Object.keys(old).length !== Object.keys(now).length;
    const widgets: Record<string, StoredWidget> = {};
    for (const [id, w] of Object.entries(now)) {
      const o = old[id];
      widgets[id] = o && (o === w || JSON.stringify(o) === JSON.stringify(w)) ? o : w;
      if (widgets[id] !== o) changed = true;
    }
    if (!changed && prev.density === next.density && prev.pointerCoarse === next.pointerCoarse) return prev;
    return { ...next, dashboard: { ...next.dashboard, widgets } };
  }) as Accessor<ChromeConfig>;
}

export interface Touch {
  ctx: ShellCtx;
  L: Accessor<TouchLayout>;
  chrome: Accessor<ChromeConfig>;
  setInsets(i: Insets): void;
  /** Ids on the shelf of this screen, in order. */
  shelf: Accessor<string[]>;
  shelfMax: Accessor<number>;
  shelfFull(): boolean;
  /** Every change to the shelf goes through here. */
  changeShelf(f: (c: ChromeConfig) => ChromeConfig): void;
  tabs: Accessor<string[]>;
  known(id: string): boolean;
  /** The instrument, made anew only when its own settings change. */
  inst(id: string): Accessor<Instrument | undefined>;
  nameOf(id: string): string;
  page: Accessor<string>;
  setPage(id: string): void;
  edit: Accessor<"" | "board" | "shelf">;
  setEdit(e: "" | "board" | "shelf"): void;
  sheet: Accessor<Sheet | null>;
  setSheet(s: Sheet | null): void;
  /** A user-made value somebody wants to remove. */
  ask: Accessor<{ id: string; tab: string } | null>;
  setAsk(a: { id: string; tab: string } | null): void;
  big: Accessor<Big | null>;
  setBig(b: Big | null): void;
  /** The dashboard is open or moving: its cards are live. */
  warm: Accessor<boolean>;
  /** The shelf can be seen. */
  shelfLive: Accessor<boolean>;
  /** Call before anything moves the dashboard; `shallow` when only the shelf
   * itself moves, between tab and card. */
  begin(shallow?: boolean): void;
  onBegin(cb: () => void): void;
  open(yes: boolean, velocity?: number): void;
  /** A phone's three places: 0 tab, 1 card, 2 dashboard. */
  go(to: Stop, velocity?: number): void;
  /** Px of the screen the closed shelf takes. */
  shutPx(): number;
  /** On its way to or from the tab, or there. Only then do the outline and the
   * parts of each value follow `open`: a pull up from the card, by far the
   * most common one, moves the panel and the numbers alone. */
  bent: Accessor<boolean>;
  /** On the way up from the card: names and hairline are gone. */
  risen: Accessor<boolean>;
  /** Places changed: write them again for where `open` is now. */
  redo(): void;
  /** Dragging `el` moves the dashboard. A press while it moves catches it;
   * `tap` is told when that press was only a tap. */
  bindOpen(el: HTMLElement, opts?: { filter?: (e: PointerEvent) => boolean; canStart?: () => boolean; scrollEl?: () => HTMLElement | undefined; noCatch?: boolean; tap?: () => void }): () => void;
  ahead: Ahead;
  pages: Map<string, PageApi>;
  tabBar: { current?: TabsApi };
}

export function createTouch(ctx: ShellCtx): Touch {
  const [insets, setInsets] = createSignal<Insets>(NO_INSETS, { equals: (a, b) => a.top === b.top && a.right === b.right && a.bottom === b.bottom && a.left === b.left });
  const chrome = steadyChrome(() => ctx.chrome());
  const known = (id: string): boolean => {
    const c = ctx.chrome();
    const stored = c.dashboard.widgets[id];
    if (stored) return !!ctx.widgetReg.byKind(stored.kind);
    const i = untrack(() => ctx.reg.byId(id));
    return !!i && !(i.desktopOnly && c.pointerCoarse);
  };
  const max = createMemo(() => shelfMax(ctx.size().w, ctx.size().h));
  const chosen = createMemo(() => (ctx.chrome().shell?.shelf ?? []).filter(known), [], { equals: same });
  const shelf = createMemo(() => chosen().slice(0, max()), [], { equals: same });
  const changeShelf = (f: (c: ChromeConfig) => ChromeConfig): void => {
    const hidden = untrack(chosen).slice(untrack(max));
    ctx.setChrome((c) => f(trimShelf(c, hidden)));
  };
  const tabs = createMemo(() => ctx.chrome().dashboard.tabs.map((t) => t.id), [], { equals: same });
  const L = createMemo(() => touchLayout(ctx.size(), shelf().length, insets()));
  const [bent, setBent] = createSignal(false);
  const [risen, setRisen] = createSignal(untrack(ctx.isOpen));
  createRenderEffect(() => ctx.setLow(L().low));
  createRenderEffect(() => {
    if (ctx.tucked() && !ctx.isOpen()) setBent(true);
    setRisen(ctx.isOpen());
  });
  onCleanup(() => ctx.setLow(0));
  const [picked, setPicked] = createSignal("");
  const page = createMemo(() => (tabs().includes(picked()) ? picked() : (tabs()[0] ?? "")));
  const [edit, setEditTo] = createSignal<"" | "board" | "shelf">("");
  const [sheet, setSheet] = createSignal<Sheet | null>(null);
  const [ask, setAsk] = createSignal<{ id: string; tab: string } | null>(null);
  const [big, setBig] = createSignal<Big | null>(null);
  const [warm, setWarm] = createSignal(untrack(ctx.isOpen));
  const [shelfLive, setShelfLive] = createSignal(true);
  const onBegin: (() => void)[] = [];
  const ahead = createAhead();

  const setEdit = (e: "" | "board" | "shelf"): void => {
    setEditTo(e);
    setBig(null);
    if (!e) {
      setSheet(null);
      setAsk(null);
    }
  };
  const setPage = (id: string): void => {
    setBig(null);
    setPicked(id);
  };
  const begin = (shallow = false): void => {
    setBig(null);
    for (const cb of onBegin) cb();
    setShelfLive(true);
    if (shallow) return;
    setWarm(true);
    ahead.hurry(0);
  };
  ctx.open.onRest((v) => {
    setBent(untrack(ctx.tucked) && !untrack(ctx.isOpen));
    if (v < 0.002) {
      setWarm(false);
      if (untrack(edit) === "board") setEdit("");
      else setSheet(null);
    } else if (v > 0.99) setShelfLive(false);
  });
  const open = (yes: boolean, velocity?: number): void => {
    begin();
    if (!yes && untrack(edit) === "board") setEdit("");
    else if (!yes) setSheet(null);
    ctx.setOpen(yes, velocity);
    // Let go where it already was going: the shell may see nothing to change.
    const goal = yes ? 1 : untrack(ctx.shut);
    if (ctx.open.target() !== goal) void ctx.open.to(goal, velocity === undefined ? undefined : { velocity });
  };

  const stop = (): Stop => (untrack(ctx.isOpen) ? 2 : untrack(ctx.tucked) ? 0 : 1);
  const go = (to: Stop, velocity?: number): void => {
    const l = untrack(L);
    if (to === 2) return open(true, velocity);
    ctx.setTucked(to === 0);
    const v = velocity === undefined ? undefined : calm(l, ctx.open.value(), untrack(ctx.shut), velocity);
    if (untrack(ctx.isOpen) || untrack(warm)) return open(false, v);
    begin(true);
    void ctx.open.to(untrack(ctx.shut), v === undefined ? undefined : { velocity: v });
  };

  return {
    ctx,
    L,
    chrome,
    setInsets,
    shelf,
    shelfMax: max,
    shelfFull: () => shelf().length >= max(),
    changeShelf,
    tabs,
    known,
    inst(id) {
      const spec = createMemo(() => chrome().dashboard.widgets[id]);
      return createMemo(() => {
        spec();
        const reg = ctx.reg;
        return untrack(() => reg.byId(id));
      });
    },
    nameOf(id) {
      const i = untrack(() => ctx.reg.byId(id));
      return i?.graphics?.name ?? i?.label ?? id;
    },
    page,
    setPage,
    edit,
    setEdit,
    sheet,
    setSheet,
    ask,
    setAsk,
    big,
    setBig,
    warm,
    shelfLive,
    begin,
    go,
    bent,
    risen,
    shutPx: () => (ctx.tucked() ? L().tab : L().shelf),
    redo() {
      const m = ctx.open;
      const run = m.moving() ? { to: m.target(), velocity: m.velocity() } : null;
      m.set(m.value());
      if (run) void m.to(run.to, { velocity: run.velocity });
    },
    onBegin: (cb) => void onBegin.push(cb),
    open,
    bindOpen(el, opts) {
      let from: Stop = 1;
      let at0 = 0;
      /** When it was caught in flight, while the finger has not moved since. */
      let caught: number | null = null;
      const along = (d: DragInfo, k: "d" | "v"): number =>
        -(untrack(L).phone ? (k === "d" ? d.dy : d.vy) : k === "d" ? d.dx : d.vx) / untrack(L).span;
      return bindDrag(el, {
        axis: untrack(L).phone ? "y" : "x",
        filter: opts?.filter,
        canStart: opts?.canStart,
        scrollEl: opts?.scrollEl,
        moving: opts?.noCatch ? undefined : () => ctx.open.moving(),
        onStart(d) {
          // Only a catch starts on the press itself.
          caught = d.event.type === "pointerdown" ? d.event.timeStamp : null;
          at0 = ctx.open.grab();
          from = stop();
          // The pages wake up when the finger gets to them.
          begin(untrack(L).low < 0 && at0 <= 0);
        },
        onMove(d) {
          if (Math.hypot(d.dx, d.dy) >= DRAG_SLOP_PX) caught = null;
          const l = untrack(L);
          const v = at0 + along(d, "d");
          if (v > 0 && !untrack(warm)) begin();
          if (l.low < 0) {
            setBent(v < 0);
            setRisen(v > 0.03);
          }
          ctx.open.set(l.phone ? barPulled(l, v) : rubber(v));
        },
        onEnd(d) {
          const l = untrack(L);
          const v = along(d, "v");
          const p = ctx.open.value();
          const tapped = caught !== null && d.event.type === "pointerup" && d.event.timeStamp - caught < LONG_PRESS_MS;
          // A tap's own jitter is no throw.
          if (l.phone) go(tapped ? from : barLands(l, p, v, from, untrack(ctx.tucked) ? 0 : 1), tapped ? 0 : v);
          else open(tapped ? from === 2 : landsOpen(p, v, from === 2 ? 1 : 0), tapped ? 0 : v);
          if (tapped) opts?.tap?.();
          if (l.phone) setRisen(untrack(ctx.isOpen));
        },
      });
    },
    ahead,
    pages: new Map(),
    tabBar: {},
  };
}
