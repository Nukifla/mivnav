// What every part of the new dashboard gets from Shell.tsx. One object, so the
// touch and the PC dashboards cannot drift apart in what they may do.

import type { Accessor, JSX } from "solid-js";
import type { ChromeConfig, ChromeUpdater } from "../chrome/config";
import type { Registry } from "../chrome/registry";
import type { WidgetRegistry } from "../chrome/widget";
import type { GpsFix } from "../chrome/core";
import type { Motion } from "./motion";

/** One line of the menu (settings, routes, search…). The menu groups them in
 * this order and closes itself when one runs. */
export interface MenuItem {
  id: string;
  label: string;
  icon: () => JSX.Element;
  run: () => void;
  /** Present: a switch, not an action. */
  on?: () => boolean;
  /** Present: a short state or key hint shown on the right ("Ctrl K"). */
  detail?: () => string;
  /** Present: a small row of choices under the label instead of an action.
   * Picking one keeps the menu open, so you see it take. */
  choices?: readonly { id: string; label: string; title?: string }[];
  chosen?: () => string;
  choose?: (id: string) => void;
  /** Present: cannot be undone. The first press shows this question in place
   * of the label, a second one runs it; closing the menu forgets it. */
  confirm?: string;
  group: "chart" | "lists" | "screen" | "app";
}

export interface ShellCtx {
  /** Resolves instruments AND the user's own widgets (`withWidgets`). */
  reg: Registry;
  widgetReg: WidgetRegistry;
  chrome: Accessor<ChromeConfig>;
  setChrome: ChromeUpdater;
  menu: Accessor<readonly MenuItem[]>;
  gps: Accessor<GpsFix>;
  link: Accessor<"off" | "connecting" | "connected">;
  /** The dashboard, 0 closed .. 1 open, on a phone a little under 0 while the
   * shelf is tucked away. The chart's buttons ride on it too. */
  open: Motion;
  /** Where the dashboard is or is going; changes only when a movement ends or
   * is decided, never per frame. */
  isOpen: Accessor<boolean>;
  setOpen: (open: boolean, velocity?: number) => void;
  /** The closed shelf is a tab (phone). Remembered on this screen, and what
   * closing the dashboard goes back to. */
  tucked: Accessor<boolean>;
  setTucked: (yes: boolean) => void;
  /** Where `open` rests with the dashboard closed. */
  shut: Accessor<number>;
  /** `open` at the tab, 0 where there is none. The touch layout sets it. */
  low: Accessor<number>;
  setLow: (low: number) => void;
  /** "Show me this value": opens its page, or its own tool (the anchor's). */
  show: (instrumentId: string) => void;
  /** Bumped by `show`: the page to turn to. */
  request: Accessor<{ tab: string; n: number } | undefined>;
  /** Bumped when the menu is asked for from outside the shell: on a phone its
   * button stands among the chart's own, so none covers another. */
  menuAsked: Accessor<number>;
  /** Px the bar and the alarms take at the top, at rest. */
  topUsed: Accessor<number>;
  /** The pane the chart and the shell share, in px. Changes on resize only. */
  size: Accessor<{ w: number; h: number }>;
  /** A chart tool that needs the bottom edge to itself is open. */
  yielded: Accessor<boolean>;
}
