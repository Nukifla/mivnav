// The planner's frame. Along the bottom the panel: one number moves it, the px
// of it that show, and the plate behind is larger than that, so only
// transforms change on the way. On a phone the search and the departures take
// its place; elsewhere they stand beside the chart. At the top left the title
// with the stops behind it, and from the top edge the bar of the moment.

import { batch, createEffect, createMemo, createSignal, on, onCleanup, onMount, Show, untrack, type JSX } from "solid-js";
import { dismissTopBackLayer, useBackDismiss } from "../../../../core/chrome/backStack";
import { alarmsLow, cover, coverBut, setCover, trackCover, type Cover } from "../../../../core/shell/geometry";
import { bindDrag, createMotion, SPRING } from "../../../../core/shell/motion";
import type { PlannerCtx } from "../ctx";
import { bindPlannerKeys } from "../parts/keys";
import { leaveSearch } from "../parts/pick";
import { bindPlay } from "../parts/play";
import { PlannerMenu } from "../parts/PlannerMenu";
import { SearchView } from "../parts/SearchView";
import { Strip } from "./Actions";
import { Title } from "./Head";
import { landing, LEAVE_WIDTH, leavesSearch, leaveSize, openSize, pulledPast, restSize, searchSize, share, SIDE_WIDTH, TITLE_H, type SheetSizes, type View } from "./layout";
import { Leave } from "./Leave";
import { Live } from "./Live";
import { createSheetModel } from "./model";
import { More, Panel } from "./Panel";
import { Timetable } from "./Timetable";
import { Tools } from "./Tools";
import "./sheet.css";

/** Leaving, it is nearly the size of the dashboard's shelf by now. */
const FADE_AFTER_MS = 210;
/** A thrown list loses its speed at this rate, per second. */
const FRICTION = 3.6;
const SLOW = 12;
/** What the rest of the shell may take before the planner goes over it. */
const LEAST = { w: 560, h: 380 };

const px = (v: number): string => `${+v.toFixed(2)}px`;

export default function Sheet(p: { ctx: PlannerCtx }): JSX.Element {
  const ctx = p.ctx;
  const { planner, ui } = ctx;
  const m = createSheetModel(ctx);
  let root!: HTMLElement;
  let probe!: HTMLDivElement;
  let plate!: HTMLDivElement;
  let head!: HTMLDivElement;
  let body!: HTMLDivElement;
  let inner!: HTMLDivElement;
  let leave: HTMLDivElement | undefined;
  let side!: HTMLDivElement;

  const [pane, setPane] = createSignal({ w: 0, h: 0 }, { equals: (a, b) => a.w === b.w && a.h === b.h });
  const [safe, setSafe] = createSignal({ top: 0, bottom: 0 }, { equals: (a, b) => a.top === b.top && a.bottom === b.bottom });
  const [headH, setHeadH] = createSignal(180);
  const [bodyH, setBodyH] = createSignal(0);
  const [leaveH, setLeaveH] = createSignal(0);
  const [searchH, setSearchH] = createSignal(430);
  const [typing, setTyping] = createSignal(false);
  /** Mounted and hidden, until it has somewhere to come from. */
  const [shown, setShown] = createSignal(false);
  const view = createMemo<View>(() => (m.view() === "search" ? "search" : m.leaving() ? "leave" : "route"));
  /** What can be used, as of the last time it stood still: `inert` restyles
   * everything inside, too dear for the first frame of a movement. A press on a
   * moving sheet only catches it, so nothing is lost. */
  const [usable, setUsable] = createSignal<{ open: boolean; more: boolean; view: View }>({ open: false, more: false, view: "search" }, { equals: (a, b) => a.open === b.open && a.more === b.more && a.view === b.view });

  /** The part of the pane it has to itself: beside the dashboard's own strip,
   * except on a phone, where it takes the shelf's place. */
  const area = createMemo(
    () => {
      const none = { left: 0, right: 0, bottom: 0 };
      if (m.phone()) return none;
      cover();
      const c = coverBut("planner");
      const { w, h } = pane();
      const fits = w - c.left - c.right >= LEAST.w && h - c.bottom >= LEAST.h;
      return fits ? { left: c.left, right: c.right, bottom: c.bottom } : none;
    },
    { left: 0, right: 0, bottom: 0 },
    { equals: (a, b) => a.left === b.left && a.right === b.right && a.bottom === b.bottom },
  );
  const width = createMemo(() => pane().w - area().left - area().right);
  /** The home bar is under the dashboard's strip already. */
  const under = (): number => (area().bottom > 0 ? 0 : safe().bottom);

  const sizes = createMemo<SheetSizes>(() => ({
    device: m.device(),
    view: view(),
    more: m.more() && m.planned() && !m.problem(),
    typing: typing(),
    h: pane().h - area().bottom,
    head: headH(),
    body: bodyH(),
    leave: leaveH(),
    safeBottom: under(),
  }));
  const rest = createMemo(() => restSize(sizes()));
  const openH = createMemo(() => openSize(sizes()));
  const searchTall = createMemo(() => searchSize(sizes()));

  const refresh = (): void => void untrack(() => setUsable({ open: planner.open(), more: sizes().more, view: view() }));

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
  /** What a phone's shelf covers: the panel starts and ends on top of it. */
  let shelf = 0;
  createEffect(() => {
    const c = cover();
    if (!planner.open() && !untrack(shown)) shelf = untrack(m.phone) ? c.bottom : 0;
  });

  /** What stands at the edges besides the panel. */
  const edges = createMemo<Partial<Cover>>(() => {
    if (m.phone()) return m.view() === "route" ? { top: TITLE_H + safe().top } : {};
    if (m.view() === "search") return m.tablet() ? { right: area().right + SIDE_WIDTH } : { left: area().left + SIDE_WIDTH };
    const left = m.open() ? { left: area().left + SIDE_WIDTH } : {};
    return m.leaving() ? { ...left, right: area().right + LEAVE_WIDTH } : left;
  }, {}, { equals: (a, b) => a.top === b.top && a.left === b.left && a.right === b.right });
  const coverAt = (v: number): Partial<Cover> => untrack(() => ({ ...edges(), bottom: v > 0 ? v + area().bottom : 0 }));
  const settle = (velocity?: number): void => {
    const to = untrack(rest);
    setCover("planner", coverAt(to));
    void vis.to(to, velocity === undefined ? undefined : { velocity });
  };

  const measure = (): void => {
    batch(() => {
      setPane({ w: root.clientWidth, h: root.clientHeight });
      const s = getComputedStyle(probe);
      setSafe({ top: parseFloat(s.paddingTop) || 0, bottom: parseFloat(s.paddingBottom) || 0 });
      setHeadH(head.offsetHeight);
      setBodyH(inner.offsetHeight);
      if (leave) setLeaveH(leave.offsetHeight);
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

  const ro = new ResizeObserver(() => measure());
  onCleanup(() => ro.disconnect());

  onMount(() => {
    onCleanup(vis.track(plate, (v) => ({ transform: `translate3d(0px, ${px(-v)}, 0)` })));
    onCleanup(fade.track(root, (v) => ({ opacity: v })));
    onCleanup(trackCover("planner", vis, (v) => (untrack(shown) ? coverAt(v) : {})));

    // Under a finger too: nothing moves for it then, and a size missed here
    // (the keyboard on its way out) would stay wrong.
    for (const el of [root, head, inner]) ro.observe(el);

    // Leaving, it still looks usable but is not.
    const block = (e: Event): void => {
      if (untrack(planner.open)) return;
      e.preventDefault();
      e.stopPropagation();
    };
    root.addEventListener("click", block, true);
    createEffect(on(planner.open, (now, was) => (now ? enter() : was && exit())));
    createEffect(
      on([rest, m.device, edges, area], ([, device], was) => {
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
      sizes();
      if (m.pc() || !untrack(vis.moving)) refresh();
    });
  });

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
      let list: HTMLElement | null = null;
      let scroll = 0;
      let most = 0;
      let raw = 0;
      let last = 0;
      const top = (): number => untrack(() => (view() === "search" ? searchTall() : view() === "leave" && m.phone() ? rest() : openH()));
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
        turned = false;
        const v = vis.value();
        if (list && v >= top() - 1 && scroll > 0) {
          // Caught on its way down and pulled up again.
          if (view() === "route" && !ui.more()) ui.setMore(true);
          settle(0);
          return throwList(list, -speed);
        }
        if (view() === "search") return leavesSearch(v, speed, top()) ? back() : settle(speed);
        if (view() === "leave" && m.phone()) {
          if (leavesSearch(v, speed, top())) ui.setLeaving(false);
          return settle(speed);
        }
        const was = ui.more() ? "open" : "closed";
        const to = !m.planned() || m.problem() ? "closed" : landing({ was, v, speed, open: top(), closed: untrack(() => restSize({ ...sizes(), more: false })) });
        if (to !== was) ui.setMore(to === "open");
        settle(speed);
      };
      const off = bindDrag(plate, {
        axis: "y",
        touchOnly: true,
        moving: () => vis.moving() && planner.open(),
        filter: (e) => {
          cancelAnimationFrame(frame);
          return !(e.target as Element).closest("[role=slider], .ps-wm");
        },
        onStart(d) {
          hand = true;
          // Not the search's list while that is still fading out over the route.
          list = (d.event.target as Element).closest<HTMLElement>(view() === "search" ? ".pl-scroll" : view() === "leave" && m.phone() ? ".ps-leave" : ".ps-body");
          scroll = list?.scrollTop ?? 0;
          most = list ? list.scrollHeight - list.clientHeight : 0;
          last = 0;
          raw = vis.grab();
          turned = true;
        },
        onMove(d) {
          const step = d.dy - last;
          last = d.dy;
          if (list) {
            const next = share({ d: step, scroll, most, v: raw, top: top() });
            if (next.scroll !== scroll) list.scrollTop = scroll = next.scroll;
            // The list has an end; the sheet does not stretch for it.
            raw = Math.min(next.v, top());
          } else raw -= step;
          vis.set(pulledPast(raw, top()));
        },
        onEnd: (d) => done(-d.vy),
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
  useBackDismiss(() => inRoute() && ui.more() && !m.pc(), () => ui.setMore(false));
  useBackDismiss(() => inRoute() && ui.sheet() === "open", () => m.setOpen(false));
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
  useBackDismiss(() => inRoute() && ui.leaving(), () => ui.setLeaving(false));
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
  bindPlay(ctx);

  const search = (): JSX.Element => <SearchView ctx={ctx} onHeight={setSearchH} onTyping={setTyping} />;
  const departures = (): JSX.Element => (
    <div
      ref={(el) => {
        leave = el;
        ro.observe(el);
        onCleanup(() => {
          ro.unobserve(el);
          leave = undefined;
        });
      }}
    >
      <Leave m={m} />
    </div>
  );
  const sideOn = (): boolean => m.view() === "route" && planner.open();
  const listed = (): boolean => m.open() || m.card() !== null;

  return (
    <div class="ps-root" data-device={m.device()} data-gone={shown() ? undefined : ""}>
      <section ref={root} class="ps" data-device={m.device()} aria-label="Plan a route" inert={!usable().open}>
        <div ref={probe} class="ps-probe" />
        <div class="ps-area" style={{ left: px(area().left), right: px(area().right), bottom: px(area().bottom) }}>
          <div ref={plate} class="ps-plate" data-view={view()}>
            <div class="ps-v ps-route" classList={{ on: m.phone() ? view() === "route" : view() !== "search" }} inert={m.phone() ? usable().view !== "route" : usable().view === "search"} style={{ height: px(openH()) }}>
              <Show when={m.planned() && !m.problem()}>
                <button type="button" class="ps-pull" aria-label={m.more() ? "Less about the route" : "More about the route"} aria-expanded={m.more()} onClick={() => m.toggleMore()} />
              </Show>
              <div ref={head} class="ps-head">
                <Panel m={m} width={width} />
              </div>
              <div ref={body} class="ps-body" inert={!usable().more}>
                <div ref={inner}>
                  <More m={m} width={width} />
                </div>
              </div>
            </div>
            <Show when={m.phone()}>
              <div class="ps-v ps-over ps-leave" classList={{ on: view() === "leave" }} inert={usable().view !== "leave"} style={{ height: px(leaveSize(sizes())) }}>
                {departures()}
              </div>
              <div class="ps-v ps-over ps-search" classList={{ on: view() === "search" }} inert={usable().view !== "search"} style={{ height: px(searchTall()) }}>
                {search()}
              </div>
            </Show>
          </div>
          <Show when={!m.phone()}>
            <div
              class="ps-beside"
              classList={{ on: m.view() === "search" && planner.open() }}
              inert={m.view() !== "search"}
              style={{ height: m.tablet() ? "100%" : px(Math.min(pane().h - area().bottom - 16, searchH())) }}
            >
              {search()}
            </div>
            <div class="ps-pop" classList={{ on: view() === "leave" && planner.open() }} inert={view() !== "leave"} style={{ bottom: px(rest()), "max-height": px(pane().h - area().bottom - rest() - 8) }}>
              {departures()}
            </div>
          </Show>
        </div>
        <div class="ps-corner" classList={{ on: sideOn(), listed: listed() }} inert={!sideOn()} style={{ left: px(area().left), top: px(alarmsLow()), "max-height": m.phone() ? "62%" : px(pane().h - area().bottom - rest() - alarmsLow() - 12) }}>
          <Title m={m} />
          <div ref={side} class="ps-side">
            <Show when={m.card()}>
              <Strip m={m} />
            </Show>
            <div class="ps-list" hidden={!m.open()}>
              <Timetable m={m} body={() => side} />
              <Tools m={m} />
            </div>
          </div>
        </div>
        <Live m={m} />
      </section>
      <PlannerMenu ctx={ctx} />
    </div>
  );
}
