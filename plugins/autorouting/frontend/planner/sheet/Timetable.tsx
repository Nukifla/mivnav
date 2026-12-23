// The stops with the route's own line beside them.

import ChevronDown from "lucide-solid/icons/chevron-down";
import Grip from "lucide-solid/icons/grip-vertical";
import { createEffect, createMemo, For, on, onCleanup, onMount, Show, untrack, type JSX } from "solid-js";
import { prefersReducedMotion } from "../../../../../frontend/src/core/media";
import { clock } from "../parts/format";
import { LeaveSlider } from "../parts/LeaveSlider";
import { openSearch } from "../parts/pick";
import type { PlanStop } from "../types";
import { LegActions, StopActions } from "./Actions";
import { Moon } from "./bits";
import type { SheetModel } from "./model";
import { createReorder, type Reorder } from "./reorder";
import { lineKind, placeName, stopLine } from "./text";

function Start(p: { m: SheetModel; stop: PlanStop }): JSX.Element {
  const m = p.m;
  const depart = (): number => m.departMs() ?? m.now();
  const name = (): string => (p.stop.boat ? "Boat" : placeName(p.stop));
  return (
    <Show
      when={!m.sailing()}
      fallback={
        <div class="ps-main">
          <div class="ps-what">
            <b>The boat</b>
          </div>
        </div>
      }
    >
      <div class="ps-main ps-from">
        <button
          type="button"
          class="ps-start"
          data-stop={p.stop.id}
          aria-label={`From ${p.stop.boat ? "the boat" : placeName(p.stop)}. Start elsewhere`}
          onClick={() => openSearch(m.ctx, { kind: "from" })}
        >
          <span>From</span>
          <b>{name()}</b>
          <ChevronDown size={14} />
        </button>
        <Show
          when={m.departMs() !== null}
          fallback={
            <span class="ps-t">
              <small>leave now</small>
              {clock(depart())}
            </span>
          }
        >
          <button type="button" class="ps-now" onClick={() => m.planner.setDepart(null)}>
            Now
          </button>
          <span class="ps-t">
            <Show when={m.days(depart()) > 0}>
              <small>tomorrow</small>
            </Show>
            {clock(depart())}
          </span>
        </Show>
      </div>
      <div class="ps-leave">
        <LeaveSlider ctx={m.ctx} />
      </div>
    </Show>
  );
}

function Row(p: { m: SheetModel; id: string; order: Reorder; body: () => HTMLElement }): JSX.Element {
  const m = p.m;
  let el!: HTMLDivElement;
  const index = createMemo((was: number) => {
    const i = m.ids().indexOf(p.id);
    return i < 0 ? was : i;
  }, 0);
  const stop = createMemo<PlanStop>((was) => m.stops().find((s) => s.id === p.id) ?? was, untrack(m.stops).find((s) => s.id === p.id)!);
  const last = (): boolean => index() > 0 && index() === m.ids().length - 1;
  const movable = (): boolean => index() > 0 && m.ids().length > 2;
  const into = createMemo(() => (index() > 0 ? m.legs()[index() - 1] : undefined));
  const sub = createMemo(() => {
    const l = into();
    return l ? stopLine(l, m.legSecs(index() - 1), stop().stayMin, !!stop().name && !stop().name.startsWith("Off ")) : { text: "", warn: "" };
  });
  const eta = createMemo(() => m.mark(index())?.etaMs);
  const day = (): number => (eta() === undefined ? 0 : m.days(eta()!));
  const dark = createMemo(() => index() > 0 && m.darkAt(index()));
  const picked = createMemo(() => {
    const s = m.selection();
    if (!s || !m.open()) return null;
    if ("stop" in s) return s.stop === p.id ? "stop" : null;
    return "leg" in s && index() > 0 && s.leg === index() - 1 ? "leg" : null;
  });

  onMount(() => {
    onCleanup(p.order.add(p.id, el));
    onCleanup(
      p.order.bind(el, p.id, (e) => {
        const t = e.target as Element;
        if (!movable()) return false;
        return !!t.closest(".ps-grip") || (e.pointerType === "mouse" && m.pc() && !!t.closest(".ps-main"));
      }),
    );
    // The list scrolls under the row; only the grip keeps the finger.
    el.style.touchAction = "";
  });
  createEffect(
    on(picked, (now) => {
      if (!now) return;
      // Once it has its height.
      requestAnimationFrame(() => {
        const body = p.body();
        const r = el.getBoundingClientRect();
        const b = body.getBoundingClientRect();
        const by = r.bottom > b.bottom ? Math.min(r.bottom - b.bottom + 6, r.top - b.top) : r.top < b.top ? r.top - b.top : 0;
        if (by) body.scrollBy({ top: by, behavior: prefersReducedMotion() ? "auto" : "smooth" });
      });
    }),
  );

  const point = (over: boolean): void => {
    if (m.pc()) m.ui.setHot(over && index() > 0 ? { stop: p.id, leg: index() - 1 } : null);
  };
  return (
    <div
      ref={el}
      class="ps-st"
      classList={{ mv: movable(), end: last(), quiet: stop().quiet && !last() }}
      onMouseEnter={() => point(true)}
      onMouseLeave={() => point(false)}
    >
      <Show when={index() > 0}>
        <u class="into" data-line={lineKind(into())} />
      </Show>
      <Show when={!last()}>
        <u class="out" data-line={lineKind(m.legs()[index()])} />
      </Show>
      <i class="ps-dot" />
      <Show when={index() > 0} fallback={<Start m={m} stop={stop()} />}>
        <button
          type="button"
          class="ps-main"
          data-stop={p.id}
          aria-expanded={picked() === "stop"}
          onClick={() => m.ui.select({ stop: p.id })}
        >
          <div class="ps-what">
            <b>{placeName(stop())}</b>
            <span>
              {sub().text}
              {sub().text && sub().warn ? " " : ""}
              <em>{sub().warn}</em>
            </span>
          </div>
          <Show when={into()?.state !== "none" && eta() !== undefined}>
            <span class="ps-t" classList={{ dark: dark() }}>
              <Show when={dark() && day() < 1}>
                <Moon />
              </Show>
              {clock(eta()!)}
              <Show when={day() > 0}>
                <small>+{day()}</small>
              </Show>
            </span>
          </Show>
        </button>
      </Show>
      <Show when={movable()}>
        <span class="ps-grip" aria-hidden="true">
          <Grip size={m.pc() ? 15 : 19} />
        </span>
      </Show>
      <Show when={picked()}>
        <div class="ps-in2">
          <Show when={index() > 0}>
            <LegActions m={m} leg={index() - 1} />
          </Show>
          <Show when={picked() === "stop"}>
            <StopActions m={m} stop={stop()} index={index()} />
          </Show>
        </div>
      </Show>
    </div>
  );
}

export function Timetable(p: { m: SheetModel; body: () => HTMLElement }): JSX.Element {
  const m = p.m;
  let list!: HTMLDivElement;
  const order = createReorder({
    get list() {
      return list;
    },
    get scroller() {
      return p.body();
    },
    ids: () => untrack(m.ids),
    move: (from, to) => m.planner.moveStop(from, to),
    onLift: () => {
      m.ui.select(null);
      m.ui.setHot(null);
    },
  });
  onCleanup(() => order.dispose());
  createEffect(
    on(m.ids, (now, was) => {
      // A new plan is just there; only a changed one moves.
      if (was && now.length) order.changed(was, now, was.length > 1 && was.some((id) => now.includes(id)) && untrack(m.open) && untrack(m.view) === "route" && untrack(m.planner.open));
    }),
  );
  return (
    <div ref={list} class="ps-sts" role="group" aria-label="Timetable">
      <For each={m.ids()}>{(id) => <Row m={m} id={id} order={order} body={p.body} />}</For>
    </div>
  );
}
