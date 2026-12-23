// One page of the dashboard: the grid, and carrying a card about in it.

import Plus from "lucide-solid/icons/plus";
import { batch, createEffect, createMemo, createSignal, For, on, onCleanup, onMount, Show, untrack, type Component } from "solid-js";
import { prefersReducedMotion } from "../../media";
import { orderFor, pack, type PackItem } from "../board/pack";
import { moveCard, moveCardToTab, removeCard, sizeOf, type Size } from "../config";
import { bindDrag } from "../motion";
import { Cell, type CellApi, type PageCtx } from "./Cell";
import { before, cellXY, edgeScroll, inCells, placed, sizePx } from "./layout";
import { createPlacer } from "./placer";
import { buzz, same, type Touch } from "./touch";

/** A finger that is off this soon is swiping the page, not lifting a card. */
const FLICK_MS = 90;
/** Two new orders are at least this far apart, or the grid would flutter. */
const CALM_MS = 170;
const CAN_PAN_DOWN = typeof CSS !== "undefined" && typeof CSS.supports === "function" && CSS.supports("touch-action", "pan-down");

export const Page: Component<{
  t: Touch;
  tab: string;
  left: () => number;
  live: () => boolean;
  rank: () => number;
  /** Neither the page nor the dashboard is moving. */
  still: () => boolean;
  /** A card is in the finger: it may leave the page's own box. */
  onLift: (up: boolean) => void;
}> = (p) => {
  const { t, tab } = p;
  const placer = createPlacer();
  onCleanup(placer.dispose);
  const cells = new Map<string, CellApi>();
  const [held, setHeld] = createSignal<string | null>(null);
  let scroller!: HTMLDivElement;
  let spacer!: HTMLElement;
  let scrollTop = 0;
  let trying: { id: string; size: Size } | null = null;

  const configured = createMemo(() => (t.ctx.chrome().dashboard.tabs.find((x) => x.id === tab)?.order ?? []).filter(t.known), [], { equals: same });
  // While a card is in the finger the list stands still: a change from another
  // tab must not pull the card out of the hand. It is taken in on release.
  const ids = createMemo<string[]>((prev) => (held() !== null ? prev : configured()), [], { equals: same });

  const itemsOf = (order: readonly string[]): PackItem[] =>
    order.map((id) => ({ id, size: trying?.id === id ? trying.size : sizeOf(untrack(t.ctx.chrome), tab, id) }));

  /** Give every card its place in `order`. */
  let contentH = 0;
  const lay = (order: readonly string[], slide: boolean): Map<string, { x: number; y: number }> => {
    const l = untrack(t.L);
    const items = itemsOf(order);
    const { cells: at, rows } = pack(items, l.cols);
    const goals = new Map(items.map((it, i) => [it.id, cellXY(l, at[i]!)] as const));
    placer.place(goals, slide && !prefersReducedMotion());
    const h = l.padTop + rows * (l.ch + l.gap) + l.padBottom;
    if (h !== contentH) spacer.style.height = `${(contentH = h)}px`;
    return goals;
  };

  const sizes = createMemo(() => JSON.stringify(t.ctx.chrome().shell?.sizes[tab] ?? {}));
  let last: { order: string[]; l: unknown } | null = null;
  createEffect(
    on([ids, sizes, t.L], ([order, , l]) => {
      const was = last;
      last = { order, l };
      const slide = !!was && was.l === l && untrack(p.live);
      const fresh = was ? order.filter((id) => !was.order.includes(id)) : [];
      const goals = lay(order, slide);
      if (slide && !prefersReducedMotion()) for (const id of fresh) arrive(id, goals.get(id)!.y);
    }),
  );
  /** A card that was just added comes up into its place, in view. */
  const arrive = (id: string, y: number): void => {
    const wig = cells.get(id)?.outer.querySelector(".ts-in > .ts-wig");
    wig?.animate({ opacity: [0, 1], transform: ["translateY(60px)", "translateY(0px)"] }, { duration: 320, easing: "cubic-bezier(.2,.9,.3,1)" });
    const l = untrack(t.L);
    if (y + l.ch > scrollTop + l.panel.h - l.padBottom) scroller.scrollTo({ top: y - l.padTop, behavior: "smooth" });
  };

  const bindLift: PageCtx["bindLift"] = (id, el) => {
    let order: string[] = [];
    let from = { x: 0, y: 0 };
    let scroll0 = 0;
    let size = { w: 0, h: 0 };
    let d0 = { dx: 0, dy: 0, x: 0, y: 0 };
    let over: string | null = null;
    let edge = { top: 0, bottom: 0, left: 0 };
    let raf = 0;
    let lastT = 0;
    let turned = 0;
    let later: ReturnType<typeof setTimeout> | undefined;
    let downAt = 0;

    const follow = (): void => {
      const x = from.x + d0.dx;
      const y = from.y + d0.dy + scrollTop - scroll0;
      placer.drag(id, x, y);
      if (over) return;
      const wait = turned + CALM_MS - performance.now();
      if (wait > 0) {
        later ??= setTimeout(() => {
          later = undefined;
          if (untrack(held) === id) follow();
        }, wait);
        return;
      }
      const l = untrack(t.L);
      const { cx, cy } = inCells(l, { x, y, ...size });
      const next = orderFor(itemsOf(order), id, cx, cy, l.cols).map((i) => i.id);
      if (same(next, order)) return;
      turned = performance.now();
      order = next;
      lay(order, true);
    };
    // Near the edge the page scrolls by itself, and the card stays in the hand.
    const scrollOn = (now: number): void => {
      raf = 0;
      const speed = over ? 0 : edgeScroll(d0.y, edge.top, edge.bottom);
      if (!speed) return;
      const max = Math.max(0, contentH - untrack(t.L).panel.h);
      // A frame can carry a time from before the move that asked for it.
      const next = Math.min(max, Math.max(0, scrollTop + (speed * Math.min(32, Math.max(1, now - lastT))) / 1000));
      lastT = now;
      if (next === scrollTop) return;
      scrollTop = next;
      scroller.scrollTop = next;
      follow();
      raf = requestAnimationFrame(scrollOn);
    };
    const finish = (vx: number, vy: number, keep: boolean): void => {
      cancelAnimationFrame(raf);
      raf = 0;
      clearTimeout(later);
      later = undefined;
      t.tabBar.current?.mark(null);
      el.classList.remove("ts-over");
      p.onLift(false);
      const to = keep ? over : null;
      over = null;
      if (!keep) order = [...untrack(configured)];
      if (to) {
        // Gone from here; it waits on the page it was dropped on.
        batch(() => {
          setHeld(null);
          t.ctx.setChrome((c) => moveCardToTab(c, id, tab, to));
        });
        t.setPage(to);
        return;
      }
      const l = untrack(t.L);
      const items = itemsOf(order);
      const i = order.indexOf(id);
      const goal = i < 0 ? from : cellXY(l, pack(items, l.cols).cells[i]!);
      void placer.drop(id, goal, vx, vy);
      batch(() => {
        setHeld(null);
        if (keep) t.ctx.setChrome((c) => moveCard(c, tab, id, before(order, id)));
      });
      lay(untrack(ids), true);
    };

    const stop = bindDrag(el, {
      axis: "both",
      filter(e) {
        downAt = e.timeStamp;
        return !(e.target as Element).closest(".ts-bdg");
      },
      // Fingers already on the move are after the page, if it can scroll.
      canStart: () => contentH <= untrack(t.L).panel.h + 1 || performance.now() - downAt > FLICK_MS,
      moving: () => placer.moving(id),
      onStart(d) {
        order = [...untrack(ids)];
        batch(() => setHeld(id));
        size = sizePx(untrack(t.L), cells.get(id)!.size());
        from = placer.lift(id);
        scroll0 = scrollTop;
        const r = scroller.getBoundingClientRect();
        const l = untrack(t.L);
        edge = { top: r.top + l.padTop - 16, bottom: r.bottom, left: r.left };
        t.tabBar.current?.measure();
        el.style.setProperty("--ts-ox", `${Math.round(d.x - r.left - from.x)}px`);
        el.style.setProperty("--ts-oy", `${Math.round(d.y - r.top - from.y + scrollTop)}px`);
        turned = 0;
        p.onLift(true);
        buzz();
      },
      onMove(d) {
        d0 = { dx: d.dx, dy: d.dy, x: d.x, y: d.y };
        const tabHit = t.tabBar.current?.hit(d.x, d.y) ?? null;
        const now = tabHit === tab ? null : tabHit;
        if (now !== over) {
          over = now;
          t.tabBar.current?.mark(now);
          el.classList.toggle("ts-over", !!now);
        }
        follow();
        if (!raf && !over && edgeScroll(d.y, edge.top, edge.bottom)) {
          lastT = performance.now();
          raf = requestAnimationFrame(scrollOn);
        }
      },
      onEnd: (d) => finish(d.vx, d.vy, true),
      onCancel: () => finish(0, 0, false),
    });
    // The browser may start a scroll; a lifted card refuses it (`moving` above
    // makes the listener for that a blocking one).
    el.style.touchAction = "pan-y";
    return () => {
      stop();
      el.style.touchAction = "";
    };
  };

  const ctx: PageCtx = {
    t,
    tab,
    placer,
    live: p.live,
    rank: p.rank,
    cells,
    held,
    trySize(id, size) {
      trying = size ? { id, size } : null;
      lay(untrack(ids), true);
    },
    bindLift,
    canEnlarge: () => t.edit() === "" && t.ctx.isOpen() && p.still(),
    enlarge(id) {
      const cell = cells.get(id)!;
      const at = placer.at(id);
      t.setBig({ id, el: cell.outer, x: at.x, y: at.y - scrollTop, ...sizePx(untrack(t.L), cell.size()) });
    },
    step(id, by) {
      const next = placed(untrack(ids), id, untrack(ids).indexOf(id) + by);
      t.ctx.setChrome((c) => moveCard(c, tab, id, before(next, id)));
      queueMicrotask(() => cells.get(id)?.outer.focus());
    },
    remove(id) {
      if (t.ctx.chrome().dashboard.widgets[id]) return void t.setAsk({ id, tab });
      leave(id, () => t.ctx.setChrome((c) => removeCard(c, tab, id)));
    },
  };
  /** Fades first; the others close the gap at the same time. */
  const leave = (id: string, then: () => void): void => {
    const el = cells.get(id)?.outer;
    if (!el || prefersReducedMotion()) return then();
    el.inert = true;
    lay(untrack(ids).filter((x) => x !== id), true);
    const a = el.animate({ opacity: [1, 0] }, { duration: 140, fill: "forwards" });
    a.onfinish = a.oncancel = then;
  };

  // At the top a finger going down is not a scroll: on a phone it takes the
  // whole dashboard with it.
  let atTop = true;
  const setTouch = (): void => {
    atTop = scrollTop < 1;
    scroller.style.touchAction = CAN_PAN_DOWN && untrack(t.L).phone && atTop ? "pan-down" : "pan-y";
  };
  onMount(() => {
    scroller.addEventListener(
      "scroll",
      () => {
        scrollTop = scroller.scrollTop;
        if (atTop !== scrollTop < 1) setTouch();
      },
      { passive: true },
    );
    createEffect(on(t.L, setTouch));
    t.pages.set(tab, {
      spot(id, twin) {
        if (!cells.has(id)) id = [...cells.keys()].find((x) => t.nameOf(x) === twin) ?? id;
        const cell = cells.get(id);
        const s = cell?.spot();
        if (!s || !placer.has(id)) return null;
        const at = placer.at(id);
        return { x: at.x + s.x, y: at.y - scrollTop + s.y, fs: s.fs };
      },
    });
    onCleanup(() => t.pages.delete(tab));
  });

  return (
    <div
      ref={scroller}
      class="ts-page"
      id={`ts-page-${tab}`}
      role="tabpanel"
      aria-labelledby={`ts-tab-${tab}`}
      inert={t.page() !== tab}
      style={{ left: `${p.left()}px`, width: `${t.L().panel.w}px` }}
    >
      <s ref={spacer} />
      <For each={ids()}>{(id) => <Cell c={ctx} id={id} />}</For>
      <Show when={ids().length === 0}>
        <div class="ts-empty">
          <p>Nothing on this page yet.</p>
          <button
            type="button"
            class="ts-btn"
            onClick={() => {
              t.setEdit("board");
              t.setSheet({ kind: "add", tab });
            }}
          >
            <Plus size={18} /> Add a value
          </button>
        </div>
      </Show>
    </div>
  );
};
