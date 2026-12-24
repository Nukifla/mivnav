// Where the chart's corner buttons, the tool that is on and the menu go. Pure:
// px in, px out, no DOM.

import type { ModeAction } from "../../chrome/modes";
import { isPhoneShape } from "../touch/layout";

export type Device = "phone" | "tablet" | "pc";

/** From the edge of the visible chart. */
export const EDGE = 12;
export const GAP = 10;
export const PC_GAP = 8;
/** A round button. */
export const sizeOf = (d: Device): number => (d === "pc" ? 36 : 46);
export const mobSize = (d: Device): number => (d === "pc" ? 40 : 50);
/** The tool that is on, and the row its own buttons get on a phone. */
export const TOOL_H = 48;
export const TOOL_ROW = 52;
/** The open menu. */
export const MENU_W = { tablet: 396, pc: 470 } as const;
/** From the pane's right edge: over an open dashboard too. */
export const MENU_RIGHT = 8;
/** Below this much free chart only one button fits above the other's place. */
const ROOM_FOR_TWO = EDGE + 46 + GAP + 46 + 8;

export const deviceOf = (w: number, h: number, coarse: boolean): Device =>
  isPhoneShape(w, h) ? "phone" : coarse ? "tablet" : "pc";

/** The buttons' way from their place to beside the open menu, so that Follow
 * can still be used: over it on a phone, else to the left of it. */
export function besideMenu(d: Device, o: { panelH: number; bottom: number; right: number }): { x: number; y: number } {
  const step = sizeOf(d) + GAP; // Menu itself is away: Follow takes its place
  if (d === "phone") return { x: 0, y: step - Math.max(0, o.panelH - o.bottom) };
  if (d === "tablet") return { x: -MENU_W.tablet, y: step };
  return { x: -Math.max(0, MENU_RIGHT + MENU_W.pc - o.right), y: 0 };
}

/** MOB stays over the menu on a phone; elsewhere they do not meet. */
export const mobLift = (d: Device, panelH: number, bottom: number): number =>
  d === "phone" ? -Math.max(0, panelH - bottom) : 0;

/** Px a button `h` high goes below its place, over what
 * covers the chart, when an alarm leaves it no room above. */
export const pushDown = (h: number, free: number): number => Math.max(0, h + 2 * EDGE - free);

/** How far Follow leaves its place over Menu. Down onto it when there is no
 * room for both (Menu is hidden then); up when a tool needs two rows. */
export function followStep(d: Device, o: { free: number; menuOpen: boolean; toolRow: boolean; tool: boolean }): number {
  if (o.menuOpen || d === "pc") return 0;
  if (!o.tool && o.free < ROOM_FOR_TWO) return sizeOf(d) + GAP + pushDown(sizeOf(d), o.free);
  return o.toolRow ? -TOOL_ROW : 0;
}

/** Zoom, Follow and Menu over each other need this much chart; a phone on its
 * side with a tool's panel has less, and can pinch. */
export const zoomFits = (d: Device, freeH: number): boolean =>
  d === "pc" || (d === "tablet" && freeH >= EDGE + 2 * (sizeOf(d) + GAP) + 93);

/** The most height the menu may take. On a phone MOB stands on it. */
export function menuMax(d: Device, o: { h: number; top: number; bottom: number; leftH: number }): number {
  const free = d === "phone" ? o.h - o.top - o.leftH - 2 * EDGE : d === "pc" ? o.h - o.top - o.bottom - EDGE : o.h - o.top - EDGE;
  return Math.max(200, free);
}

export const SCALE_W = 100;
/** The scale stands to the right of MOB, over it when that row is full. */
export function scalePlace(o: { free: number; left: { w: number; h: number }; right: number; mob: number }): { x: number; y: number } {
  const x = EDGE + o.left.w + 14;
  const beside = o.free - x - o.right - EDGE >= SCALE_W + 4;
  return beside ? { x, y: EDGE + 4 } : { x: EDGE + 4, y: EDGE + Math.max(o.left.h, o.mob) + 8 };
}

export interface ToolButtons {
  /** What the tool offers besides ending it. */
  rest: readonly ModeAction[];
  /** The tool's own way to finish; without one, Done leaves it. */
  done: ModeAction | null;
  /** Leaving is then something else than finishing: it gets an X. */
  leave: boolean;
}

export function toolButtons(actions: readonly ModeAction[]): ToolButtons {
  const done = actions.find((a) => a.id === "done") ?? actions.find((a) => a.kind === "primary") ?? null;
  return { rest: actions.filter((a) => a !== done && a.id !== "cancel"), done, leave: done !== null };
}

/** Good matches among the commands first, then the places, then the rest. */
export function mergeFound<C, P>(
  commands: readonly { item: C; score: number }[],
  places: readonly P[],
  o: { good: number; most: number },
): { commands: C[]; places: P[]; more: C[] } {
  const good = commands.filter((c) => c.score >= o.good);
  const first = good.slice(0, o.most);
  const more = [...good.slice(o.most), ...(places.length ? [] : commands.filter((c) => c.score < o.good))];
  return { commands: first.map((c) => c.item), places: [...places], more: more.map((c) => c.item) };
}
