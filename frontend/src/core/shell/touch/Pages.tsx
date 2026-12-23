// The dashboard's pages side by side, the tabs above them, and turning from
// one to the next: with a finger 1:1, by a tab, or by the arrow keys.

import Files from "lucide-solid/icons/files";
import Plus from "lucide-solid/icons/plus";
import X from "lucide-solid/icons/x";
import { createEffect, createMemo, createSignal, For, on, onCleanup, onMount, Show, untrack, type Component } from "solid-js";
import { bindDrag, createMotion, SPRING } from "../motion";
import { landsOnPage, pageRubber, pageSpring, pageUnrubber } from "./layout";
import { Page } from "./Page";
import { ramp, same, type Touch } from "./touch";

/** Two pages that are not neighbours, put side by side for one turn. */
interface Hop {
  from: number;
  to: number;
  seat: number;
}

export const Pages: Component<{ t: Touch }> = (p) => {
  const { t } = p;
  const X_ = createMotion(0, SPRING.page);
  onCleanup(() => X_.dispose());
  let late!: HTMLDivElement;
  let strip!: HTMLDivElement;
  let head!: HTMLElement;
  let bar!: HTMLDivElement;
  let line!: HTMLElement;
  const tabEls = new Map<string, HTMLElement>();
  let tabBox: { x: number; w: number }[] = [];

  const index = (id: string): number => untrack(t.tabs).indexOf(id);
  const [hop, setHop] = createSignal<Hop | null>(null);
  /** The pages in view, or about to be. */
  const [seen, setSeen] = createSignal<string[]>([], { equals: same });
  const [lifted, setLifted] = createSignal(false);
  const live = (id: string): boolean => t.warm() && (id === t.page() || seen().includes(id));
  const seatOf = (i: number): number => {
    const h = hop();
    return h && h.to === i ? h.seat : i;
  };
  const dw = () => untrack(t.L).panel.w;

  /* ---- the line under the tabs ---- */
  const lineAt = (v: number): { transform: string } => {
    const n = tabBox.length;
    if (!n) return { transform: "translateX(0px) scaleX(0)" };
    const h = untrack(hop);
    let a: number;
    let b: number;
    let f: number;
    if (h) {
      a = h.from;
      b = h.to;
      f = Math.min(1, Math.max(0, (v - h.from) / (h.seat - h.from)));
    } else {
      const c = Math.min(n - 1, Math.max(0, v));
      a = Math.floor(c);
      b = Math.min(a + 1, n - 1);
      f = c - a;
    }
    const p0 = tabBox[Math.min(a, n - 1)]!;
    const p1 = tabBox[Math.min(b, n - 1)]!;
    return { transform: `translateX(${(p0.x + (p1.x - p0.x) * f).toFixed(2)}px) scaleX(${((p0.w + (p1.w - p0.w) * f) / 100).toFixed(4)})` };
  };
  const measureTabs = (): void => {
    const pad = untrack(t.L).phone ? 10 : 13;
    tabBox = untrack(t.tabs).map((id) => {
      const el = tabEls.get(id);
      return el ? { x: el.offsetLeft + pad, w: el.offsetWidth - pad * 2 } : { x: 0, w: 0 };
    });
    if (!X_.moving()) line.style.transform = lineAt(X_.value()).transform;
  };
  const showTab = (id: string, smooth: boolean): void => {
    const i = index(id);
    const b = tabBox[i];
    if (!b || bar.scrollWidth <= bar.clientWidth) return;
    bar.scrollTo({ left: b.x + b.w / 2 - bar.clientWidth / 2, behavior: smooth ? "smooth" : "auto" });
  };

  /* ---- turning ---- */
  /** Two pages were seated side by side: back to the real order, unseen. */
  const unhop = (): void => {
    const h = untrack(hop);
    if (!h) return;
    const v = X_.grab();
    const real = v - h.seat + h.to;
    setHop(null);
    X_.set(Math.abs(v - h.seat) < 0.5 ? real : h.to);
  };
  /** `thrown`: let go by a finger at this speed, pages per second. */
  const turn = (i: number, thrown?: number): void => {
    const ids = untrack(t.tabs);
    const id = ids[i];
    if (!id) return;
    const from = index(untrack(t.page));
    if (untrack(hop)) unhop();
    if (!untrack(t.warm)) {
      t.setPage(id);
      X_.set(i);
      return;
    }
    const far = Math.abs(i - from) > 1;
    if (far && !X_.moving()) {
      const seat = from + Math.sign(i - from);
      setSeen([ids[from]!, id]);
      t.ahead.hurry(0);
      setHop({ from, to: i, seat });
      t.setPage(id);
      void X_.to(seat).then(rested);
    } else {
      const [a, b] = [Math.min(from, i, Math.floor(X_.value())), Math.max(from, i, Math.ceil(X_.value()))];
      setSeen(ids.slice(Math.max(0, a), b + 1));
      // On its way before the page changes, or the effect below, which follows
      // changes from outside, would jump there first.
      void X_.to(i, thrown === undefined ? undefined : pageSpring(i - X_.value(), thrown)).then(rested);
      t.setPage(id);
    }
    showTab(id, true);
  };
  const rested = (): void => {
    if (X_.moving() || dragging) return;
    unhop();
    setSeen([]);
  };
  let dragging = false;

  // Turned from outside: a removed page, a request, a card dropped on a tab.
  createEffect(
    on([t.page, t.tabs], ([page]) => {
      const i = index(page);
      if (i < 0 || dragging) return;
      const h = untrack(hop);
      if (h ? h.to === i : X_.target() === i) return;
      if (h) unhop();
      if (untrack(t.warm) && untrack(t.edit) === "board") void X_.to(i).then(rested);
      else X_.set(i);
    }),
  );
  createEffect(
    on(t.ctx.request, (r) => {
      if (r && index(r.tab) >= 0) turn(index(r.tab));
    }),
  );
  createEffect(on([t.tabs, t.L, () => t.ctx.chrome().dashboard.tabs.map((x) => x.label).join("\n"), t.edit], () => queueMicrotask(() => line.isConnected && (measureTabs(), showTab(untrack(t.page), false)))));

  onMount(() => {
    X_.set(Math.max(0, index(untrack(t.page))));
    const offs = [
      X_.track(strip, (v) => ({ transform: `translate3d(${(-v * dw()).toFixed(2)}px, 0, 0)` })),
      X_.track(line, lineAt),
      // No movement of its own: the shelf's numbers land exactly on these.
      t.ctx.open.track(late, (v) => ({ opacity: ramp(0.72, 0.96, v) })),
      t.ctx.open.track(head, (v) => ({ opacity: ramp(0.7, 0.96, v) })),
    ];
    onCleanup(() => offs.forEach((off) => off()));
    createEffect(on(t.L, () => !X_.moving() && X_.set(X_.value()), { defer: true }));
    createEffect(() => {
      void t.L().phone;
      onCleanup(t.bindOpen(head, { scrollEl: () => (untrack(t.L).phone ? undefined : bar) }));
      onCleanup(t.bindOpen(late, { noCatch: true, filter: pullDown }));
    });
    const ro = new ResizeObserver(measureTabs);
    ro.observe(bar);
    onCleanup(() => ro.disconnect());

    // A finger on turning pages holds them, without making scrolling wait for
    // us the way `moving` would.
    const hold = (e: PointerEvent): void => {
      if (!X_.moving() || !e.isPrimary) return;
      X_.grab();
      const letGo = (u: PointerEvent): void => {
        if (u.pointerId !== e.pointerId) return;
        window.removeEventListener("pointerup", letGo);
        window.removeEventListener("pointercancel", letGo);
        // After the drag, if this became one.
        queueMicrotask(() => {
          if (dragging || X_.moving()) return;
          const h = untrack(hop);
          void X_.to(h ? h.seat : index(untrack(t.page))).then(rested);
        });
      };
      window.addEventListener("pointerup", letGo);
      window.addEventListener("pointercancel", letGo);
    };
    strip.addEventListener("pointerdown", hold);

    let x0 = 0;
    let from = 0;
    let max = 0;
    onCleanup(
      bindDrag(strip, {
        axis: "x",
        // The last bit of opening is too small to see: no reason to wait for it.
        filter: () => t.ctx.isOpen() && (!t.ctx.open.moving() || t.ctx.open.value() > 0.97) && !lifted(),
        onStart() {
          dragging = true;
          unhop();
          max = untrack(t.tabs).length - 1;
          x0 = pageUnrubber(X_.grab(), max);
          from = index(untrack(t.page));
        },
        onMove(d) {
          const v = pageRubber(x0 - d.dx / dw(), max);
          const ids = untrack(t.tabs);
          const a = Math.max(0, Math.floor(v));
          setSeen(ids.slice(a, Math.min(ids.length, Math.ceil(v) + 1)));
          t.ahead.hurry(0);
          X_.set(v);
        },
        onEnd(d) {
          dragging = false;
          const x = X_.value();
          // Past an end the pages no longer went at the finger's speed.
          const v = x < 0 || x > max ? 0 : -d.vx / dw();
          turn(landsOnPage({ x, from, travel: -d.dx, speed: -d.vx, max }), v);
        },
      }),
    );
  });

  /** On a phone, pulling down from the very top closes the dashboard. */
  const pullDown = (e: PointerEvent): boolean => {
    if (!untrack(t.L).phone || !untrack(t.ctx.isOpen) || t.ctx.open.moving() || untrack(t.edit)) return false;
    const page = (e.target as Element).closest<HTMLElement>(".ts-page");
    return page?.style.touchAction === "pan-down";
  };

  /* ---- tabs as a place to drop a card ---- */
  let rects: { id: string; r: DOMRect }[] = [];
  let marked: string | null = null;
  t.tabBar.current = {
    measure: () => void (rects = untrack(t.tabs).flatMap((id) => (tabEls.has(id) ? [{ id, r: tabEls.get(id)!.getBoundingClientRect() }] : []))),
    hit: (x, y) => rects.find(({ r }) => x >= r.left && x <= r.right && y >= r.top - 8 && y <= r.bottom)?.id ?? null,
    mark(tab) {
      if (marked) tabEls.get(marked)?.classList.remove("ts-mark");
      if (tab) tabEls.get(tab)?.classList.add("ts-mark");
      marked = tab;
    },
  };

  const label = (id: string) => t.ctx.chrome().dashboard.tabs.find((x) => x.id === id)?.label ?? "";
  const editing = createMemo(() => t.edit() === "board");
  const rank = (id: string): number => {
    const near = Math.abs(index(id) - index(untrack(t.page)));
    return untrack(seen).includes(id) ? 0 : near;
  };

  return (
    <>
      <div ref={late} class="ts-late" classList={{ "ts-up": lifted() }} inert={!t.ctx.isOpen()}>
        <div ref={strip} class="ts-strip" style={{ "--ts-n": t.tabs().length }}>
          <For each={t.tabs()}>
            {(id, i) => <Page t={t} tab={id} left={() => seatOf(i()) * t.L().panel.w} live={() => live(id)} rank={() => rank(id)} still={() => !X_.moving() && !t.ctx.open.moving()} onLift={setLifted} />}
          </For>
        </div>
      </div>
      <header ref={head} class="ts-head" style={{ top: `${t.L().head.top}px`, height: `${t.L().head.h}px` }} inert={!t.ctx.isOpen()}>
        <div
          ref={bar}
          class="ts-tabs"
          role="tablist"
          aria-label="Pages"
          onKeyDown={(e) => {
            const n = t.tabs().length;
            const at = index(t.page());
            const to = { ArrowLeft: at - 1, ArrowRight: at + 1, Home: 0, End: n - 1 }[e.key];
            if (to === undefined || to < 0 || to >= n) return;
            e.preventDefault();
            turn(to);
            tabEls.get(t.tabs()[to]!)?.focus({ preventScroll: true });
          }}
        >
          <For each={t.tabs()}>
            {(id) => (
              <button
                ref={(el) => {
                  tabEls.set(id, el);
                  onCleanup(() => tabEls.delete(id));
                }}
                type="button"
                role="tab"
                id={`ts-tab-${id}`}
                aria-controls={`ts-page-${id}`}
                aria-selected={t.page() === id}
                tabindex={t.page() === id ? 0 : -1}
                onClick={() => (t.page() === id && editing() ? t.setSheet({ kind: "pages" }) : turn(index(id)))}
              >
                {label(id)}
              </button>
            )}
          </For>
          <i ref={line} />
        </div>
        <Show
          when={editing()}
          fallback={
            <>
              <button type="button" class="ts-txt" onClick={() => t.setEdit("board")}>
                Edit
              </button>
              <button type="button" class="ts-ib" aria-label="Close dashboard" onClick={() => t.open(false)}>
                <X size={22} />
              </button>
            </>
          }
        >
          <button type="button" class="ts-ib ts-slim" aria-label="Pages and layouts" onClick={() => t.setSheet({ kind: "pages" })}>
            <Files size={20} />
          </button>
          <button type="button" class={t.L().phone ? "ts-ib ts-slim" : "ts-txt"} aria-label="Add a value" onClick={() => t.setSheet({ kind: "add", tab: t.page() })}>
            {t.L().phone ? <Plus size={22} /> : "Add"}
          </button>
          <button type="button" class="ts-txt ts-on" onClick={() => t.setEdit("")}>
            Done
          </button>
        </Show>
      </header>
    </>
  );
};
