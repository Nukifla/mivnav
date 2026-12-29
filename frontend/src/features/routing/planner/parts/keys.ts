// The planner's keys. The app's registry cannot hold them all: Enter, Delete
// and Ctrl+Z there would be heard with the planner shut. So the planner has its
// own list of the same `Command`s, heard before the app's while it is open.
// Esc is the sheet's (it closes layers through the app's back stack).

import { onCleanup } from "solid-js";
import { isTypingTarget } from "../../../../core/chrome/accelerators";
import { defineCommand, dispatchKey, type Command, type Keybinding } from "../../../../core/chrome/command";
import type { PlannerCtx } from "../ctx";
import { openSearch, startByHand, toggleByHand } from "./pick";
import { playTrip } from "./play";

/** For the command that opens the planner, in the app's registry. */
export const ROUTE_KEY: Keybinding = { key: "r" };

const SHEET = ".ps";
const ROW = "[data-stop]";

const focused = (): HTMLElement | null => {
  const el = typeof document === "undefined" ? null : document.activeElement;
  return el && el !== document.body ? (el as HTMLElement) : null;
};

/** Enter would press this. A button merely clicked keeps the focus without
 * showing it, and must not swallow Go. */
const pressedByEnter = (el: HTMLElement | null): boolean =>
  !!el?.closest("button, a, [role=button], [role=slider], summary") && el.matches(":focus-visible");

/** Fields first: `isContentEditable` makes the browser work out the styles. */
const inField = (el: EventTarget | null): boolean => {
  const tag = (el as HTMLElement | null)?.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || isTypingTarget(el);
};

const searchInput = (): HTMLElement | null => document.querySelector<HTMLElement>(`${SHEET} .rp-in`);

const rowOf = (el: HTMLElement | null): string | undefined => el?.closest<HTMLElement>(ROW)?.dataset.stop;

function selectedStop(ctx: PlannerCtx): string | undefined {
  const s = ctx.ui.selection();
  return s && "stop" in s ? s.stop : undefined;
}

/** The stop a key is about: the row with the focus, else the selected one. */
function stopIndex(ctx: PlannerCtx): number {
  const id = rowOf(focused()) ?? selectedStop(ctx);
  return id ? ctx.planner.stops().findIndex((s) => s.id === id) : -1;
}

function focusRow(ctx: PlannerCtx, by: 1 | -1): void {
  const at = focused();
  const rows = [...(at?.closest(SHEET)?.querySelectorAll<HTMLElement>(ROW) ?? [])];
  const id = rowOf(at) ?? selectedStop(ctx);
  const i = rows.findIndex((r) => r.dataset.stop === id);
  const next = i < 0 ? (by > 0 ? 0 : rows.length - 1) : Math.max(0, Math.min(rows.length - 1, i + by));
  rows[next]?.focus();
}

function focusStop(id: string | undefined): void {
  if (!id) return;
  // After the rows have been drawn again.
  requestAnimationFrame(() => document.querySelector<HTMLElement>(`${SHEET} [data-stop="${CSS.escape(id)}"]`)?.focus());
}

function moveRow(ctx: PlannerCtx, by: 1 | -1): void {
  const { planner } = ctx;
  const from = stopIndex(ctx);
  const to = from + by;
  if (from < 1 || to < 1 || to >= planner.stops().length) return;
  const id = planner.stops()[from]!.id;
  planner.moveStop(from, to);
  focusStop(id);
}

function removeRow(ctx: PlannerCtx): void {
  const { planner, ui } = ctx;
  const i = stopIndex(ctx);
  const s = planner.stops()[i];
  if (!s) return;
  const hadFocus = rowOf(focused()) === s.id;
  ui.select(null);
  planner.removeStop(s.id);
  const left = planner.stops();
  if (hadFocus) focusStop(left[Math.min(i, left.length - 1)]?.id);
}

export function plannerKeys(ctx: PlannerCtx): Command[] {
  const { planner, ui } = ctx;
  const route = (): boolean => ui.view() === "route";
  const inRows = (): boolean => route() && ui.sheet() === "open" && !!focused()?.closest(SHEET);
  /** A chord fires in a field too, and there Ctrl+Z is the field's own. */
  const typed = (): boolean => {
    const el = focused();
    return inField(el) && (el as HTMLInputElement).value !== "";
  };
  const key = (
    id: string,
    label: string,
    keybinding: Command["keybinding"],
    run: () => void,
    enabled: () => boolean,
  ): Command => defineCommand({ id: `planner-${id}`, label, group: "Route", palette: false, keybinding, enabled, run });
  const canGo = (): boolean =>
    route() && planner.stops().length > 1 && !planner.dragging() && !planner.going() && !pressedByEnter(focused());
  return [
    key("undo", "Undo", { key: "z", mod: true, shift: false }, () => planner.undo(), () => planner.canUndo() && !typed()),
    key(
      "redo",
      "Redo",
      [{ key: "z", mod: true, shift: true }, { key: "y", mod: true }],
      () => planner.redo(),
      () => planner.canRedo() && !typed(),
    ),
    // Always ours while the planner is open: the app's own R would close it.
    key(
      "to",
      "Where to?",
      ROUTE_KEY,
      () => {
        if (!route()) searchInput()?.focus();
        else if (planner.session().kind === "plan") openSearch(ctx, { kind: "to" });
      },
      () => true,
    ),
    key("go", "Go", { key: "Enter" }, () => void planner.go(), canGo),
    // Not on a button that has the focus, there the bar presses it; but Go gets
    // the focus by itself after a pick, and is for Enter only.
    key("play", "Play the trip", { key: " " }, () => playTrip(ctx), () => route() && !!planner.timeline() && !focused()?.closest("button:not([data-planner-go]), a, [role=button], summary")),
    key("hand", "By hand", { key: "h" }, () => toggleByHand(ctx), route),
    key(
      "hand-new",
      "By hand",
      [{ key: "h" }, { key: "h", alt: true }],
      () => startByHand(ctx),
      () => ui.view() === "search" && ui.searchFor().kind === "to",
    ),
    key(
      "remove",
      "Remove the stop",
      [{ key: "Delete" }, { key: "Backspace" }],
      () => removeRow(ctx),
      () => route() && stopIndex(ctx) > 0 && planner.stops().length > 2,
    ),
    // Outside the sheet the arrows move the chart, as always.
    key("down", "Next stop", { key: "ArrowDown" }, () => focusRow(ctx, 1), inRows),
    key("up", "Previous stop", { key: "ArrowUp" }, () => focusRow(ctx, -1), inRows),
    key("later", "Move the stop down", { key: "ArrowDown", alt: true }, () => moveRow(ctx, 1), inRows),
    key("earlier", "Move the stop up", { key: "ArrowUp", alt: true }, () => moveRow(ctx, -1), inRows),
  ];
}

/** A dialog, the palette or the app's own search is on top: its keys, not ours. */
const covered = (): boolean =>
  document.querySelector('[aria-modal="true"]') !== null ||
  (document.querySelector(".maplibregl-map")?.closest('[aria-hidden="true"], [inert]') ?? null) !== null;

/** Listen while the planner is open. Call once, in a reactive owner. */
export function bindPlannerKeys(ctx: PlannerCtx): void {
  const keys = plannerKeys(ctx);
  const ours = new Set(keys.flatMap((c) => [c.keybinding ?? []].flat().map((k) => k.key.toLowerCase())));
  const nothing = { close: () => {}, prompt: () => {} };
  const onKey = (e: KeyboardEvent): void => {
    // `cancelBubble`: Solid's own handlers hear keys on the document too, and
    // one of them may have kept this one for itself.
    const ctrl = e.ctrlKey || e.metaKey || e.altKey;
    if (!ours.has(e.key.toLowerCase())) {
      // "Where to?" is on the screen: a letter is the start of a name.
      if (e.key.length === 1 && /\p{L}/u.test(e.key) && !ctrl && ctx.device() === "pc" && ctx.planner.open() && ctx.ui.view() === "search") {
        if (e.defaultPrevented || e.cancelBubble || ctx.ui.menu() || inField(e.target) || covered()) return;
        searchInput()?.focus();
        e.stopPropagation();
      }
      return;
    }
    if (!ctx.planner.open() || ctx.ui.menu() || e.defaultPrevented || e.cancelBubble || e.isComposing || covered()) return;
    // The app's own keys must not act on the same press.
    if (dispatchKey(keys, e, { typing: inField(e.target), paletteOpen: false }, nothing)) e.stopPropagation();
  };
  // The document hears a key before the window, where the app listens.
  document.addEventListener("keydown", onKey);
  onCleanup(() => document.removeEventListener("keydown", onKey));
}
