// What the planner's screen parts share: which view is open, what is selected,
// what is looked at. Signals only; the sheet, the chart and the shortcuts all
// drive the planner through this and `Planner`.

import { batch, createSignal, type Accessor } from "solid-js";
import type { GeoPoint } from "../../../core/chrome/geo";
import type { Place, Preview } from "./types";

/** What the search is for. */
export type SearchFor = { kind: "to" } | { kind: "from" } | { kind: "add" } | { kind: "change"; id: string };

export type Selection =
  | { readonly stop: string }
  /** A leg, and where on it the tap was. */
  | { readonly leg: number; readonly at?: GeoPoint }
  /** A held point of the chart, offered: stop here, go on to here, … */
  | { readonly point: Place; readonly depth?: string };

/** Right click on the chart: the chart says where, parts/ shows the menu. */
export interface ChartMenu {
  /** Px in the chart pane. */
  readonly x: number;
  readonly y: number;
  readonly at: Place;
  readonly hit: { readonly stop: string } | { readonly leg: number; readonly at: GeoPoint } | null;
}

export interface PlannerUi {
  readonly view: Accessor<"route" | "search">;
  /** The list of stops, behind the title. */
  readonly sheet: Accessor<"closed" | "open">;
  readonly searchFor: Accessor<SearchFor>;
  readonly query: Accessor<string>;
  /** The start while nothing is planned yet; null = the boat. */
  readonly from: Accessor<Place | null>;
  readonly selection: Accessor<Selection | null>;
  /** By hand: each tap on the chart adds a straight leg. */
  readonly byHand: Accessor<boolean>;
  /** The moment looked at along the way; the chart marks the place. */
  readonly at: Accessor<number | null>;
  /** A marked spot: the least depth, or where it is too shallow. */
  readonly spot: Accessor<{ readonly at: GeoPoint; readonly text: string } | null>;
  /** The route to the one place pointed at in the list or with the mouse. */
  readonly preview: Accessor<(Preview & { readonly to: Place }) | null>;
  /** Under the mouse, on either the chart or the sheet (PC). */
  readonly hot: Accessor<{ readonly stop?: string; readonly leg?: number; readonly way?: number } | null>;

  readonly menu: Accessor<ChartMenu | null>;
  /** A phone's panel is pulled up: the graphs and both ways side by side. */
  readonly more: Accessor<boolean>;
  /** Choosing when to leave. */
  readonly leaving: Accessor<boolean>;
  /** The trip is being played: `at` runs along it. */
  readonly playing: Accessor<boolean>;

  setMore(on: boolean): void;
  setLeaving(on: boolean): void;
  setPlaying(on: boolean): void;
  setMenu(m: ChartMenu | null): void;
  setSheet(s: "closed" | "open"): void;
  setQuery(q: string): void;
  setFrom(p: Place | null): void;
  /** Selecting what is selected already clears it. Clears `at` and `spot`. */
  select(s: Selection | null): void;
  setByHand(on: boolean): void;
  setAt(ms: number | null): void;
  setSpot(s: { at: GeoPoint; text: string } | null): void;
  setPreview(p: (Preview & { to: Place }) | null): void;
  setHot(h: { stop?: string; leg?: number; way?: number } | null): void;
  openSearch(what: SearchFor): void;
  /** Back to the route. `sheet` leaves it as it is when not given. */
  openRoute(sheet?: "closed" | "open"): void;
  reset(): void;
}

const sameSelection = (a: Selection, b: Selection): boolean =>
  ("stop" in a && "stop" in b && a.stop === b.stop) || ("leg" in a && "leg" in b && a.leg === b.leg);

export function createPlannerUi(): PlannerUi {
  const [view, setView] = createSignal<"route" | "search">("search");
  const [sheet, setSheet] = createSignal<"closed" | "open">("closed");
  const [searchFor, setSearchFor] = createSignal<SearchFor>({ kind: "to" });
  const [query, setQuery] = createSignal("");
  const [from, setFrom] = createSignal<Place | null>(null);
  const [selection, setSelection] = createSignal<Selection | null>(null);
  const [byHand, setByHand] = createSignal(false);
  const [at, setAt] = createSignal<number | null>(null);
  const [spot, setSpot] = createSignal<{ at: GeoPoint; text: string } | null>(null);
  const [preview, setPreview] = createSignal<(Preview & { to: Place }) | null>(null);
  const [hot, setHot] = createSignal<{ stop?: string; leg?: number; way?: number } | null>(null);

  const [menu, setMenu] = createSignal<ChartMenu | null>(null);

  const [more, setMore] = createSignal(false);
  const [leaving, setLeavingNow] = createSignal(false);
  const [playing, setPlaying] = createSignal(false);

  const clearLooks = (): void => {
    setMenu(null);
    setLeavingNow(false);
    setPlaying(false);
    setSelection(null);
    setAt(null);
    setSpot(null);
    setPreview(null);
    setHot(null);
  };
  return {
    view,
    sheet,
    searchFor,
    query,
    from,
    selection,
    byHand,
    at,
    spot,
    preview,
    hot,
    menu,
    more,
    leaving,
    playing,
    setMore,
    setLeaving: (on) =>
      batch(() => {
        if (on) {
          setSelection(null);
          setSpot(null);
          setAt(null);
          setPlaying(false);
          setSheet("closed");
        }
        setLeavingNow(on);
      }),
    setPlaying,
    setMenu,
    setSheet: (s) =>
      batch(() => {
        if (s === "open") setLeavingNow(false);
        setSheet(s);
      }),
    setQuery,
    setFrom,
    select: (s) =>
      batch(() => {
        const was = selection();
        setSelection(s && was && sameSelection(s, was) ? null : s);
        if (s) setLeavingNow(false);
        setPlaying(false);
        setAt(null);
        setSpot(null);
      }),
    setByHand,
    setAt,
    setSpot,
    setPreview,
    setHot,
    openSearch: (what) =>
      batch(() => {
        clearLooks();
        setByHand(false);
        setQuery("");
        setSearchFor(what);
        setView("search");
      }),
    openRoute: (s) =>
      batch(() => {
        setPreview(null);
        setHot(null);
        setView("route");
        if (s) setSheet(s);
      }),
    reset: () =>
      batch(() => {
        clearLooks();
        setByHand(false);
        setQuery("");
        setFrom(null);
        setSearchFor({ kind: "to" });
        setView("search");
        setSheet("closed");
        setMore(false);
      }),
  };
}
