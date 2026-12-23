// "Where to?": the route to the one place the mouse or a held finger points at.
// One question on its way at a time, always for the newest place.

import { createEffect, createSignal, untrack, type Accessor } from "solid-js";
import type { GeoPoint } from "../../../../../frontend/src/core/chrome/geo";
import type { PlannerCtx } from "../ctx";
import { clock, nm1 } from "../parts/format";
import type { Place, Preview } from "../types";
import type { Live } from "./live";

export interface Aim {
  to(at: GeoPoint, touch: boolean): void;
  /** `picked`: the place became the target, the line hands over to the plan. */
  stop(picked?: boolean): void;
  /** The preview on the chart is this one's, not the list's. */
  readonly active: Accessor<boolean>;
}

/** What the search is for, as a question; null: nothing to show yet. */
export function questionFor(ctx: PlannerCtx): Parameters<PlannerCtx["planner"]["preview"]>[1] | null {
  const what = ctx.ui.searchFor();
  if (what.kind === "to") return { kind: "to", from: ctx.ui.from() };
  if (what.kind === "add") return { kind: "add" };
  if (what.kind === "change") return { kind: "change", id: what.id };
  const first = ctx.planner.stops()[0];
  return first && ctx.planner.stops().length > 1 ? { kind: "change", id: first.id } : null;
}

export function wordsFor(p: Preview | null): string {
  if (!p) return "";
  if (p.none) return "No way there";
  if (p.extraNm !== undefined) return `${p.extraNm < 0 ? "−" : "+"}${nm1(Math.abs(p.extraNm))}`;
  return `${nm1(p.nm)}   ${clock(p.etaMs)}`;
}

/** Call under an owner. */
export function createAim(ctx: PlannerCtx, live: () => Live | null): Aim {
  const { planner, ui } = ctx;
  const [active, setActive] = createSignal(false);
  let next: Place | null = null;
  let asking = false;
  let mine: object | null = null;

  const ask = async () => {
    if (asking) return;
    asking = true;
    try {
      while (next) {
        const to = next;
        next = null;
        const how = untrack(() => questionFor(ctx));
        if (!how) break;
        const p = await planner.preview(to, how).catch(() => null);
        if (!untrack(active)) break;
        // Null: someone asked something newer, or there was no answer.
        if (!p) continue;
        mine = { ...p, to };
        ui.setPreview(mine as Preview & { to: Place });
        live()?.aimed(p, to, wordsFor(p));
      }
    } finally {
      asking = false;
      // Started again while the last answer was on its way.
      if (next && untrack(active)) void ask();
    }
  };

  const stop = (picked = false) => {
    if (!untrack(active)) return;
    next = null;
    setActive(false);
    live()?.clear(picked);
    if (untrack(ui.preview) === mine) ui.setPreview(null);
    mine = null;
  };

  // A row of the list was pointed at with the keys: it wins.
  createEffect(() => {
    const p = ui.preview();
    if (p && p !== mine && untrack(active)) {
      mine = null;
      stop();
    }
  });
  createEffect(() => {
    if (!planner.open()) stop();
    else if (ui.view() !== "search") stop(true);
  });

  return {
    active,
    stop,
    to(at, touch) {
      next = { ...at, name: "" };
      if (!untrack(active)) setActive(true);
      live()?.aim(at, touch);
      void ask();
    },
  };
}
