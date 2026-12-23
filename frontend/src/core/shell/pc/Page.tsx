// One page of cards. Cards are placed by transform only; moving and sizing
// happen in a layer above the panel, so a card can be carried onto a tab, while
// its own box stays behind as the outline of where it will land.

import { createEffect, createMemo, createSignal, For, onCleanup, Show, untrack, type Accessor, type JSX } from "solid-js";
import Minus from "lucide-solid/icons/minus";
import { boardTab, hiddenNow, targetCards } from "../../chrome/bands";
import { autoScrollStep } from "../../chrome/dashboardDnd";
import type { Instrument } from "../../chrome/registry";
import type { PackItem } from "../board/pack";
import { sizeFor } from "../board/pack";
import { addToRow, moveCard, moveCardToTab, rowFull, setSize, sizeOf, type Size } from "../config";
import { createMotion, SPRING, type DragInfo, type Motion } from "../motion";
import { bindPress } from "../press";
import { ValueCard } from "../values";
import { ValueSettings } from "./AddMenu";
import { removeFrom, wouldDelete } from "./edit";
import { bindGesture, type Gesture } from "./gesture";
import { arrowOrder, beforeOf, GAP, gridOf, NAV_H, nextOrder, stepBefore, type CardRect, type Grid } from "./layout";
import { Confirm, Menu, type MenuEntry } from "./Popup";
import { atEvent, nameOf, sameIds, useInst, widgetOf, type Ui } from "./ui";

export interface TabBox {
  id: string;
  el: HTMLElement;
}

export interface PageProps {
  ui: Ui;
  tab: string;
  /** The page being shown. */
  current: Accessor<boolean>;
  /** Shown, in an open dashboard. */
  live: Accessor<boolean>;
  panelW: Accessor<number>;
  viewH: Accessor<number>;
  /** Over the whole panel; what is being carried hangs here. */
  layer: () => HTMLElement;
  tabs: () => TabBox[];
  /** Light up the tab a card would go to. */
  onTarget: (tab: string | null) => void;
}

interface Box {
  size: Size;
  w: number;
  h: number;
}
interface Card {
  id: string;
  host: HTMLDivElement;
  face: HTMLDivElement;
  body: HTMLDivElement;
  rect: CardRect | null;
  setBox: (b: Box) => void;
  setAwake: (on: boolean) => void;
  /** The size its contents are laid out at now. */
  drawn: { w: number; h: number };
  /** Up in the layer: being dragged, or on its way home. */
  fly: HTMLDivElement | null;
  sizing: boolean;
  /** Ends a size change that is still playing. */
  finish: (() => void) | null;
  offFly: (() => void) | null;
}

const RADIUS = 12;
/** Size changes smaller than this are not worth a movement of their own. */
const VISIBLE_PX = 24;
/** Rounded columns differ by a pixel; a card need not be drawn again for it. */
const SAME_PX = 1.5;
/** What the keyboard could reach inside a card. */
const REACHABLE = "button, a[href], input, select, textarea, [tabindex]";
const FIELDS = "button, a[href], input, select, textarea";
const NEXT: Record<Size, Size> = { S: "M", M: "L", L: "L" };
const PREV: Record<Size, Size> = { S: "S", M: "S", L: "M" };

const clip = (right: number, bottom: number, radius = RADIUS): string =>
  `inset(0px ${+right.toFixed(2)}px ${+bottom.toFixed(2)}px 0px round ${radius}px)`;
const mix = (a: number, b: number, v: number): number => a + (b - a) * v;
const sameItems = (a: readonly PackItem[], b: readonly PackItem[]): boolean =>
  a.length === b.length && a.every((x, i) => x.id === b[i]!.id && x.size === b[i]!.size);

export function Page(p: PageProps): JSX.Element {
  const { ui } = p;
  const { ctx } = ui;
  const { glider, queue } = ui;
  const edit = createMemo(() => ui.state.editing() && p.current());
  const ids = createMemo<string[]>(
    () => {
      const cfg = ctx.chrome();
      const tab = cfg.dashboard.tabs.find((t) => t.id === p.tab);
      if (!tab) return [];
      return (edit() ? targetCards(ctx.reg, cfg, p.tab) : boardTab(ctx.reg, cfg, tab)).map((i) => i.id);
    },
    [],
    { equals: sameIds },
  );
  const items = createMemo<readonly PackItem[]>(
    () => ids().map((id) => ({ id, size: sizeOf(ctx.chrome(), p.tab, id) })),
    [],
    { equals: sameItems },
  );
  const waiting = createMemo(
    () => (ctx.chrome().dashboard.tabs.find((t) => t.id === p.tab)?.order.filter((id) => ctx.reg.byId(id)).length ?? 0) - ids().length,
  );

  const cards = new Map<string, Card>();
  let scroller!: HTMLDivElement;
  let content!: HTMLDivElement;
  let grid: Grid | undefined;
  /** The order and sizes shown while something is being dragged. */
  let preview: readonly PackItem[] | null = null;
  /** Rows keep their height while editing: only what you touch should move. */
  let held: number | undefined;
  let scrollTop = 0;
  let active: { card: Card; gesture: Gesture } | null = null;

  const seen = (): boolean => p.live();

  /* ---- layout ---- */

  const relayout = (animate: boolean): void => {
    grid = gridOf({ items: preview ?? items(), panelW: p.panelW(), viewH: p.viewH(), fill: !edit(), rowH: held });
    const h = `${grid.height}px`;
    if (content.style.height !== h) content.style.height = h;
    const list = grid.cards.flatMap((r) => {
      const c = cards.get(r.id);
      return c ? [{ c, r }] : [];
    });
    const big = list.filter(
      ({ c, r }) => c.rect && (Math.abs(c.rect.w - r.w) > VISIBLE_PX || Math.abs(c.rect.h - r.h) > VISIBLE_PX),
    );
    // A few size changes are shown happening. When every card changes, only
    // their places move and the contents follow over the next frames.
    const play = animate && big.length <= 3;
    const reveals = play ? big.filter((b) => !b.c.fly) : [];
    // Read before the first write.
    for (const { c } of reveals) {
      c.finish?.();
      plate(c);
    }
    const moves: { el: HTMLElement; x: number; y: number }[] = [];
    for (const { c, r } of list) {
      const was = c.rect;
      c.rect = r;
      const resize = (): void => {
        c.host.style.width = `${r.w}px`;
        c.host.style.height = `${r.h}px`;
      };
      const same = was && was.size === r.size && Math.abs(was.w - r.w) < SAME_PX && Math.abs(was.h - r.h) < SAME_PX;
      // When all of them change, each gets its new size in its own frame: a
      // whole page laid out at once would stop the movement for a moment.
      const later = !same && !!was && animate && !play && !c.fly;
      if (!later && (!was || was.w !== r.w || was.h !== r.h)) resize();
      if (!same) {
        const box: Box = { size: r.size, w: r.w, h: r.h };
        if (was && c.sizing) swap(c, box);
        else if (was && reveals.some((b) => b.c === c)) reveal(c, was, box);
        else
          queue.add(
            c,
            () => {
              if (later) resize();
              build(c, box);
            },
            seen,
          );
      }
      if (animate && was) moves.push({ el: c.host, x: r.x, y: r.y });
      else glider.place(c.host, r.x, r.y);
    }
    if (moves.length) glider.to(moves);
  };

  const build = (c: Card, box: Box): void => {
    c.setBox(box);
    c.drawn = box;
    // Out of sight the browser would put the layout off until the page shows.
    if (!p.current()) void c.host.offsetHeight;
  };

  /** New contents fade in over a still picture of the old ones. */
  const swap = (c: Card, box: Box): void => {
    const ghost = c.body.cloneNode(true) as HTMLElement;
    ghost.classList.add("pc-ghost");
    ghost.style.width = `${c.drawn.w}px`;
    ghost.style.height = `${c.drawn.h}px`;
    c.body.style.width = `${box.w}px`;
    c.body.style.height = `${box.h}px`;
    queue.drop(c);
    c.setBox(box);
    c.drawn = box;
    c.face.append(ghost);
    const a = ghost.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 130, easing: "ease-out", fill: "forwards" });
    a.onfinish = a.oncancel = () => ghost.remove();
  };
  const plate = (c: Card): void => {
    const vc = c.body.firstElementChild;
    if (vc) c.face.style.background = getComputedStyle(vc).backgroundColor;
  };
  const unplate = (c: Card): void => {
    c.face.querySelectorAll(".pc-ghost").forEach((g) => g.remove());
    c.face.classList.remove("pc-open");
    for (const s of [c.face.style, c.body.style]) s.width = s.height = "";
    c.face.style.background = c.face.style.clipPath = "";
  };

  /** A card in place grows or shrinks: a clip opens or closes over it. */
  const reveal = (c: Card, was: CardRect, box: Box): void => {
    const w = Math.max(was.w, box.w);
    const h = Math.max(was.h, box.h);
    swap(c, box);
    c.face.classList.add("pc-open");
    c.face.style.width = `${w}px`;
    c.face.style.height = `${h}px`;
    const m = createMotion(0, SPRING.card);
    m.track(c.face, (v) => ({ clipPath: clip(w - mix(was.w, box.w, v), h - mix(was.h, box.h, v)) }));
    c.finish = () => {
      c.finish = null;
      m.dispose();
      unplate(c);
    };
    m.onRest(() => c.finish?.());
    void m.to(1);
  };

  let lastSize = untrack(ctx.size);
  let wasEdit = false;
  createEffect(() => {
    const list = items();
    const e = edit();
    const size = ctx.size();
    p.panelW();
    p.viewH();
    untrack(() => {
      const resized = size !== lastSize;
      lastSize = size;
      if (active && (resized || !e || !samePlaces(list))) active.gesture.cancel();
      if (e && !wasEdit) held = grid?.rowH;
      if (!e) held = undefined;
      wasEdit = e;
      if (resized && e) held = undefined;
      relayout(!resized && seen());
      if (e) held = grid!.rowH;
    });
  });
  /** While dragging, only the drag itself may change what is on the page. */
  const samePlaces = (list: readonly PackItem[]): boolean =>
    !preview || (preview.length === list.length && preview.every((x) => list.some((y) => y.id === x.id)));

  // Waking a whole page at once would cost a frame or two.
  createEffect(() => {
    const on = p.live();
    ids();
    untrack(() => {
      for (const c of cards.values()) {
        if (!on) {
          queue.drop(c.host);
          c.setAwake(false);
        } else queue.add(c.host, () => c.setAwake(true), seen);
      }
    });
    if (on) queue.kick();
  });

  /* ---- lifting and landing ---- */

  const offY = (): number => NAV_H - scrollTop;

  const lift = (c: Card, sizing: boolean): { x: number; y: number } => {
    c.finish?.();
    if (c.fly) {
      return glider.hold(c.fly);
    }
    const at = glider.at(c.host);
    const fly = document.createElement("div");
    fly.className = "pc-fly";
    fly.style.width = `${c.rect!.w}px`;
    fly.style.height = `${c.rect!.h}px`;
    fly.append(c.face);
    c.host.classList.add("pc-slot");
    p.layer().append(fly);
    c.fly = fly;
    c.sizing = sizing;
    if (!sizing) c.offFly = bindMove(c, fly).off; // to be caught on its way home
    const y = at.y + offY();
    glider.place(fly, at.x, y);
    return { x: at.x, y };
  };

  const settle = (c: Card): void => {
    const fly = c.fly;
    if (!fly) return;
    c.offFly?.();
    c.offFly = null;
    c.fly = null;
    c.sizing = false;
    unplate(c);
    c.host.prepend(c.face);
    c.host.classList.remove("pc-slot");
    glider.forget(fly);
    fly.remove();
  };

  /** Home to its slot; can be caught again on the way. */
  const land = (c: Card, v?: { x: number; y: number }): void => {
    const fly = c.fly!;
    glider.to([{ el: fly, x: c.rect!.x, y: c.rect!.y + offY(), v, done: () => settle(c) }]);
  };

  const commit = (change: (list: readonly PackItem[]) => void): void => {
    const list = preview;
    preview = null;
    active = null;
    if (list && list !== items() && !sameItems(list, items())) change(list);
  };
  const giveBack = (): void => {
    preview = null;
    active = null;
    relayout(true);
  };

  /* ---- moving ---- */

  const bindMove = (c: Card, el: HTMLElement): Gesture => {
    let p0 = { x: 0, y: 0 };
    let last: DragInfo;
    let view = { top: 0, bottom: 0 };
    let boxes: { id: string; r: DOMRect }[] = [];
    let over: string | null = null;
    let raf = 0;

    const aim = (tab: string | null): void => {
      if (tab === over) return;
      over = tab;
      p.onTarget(tab);
      c.fly?.classList.toggle("pc-to-tab", !!tab);
    };
    const follow = (): void => {
      const x = p0.x + last.dx;
      const y = p0.y + last.dy;
      glider.place(c.fly!, x, y);
      const hit = boxes.find(({ r }) => last.x >= r.left && last.x <= r.right && last.y >= r.top - 8 && last.y <= r.bottom + 4);
      aim(hit ? hit.id : null);
      if (hit) return;
      const next = nextOrder(preview!, c.id, x + c.rect!.w / 2, y - offY() + c.rect!.h / 2, grid!);
      if (next === preview) return;
      preview = next;
      relayout(true);
    };
    const roll = (): void => {
      raf = 0;
      const step = autoScrollStep(last.y, view.top, view.bottom);
      const max = Math.max(0, grid!.height - p.viewH());
      const to = Math.max(0, Math.min(max, scrollTop + step));
      if (over || to === scrollTop) return;
      scrollTop = to;
      scroller.scrollTop = to;
      follow();
      raf = requestAnimationFrame(roll);
    };
    const stop = (): void => {
      cancelAnimationFrame(raf);
      raf = 0;
      c.fly?.classList.remove("pc-held");
    };

    const g = bindGesture(el, {
      axis: "both",
      // Its own box catches the press only while the card lies in it.
      filter: (e) => edit() && !(e.target as Element).closest(".pc-knob") && (el === c.fly || !c.fly || !c.sizing),
      moving: () => el === c.fly,
      onStart(d) {
        last = d;
        scrollTop = scroller.scrollTop;
        const s = scroller.getBoundingClientRect();
        view = { top: s.top, bottom: s.bottom };
        boxes = p.tabs().flatMap((t) => (t.id === p.tab ? [] : [{ id: t.id, r: t.el.getBoundingClientRect() }]));
        preview = items();
        p0 = lift(c, false);
        c.fly!.classList.add("pc-held");
        active = { card: c, gesture: g };
      },
      onMove(d) {
        last = d;
        follow();
        if (!raf) raf = requestAnimationFrame(roll);
      },
      onEnd(d) {
        stop();
        if (over) {
          const to = over;
          const goal = boxes.find((b) => b.id === to)!.r;
          aim(null);
          preview = null;
          active = null;
          flyInto(c, goal, d);
          ctx.setChrome((cfg) => moveCardToTab(cfg, c.id, p.tab, to));
          return;
        }
        land(c, { x: d.vx, y: d.vy });
        commit((list) => {
          const before = beforeOf(list.map((x) => x.id), c.id);
          ctx.setChrome((cfg) => moveCard(cfg, p.tab, c.id, before));
        });
      },
      onCancel() {
        stop();
        aim(null);
        giveBack();
        land(c);
      },
    });
    return g;
  };

  /** A picture of the card shrinks into the tab it went to. */
  const flyInto = (c: Card, goal: DOMRect, d: DragInfo): void => {
    const fly = c.fly!;
    const at = glider.at(fly);
    const ghost = fly.cloneNode(true) as HTMLElement;
    const layer = p.layer();
    settle(c);
    layer.append(ghost);
    const dx = goal.left + goal.width / 2 - d.x;
    const dy = goal.top + goal.height / 2 - d.y;
    const a = ghost.animate(
      [
        { transform: `translate3d(${at.x}px, ${at.y}px, 0) scale(1)`, opacity: 0.9 },
        { transform: `translate3d(${at.x + dx}px, ${at.y + dy}px, 0) scale(0.15)`, opacity: 0 },
      ],
      { duration: 170, easing: "ease-in" },
    );
    a.onfinish = a.oncancel = () => ghost.remove();
  };

  /* ---- sizing ---- */

  const bindSize = (c: Card, knob: HTMLElement): Gesture => {
    let from = { w: 0, h: 0 };
    let now = { w: 0, h: 0 };
    let most = { w: 0, h: 0 };
    let least = { w: 0, h: 0 };
    let size: Size = "S";
    let rim!: HTMLDivElement;
    let grip!: HTMLElement;

    const draw = (): void => {
      c.face.style.clipPath = clip(most.w - now.w, most.h - now.h);
      rim.style.clipPath = clip(most.w - now.w, most.h - now.h, RADIUS + 1);
      grip.style.transform = `translate3d(${now.w}px, ${now.h}px, 0)`;
    };
    /** The box runs to its new size while it glides to its slot. */
    const close = (): void => {
      const to = { w: c.rect!.w, h: c.rect!.h };
      const start = { ...now };
      grip.remove();
      const m: Motion = createMotion(0, SPRING.card);
      m.track(c.face, (v) => ({ clipPath: clip(most.w - mix(start.w, to.w, v), most.h - mix(start.h, to.h, v)) }));
      m.track(rim, (v) => ({
        opacity: Math.max(0, 1 - v),
        clipPath: clip(most.w - mix(start.w, to.w, v), most.h - mix(start.h, to.h, v), RADIUS + 1),
      }));
      const fly = c.fly!;
      let left = 2;
      const one = (): void => {
        if (--left || c.fly !== fly) return;
        settle(c);
      };
      c.offFly = () => m.dispose();
      m.onRest(one);
      void m.to(1);
      glider.to([{ el: fly, x: c.rect!.x, y: c.rect!.y + offY(), done: one }]);
    };

    const g = bindGesture(knob, {
      axis: "both",
      filter: edit,
      onStart() {
        settle(c);
        scrollTop = scroller.scrollTop;
        const { colW, rowH } = grid!;
        plate(c);
        lift(c, true);
        from = { w: c.rect!.w, h: c.rect!.h };
        now = { ...from };
        least = { w: Math.floor(colW), h: rowH };
        most = { w: Math.ceil(2 * colW + GAP), h: 2 * rowH + GAP };
        preview = items();
        size = preview.find((x) => x.id === c.id)!.size;
        const fs = c.face.style;
        c.face.classList.add("pc-open");
        fs.width = `${most.w}px`;
        fs.height = `${most.h}px`;
        c.body.style.width = `${from.w}px`;
        c.body.style.height = `${from.h}px`;
        rim = document.createElement("div");
        rim.className = "pc-rim";
        rim.style.width = `${most.w + 2}px`;
        rim.style.height = `${most.h + 2}px`;
        grip = document.createElement("div");
        grip.className = "pc-grip";
        grip.append(knob.firstElementChild!.cloneNode(true));
        c.fly!.prepend(rim);
        c.fly!.append(grip);
        c.fly!.classList.add("pc-sizing");
        active = { card: c, gesture: g };
        draw();
      },
      onMove(d) {
        now = {
          w: Math.max(least.w, Math.min(most.w, from.w + d.dx)),
          h: Math.max(least.h, Math.min(most.h, from.h + d.dy)),
        };
        draw();
        const next = sizeFor(now.w, now.h, grid!.colW, grid!.rowH, GAP, size);
        if (next === size) return;
        size = next;
        preview = preview!.map((x) => (x.id === c.id ? { ...x, size } : x));
        relayout(true);
      },
      onEnd() {
        close();
        commit(() => ctx.setChrome((cfg) => setSize(cfg, p.tab, c.id, size)));
      },
      onCancel() {
        giveBack();
        close();
      },
    });
    return g;
  };

  /* ---- menu and keys ---- */

  const visible = (): string[] => items().map((x) => x.id);
  const place = { tab: p.tab };
  const step = (id: string, dir: -1 | 1) => {
    const before = stepBefore(visible(), id, dir);
    return before === undefined ? undefined : () => ctx.setChrome((c) => moveCard(c, p.tab, id, before));
  };
  const remove = (id: string, name: string, opener: HTMLElement): void => {
    if (!wouldDelete(ctx.chrome(), id)) return void ctx.setChrome((c) => removeFrom(c, place, id));
    ui.open({
      at: { opener },
      label: `Delete ${name}`,
      role: "dialog",
      body: () => (
        <Confirm
          text={`“${name}” is your own value and is only shown here. Delete it?`}
          yes="Delete"
          close={ui.close}
          onYes={() => ctx.setChrome((c) => removeFrom(c, place, id))}
        />
      ),
    });
  };
  const menu = (c: Card, inst: Instrument, e: MouseEvent): void => {
    e.preventDefault();
    if (active) return;
    const at = atEvent(e, c.host);
    const cfg = ctx.chrome();
    const w = widgetOf(ctx, c.id);
    const own = c.id in cfg.dashboard.widgets;
    const others = cfg.dashboard.tabs.filter((t) => t.id !== p.tab);
    const inRow = cfg.shell?.strip.includes(c.id);
    const toPage = (): void =>
      ui.open({
        at,
        label: "Move to page",
        role: "menu",
        body: () => (
          <Menu
            close={ui.close}
            entries={others.map((t) => ({
              label: `To ${t.label}`,
              run: () => ctx.setChrome((x) => moveCardToTab(x, c.id, p.tab, t.id)),
            }))}
          />
        ),
      });
    const settings = (): void =>
      ui.open({
        at,
        label: `Settings for ${nameOf(inst)}`,
        role: "dialog",
        width: 270,
        body: () => <ValueSettings ctx={ctx} id={c.id} widget={w!} close={ui.close} />,
      });
    const entries: MenuEntry[] = [
      { label: "Open over the chart", run: () => ui.pin(c.id, c.host) },
      null,
      !edit() && { label: "Resize or move", hint: "E", run: () => ui.state.setEditing(true) },
      { label: "Move earlier", run: step(c.id, -1) },
      { label: "Move later", run: step(c.id, 1) },
      others.length > 0 && { label: "Move to page…", run: toPage },
      !inRow &&
        (inst.needsRoom ?? "strip") === "strip" && {
          label: "Show in the row too",
          run: rowFull(cfg, "strip") ? undefined : () => ctx.setChrome((x) => addToRow(x, "strip", c.id)),
        },
      null,
      own && !!w?.editable && { label: "Settings…", run: settings },
      {
        label: "Remove",
        confirm: wouldDelete(cfg, c.id) ? "Delete it for good?" : undefined,
        run: () => ctx.setChrome((x) => removeFrom(x, place, c.id)),
      },
    ];
    ui.open({ at, label: nameOf(inst), role: "menu", body: () => <Menu close={ui.close} entries={entries} /> });
  };
  const onKey = (c: Card, inst: Instrument, e: KeyboardEvent): void => {
    if (!edit() || e.target !== c.host || e.ctrlKey || e.metaKey || e.altKey || active) return;
    const dir = ({ ArrowLeft: "left", ArrowRight: "right", ArrowUp: "up", ArrowDown: "down" } as const)[e.key];
    const size = sizeOf(ctx.chrome(), p.tab, c.id);
    const grown = e.key === "+" || e.key === "=" ? NEXT[size] : e.key === "-" ? PREV[size] : undefined;
    if (!dir && !grown && e.key !== "Delete") return;
    e.preventDefault();
    e.stopPropagation(); // the chart pans and zooms with these
    if (e.key === "Delete") {
      const after = visible()[visible().indexOf(c.id) + 1] ?? visible()[visible().indexOf(c.id) - 1];
      remove(c.id, nameOf(inst), c.host);
      if (!cards.has(c.id) && after) cards.get(after)?.host.focus();
      return;
    }
    if (dir) {
      const next = arrowOrder(items(), c.id, dir, grid!);
      if (next) ctx.setChrome((cfg) => moveCard(cfg, p.tab, c.id, beforeOf(next.map((x) => x.id), c.id)));
    } else if (grown) ctx.setChrome((cfg) => setSize(cfg, p.tab, c.id, grown));
    // Changing the order moves the element, which drops the focus.
    if (document.activeElement !== c.host) c.host.focus({ preventScroll: true });
    bringIntoView(c);
  };
  const bringIntoView = (c: Card): void => {
    const r = c.rect;
    if (!r) return;
    const top = scroller.scrollTop;
    const to = r.y < top ? r.y - GAP : r.y + r.h > top + p.viewH() ? r.y + r.h + GAP - p.viewH() : top;
    if (to !== top) scroller.scrollTop = to;
  };

  /* ---- a card ---- */

  function CardView(q: { id: string; inst: Instrument }): JSX.Element {
    let host!: HTMLDivElement;
    let face!: HTMLDivElement;
    let body!: HTMLDivElement;
    let knob!: HTMLDivElement;
    const [box, setBox] = createSignal<Box | null>(null);
    const [awake, setAwake] = createSignal(false);
    // Going into edit mode lets go of anything being held, a pilot button too.
    const [paused, setPaused] = createSignal(false);
    createEffect(() => {
      if (!edit()) return;
      setPaused(true);
      queueMicrotask(() => setPaused(false));
    });
    // Not simply `inert`: that restyles everything inside every card. Only a
    // card with something to reach needs it; the mouse is stopped by a cover.
    createEffect(() => {
      box();
      body.inert = (edit() || !ctx.isOpen()) && body.querySelector(REACHABLE) !== null;
    });
    /** Before any effect runs: the first layout needs it. */
    const register = (): void => {
      const c: Card = { id: q.id, host, face, body, rect: null, setBox, setAwake, drawn: { w: 0, h: 0 }, fly: null, sizing: false, finish: null, offFly: null };
      cards.set(q.id, c);
      const move = bindMove(c, host);
      const size = bindSize(c, knob);
      onCleanup(() => {
        if (active?.card === c) active.gesture.cancel();
        settle(c);
        c.finish?.();
        move.off();
        size.off();
        queue.drop(c);
        queue.drop(host);
        glider.forget(host);
        cards.delete(q.id);
      });
      // The same card a click in the row opens, and it stays when the
      // dashboard closes.
      onCleanup(bindPress(host, () => !edit() && p.live(), () => ui.pin(q.id, host)));
      // Such a click must not take the keys away from the chart.
      host.addEventListener("mousedown", (e) => !edit() && !(e.target as Element).closest(FIELDS) && e.preventDefault());
      host.addEventListener("contextmenu", (e) => menu(c, q.inst, e));
      host.addEventListener("keydown", (e) => onKey(c, q.inst, e));
    };
    const view = (
      <div
        ref={host}
        class="pc-card"
        classList={{ "pc-asleep": p.live() && !awake(), "pc-off": edit() && hiddenNow(q.inst), "pc-out": ui.pinned(q.id) }}
        tabindex={0}
        role="group"
        aria-label={edit() ? `${nameOf(q.inst)}. Arrows move it, plus and minus size it.` : `${nameOf(q.inst)}. Enter opens its card.`}
        title={edit() && hiddenNow(q.inst) ? "Only shown while it has something to say" : undefined}
      >
        <div ref={face} class="pc-face">
          <div ref={body} class="pc-body">
            <Show when={box() !== null}>
              <ValueCard
                inst={q.inst}
                size={box()!.size}
                form="card"
                w={box()!.w}
                h={box()!.h}
                active={() => p.live() && awake() && !paused()}
                chrome={ctx.chrome}
                widgetReg={ctx.widgetReg}
              />
            </Show>
          </div>
        </div>
        <button
          type="button"
          class="pc-knob pc-x"
          tabindex={-1}
          title="Remove"
          aria-label={`Remove ${nameOf(q.inst)}`}
          onClick={(e) => remove(q.id, nameOf(q.inst), e.currentTarget)}
        >
          <Minus size={13} aria-hidden="true" />
        </button>
        <div ref={knob} class="pc-knob pc-corner" title="Drag to resize" aria-hidden="true">
          <svg viewBox="0 0 22 22" width="22" height="22">
            <path d="M19 7v3a9 9 0 0 1-9 9H7" />
          </svg>
        </div>
      </div>
    );
    register();
    return view;
  }

  return (
    <div
      ref={(el) => {
        scroller = el;
        // A control that appeared while editing is not `inert` yet.
        const stop = (e: Event): void => {
          if (!edit() || !(e.target as Element).closest(".pc-body")) return;
          e.preventDefault();
          e.stopPropagation();
        };
        el.addEventListener("click", stop, true);
      }}
      class="pc-page"
      classList={{ "pc-current": p.current() }}
      role="tabpanel"
      id={`pc-page-${p.tab}`}
      aria-labelledby={`pc-tab-${p.tab}`}
      tabindex={p.live() ? undefined : -1}
      onScroll={(e) => (scrollTop = e.currentTarget.scrollTop)}
    >
      <div ref={content} class="pc-cards">
        <For each={ids()}>
          {(id) => {
            const inst = useInst(ctx, id);
            return <Show when={inst()}>{(i) => <CardView id={id} inst={i()} />}</Show>;
          }}
        </For>
      </div>
      <Show when={!ids().length}>
        <p class="pc-empty">
          {waiting() > 0 ? "The values on this page show when there is something to say, like a route or an anchor." : "Nothing here yet. Press Add to choose values."}
        </p>
      </Show>
    </div>
  );
}
