// What the three frames show, worked out once. Everything read from the plan
// stops changing when the planner closes, so the sheet leaves with what it had.

import { batch, createEffect, createMemo, createSignal, on, onCleanup, type Accessor } from "solid-js";
import { bearingDeg, type GeoPoint } from "../../../../core/chrome/geo";
import { padDeg } from "../../../../core/format";
import { selfField } from "../../../../core/signalk";
import { MS_TO_KN, primaryDepth } from "../../../instruments/model";
import type { PlannerCtx } from "../ctx";
import { openSearch, toggleByHand } from "../parts/pick";
import { isDark } from "../parts/sun";
import { labelSpots } from "../chart/features";
import type { PlanLeg, PlanMark, PlanStop, PlanWay } from "../types";
import { sumTrip, type TripSum } from "../weather/sum";
import type { Device } from "./layout";
import { daysAhead, depthText, hasChoice, leastOf, placeName, type Figure } from "./text";

export type Box = "save" | null;

/** One of the ways the whole trip can go. */
export interface Option {
  readonly name: string;
  readonly on: boolean;
  /** To choose it; null: there is no other. */
  readonly pick: { readonly leg: number; readonly way: number } | null;
  readonly sum: TripSum;
}

const CLOCK_MS = 20_000;
const SAVED_MS = 2_000;
const MOVING_KN = 0.3;

const sameList = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

export type SheetModel = ReturnType<typeof createSheetModel>;

export function createSheetModel(ctx: PlannerCtx) {
  const { planner, ui } = ctx;
  const held = <T,>(get: Accessor<T>): Accessor<T> => {
    const m: Accessor<T> = createMemo<T>((was) => (planner.open() || was === undefined ? get() : was));
    return m;
  };

  const device: Accessor<Device> = createMemo(() => ctx.device());
  const stops = held(planner.stops);
  const legs = held(planner.legs);
  const summary = held(planner.summary);
  const view = held(ui.view);
  const open = held(() => ui.sheet() === "open");
  const sailing = held(() => planner.session().kind === "sailing");
  const canUndo = held(planner.canUndo);
  const canRedo = held(planner.canRedo);
  const byHand = held(ui.byHand);
  const selection = held(ui.selection);
  const speedKn = held(planner.speedKn);
  const travel = held(planner.travel);
  const leaving = held(ui.leaving);
  const more = held(ui.more);
  const needs = held(planner.boatNeeds);
  const departMs = held(planner.departMs);
  /** Go to the start first: then keeping the route is the likelier wish. */
  const away = held(() => planner.stops().length > 1 && planner.session().kind === "plan" && !planner.startsAtBoat() && !planner.going());

  const ids = createMemo(() => stops().map((s) => s.id), [], { equals: sameList });
  const planned = createMemo(() => stops().length > 1);
  const busy = createMemo(() => planner.busy() && !planner.dragging());

  const [now, setNow] = createSignal(ctx.now());
  createEffect(() => {
    if (!planner.open()) return;
    setNow(ctx.now());
    const t = setInterval(() => setNow(ctx.now()), CLOCK_MS);
    onCleanup(() => clearInterval(t));
  });

  const title = createMemo(() => {
    const s = stops();
    const end = s[s.length - 1];
    return s.length > 1 && end ? placeName(end) : byHand() ? "By hand" : "Route";
  });
  const problem = createMemo(() => summary()?.problem ?? null);
  /** The first leg the router had no answer for. */
  const offline = createMemo(() => legs().find((l) => l.state === "offline"));

  const mark = (i: number): PlanMark | undefined => summary()?.marks[i];
  /** Whether it is dark when the boat gets to stop `i`. */
  const darkAt = (i: number): boolean => {
    const m = mark(i);
    const s = stops()[i];
    return !!m && !!s && isDark(m.etaMs, s);
  };
  const legSecs = (i: number): number => {
    const a = mark(i);
    const b = mark(i + 1);
    if (!a || !b) return 0;
    return (b.etaMs - a.etaMs) / 1000 - (i > 0 ? a.stayMin * 60 : 0);
  };
  const course = (i: number): string => {
    const a = stops()[i];
    const b = stops()[i + 1];
    return a && b ? `${padDeg(bearingDeg(a, b))}°` : "";
  };

  const least = createMemo<PlanLeg["least"]>(() => leastOf(legs()), undefined, { equals: (a, b) => a?.m === b?.m && a?.at === b?.at });

  // ── Both ways, side by side ──
  /** The leg whose two ways are compared: the selected one, else the longest. */
  const choice = createMemo(() => {
    const s = selection();
    const all = legs();
    if (s && "leg" in s && hasChoice(all[s.leg])) return s.leg;
    let best = -1;
    all.forEach((l, i) => hasChoice(l) && (best < 0 || l.nm > all[best]!.nm) && (best = i));
    return best;
  });
  /** Where a way runs, asked once for each. */
  const asked = new WeakSet<PlanWay>();
  const [places, setPlaces] = createSignal<ReadonlyMap<PlanWay, string>>(new Map());
  createEffect(() => {
    const l = legs()[choice()];
    if (!planner.open() || !l) return;
    l.ways.forEach((w, k) => {
      if (asked.has(w)) return;
      asked.add(w);
      const at: GeoPoint | undefined = labelSpots(w, l.ways[1 - k]!)[0]?.at;
      if (at) void ctx.places.nameAt(at).then((n) => n && setPlaces((m) => new Map([...m].slice(-20)).set(w, n.replace(/^Off /, ""))), () => {});
    });
  });
  const options = createMemo<readonly Option[]>((was) => {
    if (!planner.open()) return was;
    const all = legs();
    if (stops().length < 2 || all.length !== stops().length - 1 || all.some((l) => l.state === "none")) return [];
    const depart = summary()?.departMs ?? now();
    const f = ctx.weather.forecast();
    const sum = (list: readonly PlanLeg[]): TripSum => sumTrip(stops(), list, speedKn(), depart, f);
    const c = choice();
    const l = all[c];
    if (!l) return [{ name: "This route", on: true, pick: null, sum: sum(all) }];
    const names = l.ways.map((w) => places().get(w) ?? "");
    const named = names[0] !== "" && names[1] !== "" && names[0] !== names[1];
    return l.ways.map((w, k) => ({
      name: named ? `By ${names[k]}` : k === l.chosen ? "This way" : "Other way",
      on: k === l.chosen,
      pick: { leg: c, way: k },
      sum: sum(k === l.chosen ? all : all.map((x, i) => (i === c ? { ...x, points: w.points, nm: w.nm, sailed: w.sailed } : x))),
    }));
  }, []);
  const chosen = createMemo(() => options().find((o) => o.on)?.sum ?? null);
  /** Some of it goes at the set speed. Waits for the answer to change its mind. */
  const setSpeed = createMemo((was: boolean) => (travel() !== "sail" ? true : busy() ? was : legs().some((l) => l.state === "ok" && !l.sailed)), false);

  // ── The boat's own numbers ──
  const watching = planner.open;
  const num = (get: Accessor<number | undefined>, text: (v: number) => string): Accessor<string> =>
    createMemo((was: string) => {
      if (!watching()) return was;
      const v = get();
      return v === undefined ? "–" : text(v);
    }, "–");
  const knots = (): number => (selfField(ctx.signalk, "sogMs") ?? 0) * MS_TO_KN;
  const moving = createMemo((was: boolean) => (watching() ? knots() > MOVING_KN : was), false);
  /** Apparent and in knots, like the dashboard's "Wind". */
  const wind = (): number | undefined => selfField(ctx.signalk, "awsMs") ?? selfField(ctx.signalk, "twsMs");
  const own = {
    speed: num(() => selfField(ctx.signalk, "sogMs"), (v) => (v * MS_TO_KN).toFixed(1)),
    depth: num(() => primaryDepth(ctx.signalk.self())?.metres, depthText),
    wind: num(wind, (v) => (v * MS_TO_KN).toFixed(0)),
    course: num(() => selfField(ctx.signalk, "cogDeg"), (v) => `${padDeg(v)}°`),
  };

  // ── What only the sheet knows ──
  const [box, setBox] = createSignal<Box>(null);
  const [justSaved, setJustSaved] = createSignal(false);
  let savedTimer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(savedTimer));
  const saved = createMemo(() => justSaved() || planner.savedAs() !== null);
  createEffect(
    on(planner.open, () => {
      setBox(null);
      setJustSaved(false);
    }, { defer: true }),
  );
  /** What is offered beside the chart, over the list or without it. */
  const card = createMemo<"point" | "leg" | "stop" | "problem" | "hand" | null>(() => {
    const s = selection();
    if (s && "point" in s) return "point";
    if (!open() && s && "leg" in s && legs()[s.leg]) return "leg";
    if (!open() && s && "stop" in s && stops().some((q) => q.id === s.stop)) return "stop";
    if (problem()) return "problem";
    return byHand() && planned() ? "hand" : null;
  });
  // One thing at a time: a box closes for a selection, and with the sheet.
  createEffect(on([ui.selection, ui.sheet, ui.view], ([sel, sheet, v]) => (sel || sheet === "closed" || v === "search") && setBox(null), { defer: true }));

  const defaultName = (): string => {
    const s = stops();
    return s.length > 1 ? `${s[0]!.boat ? "Boat" : placeName(s[0]!)} to ${placeName(s[s.length - 1]!)}` : "Route";
  };
  const save = async (name?: string): Promise<void> => {
    if (!(await planner.save(name?.trim() || defaultName()))) return;
    batch(() => {
      setBox(null);
      setJustSaved(true);
    });
    clearTimeout(savedTimer);
    savedTimer = setTimeout(() => setJustSaved(false), SAVED_MS);
  };

  const setOpen = (on: boolean): void => {
    batch(() => {
      ui.setSheet(on ? "open" : "closed");
      const sel = ui.selection();
      if (!on && sel && "stop" in sel) ui.select(null);
    });
  };

  return {
    ctx, planner, ui, device, stops, legs, summary, view, open, sailing, canUndo, canRedo, byHand, selection,
    speedKn, travel, leaving, more, card, options, chosen, setSpeed, needs, departMs, away, ids, planned, busy, now, title, problem, offline, mark, darkAt, legSecs, course,
    least, own, moving, box, setBox, saved, defaultName, save, setOpen,
    phone: () => device() === "phone",
    tablet: () => device() === "tablet",
    pc: () => device() === "pc",
    days: (ms: number): number => daysAhead(ms, now()),
    toggle: (): void => void (planned() && setOpen(ui.sheet() !== "open")),
    toggleMore: (): void => void (planned() && ui.setMore(!ui.more())),
    toggleBox: (b: Exclude<Box, null>): void => {
      const next = box() === b ? null : b;
      ui.select(null);
      setBox(next);
    },
    searchStop: (s: PlanStop): void => openSearch(ctx, { kind: "change", id: s.id }),
    hand: (): void => toggleByHand(ctx),
    leave: (): void => planner.close(),
  };
}

export const kn = (v: string): Figure => [[v, "kn"]];
export const metres = (v: string): Figure => [[v, "m"]];
