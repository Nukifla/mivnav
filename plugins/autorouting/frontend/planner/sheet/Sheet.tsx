// The sheet: from the bottom of a phone, the right of a tablet, the top left
// corner of a PC. One number moves it, the px of it that show; the plate behind
// is always larger than that, so only transforms change on the way.

import { batch, createEffect, createMemo, createSignal, on, onCleanup, onMount, Show, untrack, type JSX } from "solid-js";
import { dismissTopBackLayer, useBackDismiss } from "../../../../../frontend/src/core/chrome/backStack";
import { cover, setCover, trackCover, type Cover } from "../../../../../frontend/src/core/shell/geometry";
import { bindDrag, createMotion, SPRING } from "../../../../../frontend/src/core/shell/motion";
import type { PlannerCtx } from "../ctx";
import { bindPlannerKeys } from "../parts/keys";
import { leaveSearch } from "../parts/pick";
import { PlannerMenu } from "../parts/PlannerMenu";
import { SearchView } from "../parts/SearchView";
import { Head, OwnRow, Slim } from "./Head";
import { landing, leavesSearch, openSize, PC_WIDTH, pulledPast, restSize, searchSize, share, TABLET_BAR, TABLET_OPEN, type SheetSizes } from "./layout";
import { createSheetModel } from "./model";
import { Timetable } from "./Timetable";
import { Tools } from "./Tools";
import "./sheet.css";

/** Leaving, it is nearly the size of the dashboard's shelf by now. */
const FADE_AFTER_MS = 210;
/** A thrown list loses its speed at this rate, per second. */
const FRICTION = 3.6;
const SLOW = 12;

const px = (v: number): string => `${+v.toFixed(2)}px`;

export default function Sheet(p: { ctx: PlannerCtx }): JSX.Element {
  const ctx = p.ctx;
  const { planner, ui } = ctx;
  const m = createSheetModel(ctx);
  let root!: HTMLElement;
  let probe!: HTMLDivElement;
  let plate!: HTMLDivElement;
  let still!: HTMLDivElement;
  let head!: HTMLDivElement;
  let body!: HTMLDivElement;
  let inner!: HTMLDivElement;
  let slim!: HTMLDivElement;
  let main!: HTMLDivElement;

  const [pane, setPane] = createSignal({ w: 0, h: 0 }, { equals: (a, b) => a.w === b.w && a.h === b.h });
  const [safe, setSafe] = createSignal({ right: 0, bottom: 0 }, { equals: (a, b) => a.right === b.right && a.bottom === b.bottom });
  const [headH, setHeadH] = createSignal(98);
  const [bodyH, setBodyH] = createSignal(0);
  const [searchH, setSearchH] = createSignal(430);
  const [typing, setTyping] = createSignal(false);
  /** Mounted and hidden, until it has somewhere to come from. */
  const [shown, setShown] = createSignal(false);
  /** What can be used, as of the last time it stood still: `inert` restyles
   * everything inside, too dear for the first frame of a movement. A press on a
   * moving sheet only catches it, so nothing is lost. */
  const [usable, setUsable] = createSignal({ open: false, shut: true, view: "search" }, { equals: (a, b) => a.open === b.open && a.shut === b.shut && a.view === b.view });

  const sizes = createMemo<SheetSizes>(() => ({
    device: m.device(),
    view: m.view(),
    open: m.open(),
    typing: typing(),
    h: pane().h,
    head: headH(),
    body: bodyH(),
    search: searchH(),
    safeRight: safe().right,
    safeBottom: safe().bottom,
  }));
  const rest = createMemo(() => restSize(sizes()));
  const openH = createMemo(() => openSize(sizes()));
  const searchTall = createMemo(() => searchSize(sizes()));
  const shut = createMemo(() => m.view() === "route" && !m.open());

  const refresh = (): void => void untrack(() => setUsable({ open: planner.open(), shut: shut(), view: m.view() }));

  // ── The movement ──
  const vis = createMotion(0, SPRING.sheet);
  const fade = createMotion(0, SPRING.snap);
  vis.onRest(refresh);
  onCleanup(() => {
    vis.dispose();
    fade.dispose();
    setCover("planner", null);
  });
  let hand = false;
  let leaving: ReturnType<typeof setTimeout> | undefined;
  /** What the dashboard's shelf covers: the sheet starts and ends on top of it. */
  let shelf = 0;
  createEffect(() => {
    const c = cover();
    if (!planner.open() && !untrack(shown)) shelf = untrack(m.phone) ? c.bottom : untrack(m.tablet) ? c.right : 0;
  });

  const coverAt = (v: number): Partial<Cover> =>
    untrack(m.phone) ? { bottom: v } : untrack(m.tablet) ? { right: v } : { left: Math.min(PC_WIDTH, v * 4) };
  const settle = (velocity?: number): void => {
    const to = untrack(rest);
    setCover("planner", coverAt(to));
    void vis.to(to, velocity === undefined ? undefined : { velocity });
  };

  const measure = (): void => {
    batch(() => {
      setPane({ w: root.clientWidth, h: root.clientHeight });
      const s = getComputedStyle(probe);
      setSafe({ right: parseFloat(s.paddingRight) || 0, bottom: parseFloat(s.paddingBottom) || 0 });
      setHeadH(head.offsetHeight);
      setBodyH(inner.offsetHeight);
    });
  };

  const enter = (): void => {
    clearTimeout(leaving);
    if (!untrack(shown)) {
      // Everything it shows is in place: the only reading, before it moves.
      measure();
      vis.set(shelf);
      fade.set(shelf > 0 ? 0 : 1);
      setShown(true);
    }
    void fade.to(1);
    settle();
  };
  const exit = (): void => {
    setCover("planner", null);
    const gone = (): void => {
      if (untrack(planner.open)) return;
      setShown(false);
      fade.set(0);
      vis.set(0);
    };
    void vis.to(shelf).then(() => shelf === 0 && gone());
    if (shelf > 0) leaving = setTimeout(() => void fade.to(0).then(gone), FADE_AFTER_MS);
  };

  onMount(() => {
    onCleanup(
      vis.track(plate, (v) => ({
        transform: m.phone() ? `translate3d(0px, ${px(-v)}, 0)` : m.tablet() ? `translate3d(${px(-v)}, 0px, 0)` : `translate3d(0px, ${px(v)}, 0)`,
      })),
    );
    // A PC's panel grows downwards: its edge moves, what is in it does not.
    onCleanup(vis.track(still, (v) => ({ transform: m.pc() ? `translate3d(0px, ${px(-v)}, 0)` : "translate3d(0px, 0px, 0)" })));
    onCleanup(vis.track(slim, (v) => ({ opacity: m.tablet() ? 1 - wide(v) : 0 })));
    onCleanup(vis.track(main, (v) => ({ opacity: m.tablet() ? wide(v) : 1 })));
    onCleanup(fade.track(root, (v) => ({ opacity: v })));
    onCleanup(trackCover("planner", vis, (v) => (untrack(shown) ? coverAt(v) : {})));

    // Under a finger too: nothing moves for it then, and a size missed here
    // (the keyboard on its way out) would stay wrong.
    const ro = new ResizeObserver(measure);
    for (const el of [root, head, inner]) ro.observe(el);
    onCleanup(() => ro.disconnect());

    // Leaving, it still looks usable but is not.
    const block = (e: Event): void => {
      if (untrack(planner.open)) return;
      e.preventDefault();
      e.stopPropagation();
    };
    root.addEventListener("click", block, true);
    createEffect(on(planner.open, (now, was) => (now ? enter() : was && exit())));
    createEffect(
      on([rest, m.device], ([, device], was) => {
        if (!untrack(planner.open) || hand) return;
        // Another shape of screen: just be there.
        if (was && was[1] !== device) vis.set(untrack(rest));
        settle();
      }, { defer: true }),
    );
    // After those two, which start the movement. A mouse clicks at once, and
    // focus goes into the sheet: no waiting there.
    createEffect(() => {
      planner.open();
      shut();
      m.view();
      if (m.pc() || !untrack(vis.moving)) refresh();
    });
  });
  /** Between the bar (0) and the panel (1) of a tablet. */
  const wide = (v: number): number => Math.min(1, Math.max(0, ((v - untrack(safe).right - TABLET_BAR) / (TABLET_OPEN - TABLET_BAR)) * 1.6 - 0.1));

  // On a tablet something tapped on the chart is offered inside the panel.
  createEffect(
    on(ui.selection, (s) => {
      if (s && m.tablet() && ui.view() === "route" && ui.sheet() === "closed") ui.setSheet("open");
    }, { defer: true }),
  );
  // After a pick with the keyboard, Enter goes.
  createEffect(
    on(ui.view, (v) => {
      if (v === "route" && m.pc() && planner.open()) requestAnimationFrame(() => root.querySelector<HTMLElement>("[data-planner-go]")?.focus({ preventScroll: true }));
    }, { defer: true }),
  );
  createEffect(on([m.view, m.title], () => (body.scrollTop = 0), { defer: true }));

  // ── A finger on it ──
  onMount(() => {
    createEffect(() => {
      const device = m.device();
      if (device === "pc") return;
      const phone = device === "phone";
      let list: HTMLElement | null = null;
      let scroll = 0;
      let most = 0;
      let raw = 0;
      let last = 0;
      const top = (): number => untrack(() => (ui.view() === "search" ? searchTall() : openH()));
      let frame = 0;
      let turned = false;
      const throwList = (el: HTMLElement, speed: number): void => {
        let v = speed;
        let at = scroll;
        let was = performance.now();
        const step = (now: number): void => {
          const dt = Math.min(0.05, Math.max(0, now - was) / 1000);
          was = now;
          at = Math.max(0, Math.min(most, at - v * dt));
          v *= Math.exp(-dt * FRICTION);
          el.scrollTop = at;
          if (Math.abs(v) > SLOW && at > 0 && at < most) frame = requestAnimationFrame(step);
        };
        frame = requestAnimationFrame(step);
      };
      const done = (speed: number): void => {
        hand = false;
        const v = vis.value();
        if (list && v >= top() - 1 && scroll > 0) {
          // Caught on its way down and pulled up again.
          if (ui.view() === "route" && ui.sheet() === "closed") m.setOpen(true);
          settle(0);
          return throwList(list, -speed);
        }
        if (ui.view() === "search") return leavesSearch(v, speed, top()) ? back() : settle(speed);
        const was = ui.sheet();
        const to = planner.stops().length < 2 ? "closed" : landing({ was, v, speed, open: top(), closed: untrack(() => restSize({ ...sizes(), open: false })) });
        turned = false;
        if (to !== was) m.setOpen(to === "open");
        settle(speed);
      };
      const off = bindDrag(plate, {
        axis: phone ? "y" : "x",
        touchOnly: true,
        moving: () => vis.moving() && planner.open(),
        filter: (e) => {
          cancelAnimationFrame(frame);
          return !(e.target as Element).closest(".ps-grip, [role=slider]");
        },
        onStart(d) {
          hand = true;
          // Not the search's list while that is still fading out over the route.
          list = phone ? (d.event.target as Element).closest<HTMLElement>(ui.view() === "search" ? ".pl-scroll" : ".ps-body") : null;
          scroll = list?.scrollTop ?? 0;
          most = list ? list.scrollHeight - list.clientHeight : 0;
          last = 0;
          raw = vis.grab();
          turned = true;
        },
        onMove(d) {
          const now = phone ? d.dy : d.dx;
          const step = now - last;
          last = now;
          if (list) {
            const next = share({ d: step, scroll, most, v: raw, top: top() });
            if (next.scroll !== scroll) list.scrollTop = scroll = next.scroll;
            // The list has an end; the sheet does not stretch for it.
            raw = Math.min(next.v, top());
          } else raw -= step;
          vis.set(pulledPast(raw, top()));
        },
        onEnd: (d) => done(-(phone ? d.vy : d.vx)),
        onCancel: () => turned && done(0),
      });
      onCleanup(() => {
        cancelAnimationFrame(frame);
        hand = false;
        off();
      });
    });
  });

  // ── Back and Escape, lowest first ──
  const back = (): void => {
    if (!leaveSearch(ctx)) planner.close();
  };
  const on_ = planner.open;
  const inRoute = (): boolean => on_() && ui.view() === "route";
  useBackDismiss(() => inRoute() && m.phone() && ui.sheet() === "open", () => m.setOpen(false));
  useBackDismiss(() => inRoute() && ui.byHand(), () => m.hand());
  useBackDismiss(
    () => inRoute() && (ui.selection() !== null || ui.spot() !== null || ui.at() !== null),
    () =>
      batch(() => {
        ui.select(null);
        ui.setAt(null);
        ui.setSpot(null);
      }),
  );
  useBackDismiss(() => inRoute() && m.box() !== null, () => m.setBox(null));
  useBackDismiss(() => on_() && ui.view() === "search" && planner.stops().length > 1, back);
  const onEscape = (e: KeyboardEvent): void => {
    if (e.key !== "Escape" || e.defaultPrevented || e.isComposing || !untrack(on_)) return;
    // A dialog or the palette on top closes first, by the app's own key.
    if (document.querySelector('[aria-modal="true"]')) return;
    e.preventDefault();
    e.stopPropagation();
    if (!dismissTopBackLayer()) planner.close();
  };
  document.addEventListener("keydown", onEscape);
  onCleanup(() => document.removeEventListener("keydown", onEscape));
  bindPlannerKeys(ctx);

  return (
    <div class="ps-root" data-device={m.device()} data-gone={shown() ? undefined : ""}>
      <section
        ref={root}
        class="ps"
        data-device={m.device()}
        data-shut={shut() ? "" : undefined}
        aria-label="Plan a route"
        inert={!usable().open}
      >
        <div ref={probe} class="ps-probe" />
        <div ref={plate} class="ps-plate">
          <div ref={still} class="ps-still">
            <Show when={!m.pc() && m.view() === "route" && m.planned()}>
              <button type="button" class="ps-pull" aria-label={m.open() ? "Close the timetable" : "Open the timetable"} aria-expanded={m.open()} onClick={() => m.toggle()} />
            </Show>
            <div
              ref={main}
              class="ps-v ps-route"
              classList={{ on: m.view() === "route" }}
              inert={usable().view !== "route" || (m.tablet() && usable().shut)}
              style={{ height: m.tablet() ? "100%" : px(openH()) }}
            >
              <div ref={head} class="ps-head">
                <Head m={m} />
              </div>
              <div ref={body} class="ps-body" inert={usable().shut}>
                <div ref={inner}>
                  <Timetable m={m} body={() => body} />
                  <Tools m={m} />
                </div>
              </div>
              <Show when={m.tablet()}>
                <OwnRow m={m} />
              </Show>
            </div>
            <div ref={slim} class="ps-slim" inert={!m.tablet() || !usable().shut}>
              <Show when={m.tablet()}>
                <Slim m={m} />
              </Show>
            </div>
            <div class="ps-v ps-search" classList={{ on: m.view() === "search" }} inert={usable().view !== "search"} style={{ height: m.tablet() ? "100%" : px(searchTall()) }}>
              <SearchView ctx={ctx} onHeight={setSearchH} onTyping={setTyping} />
            </div>
          </div>
        </div>
      </section>
      <PlannerMenu ctx={ctx} />
    </div>
  );
}
