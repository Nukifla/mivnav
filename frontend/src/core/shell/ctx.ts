// What every part of the new dashboard gets from Shell.tsx. One object, so the
// touch and the PC dashboards cannot drift apart in what they may do.

import type { Accessor, JSX } from "solid-js";
import type { ChromeConfig, ChromeUpdater } from "../chrome/config";
import type { Registry } from "../chrome/registry";
import type { WidgetRegistry } from "../chrome/widget";
import type { GpsFix } from "../chrome/core";
import type { Corner } from "./corner/state";
import type { Motion } from "./motion";

/** One line of the menu (routes, settings…) besides the chart tools, which come
 * from the registry. The menu closes itself when one runs. */
export interface MenuItem {
  id: string;
  label: string;
  icon: () => JSX.Element;
  run: () => void;
  /** Present: a short state shown on the right (how many). */
  detail?: () => string;
  /** Present: a small row of choices under the label instead of an action.
   * Picking one keeps the menu open, so you see it take. */
  choices?: readonly { id: string; label: string; title?: string }[];
  chosen?: () => string;
  choose?: (id: string) => void;
  /** "chart": beside the tools. */
  group: "chart" | "lists" | "screen" | "app";
}

export interface ShellCtx {
  /** Resolves instruments and the user's own widgets (`withWidgets`). */
  reg: Registry;
  widgetReg: WidgetRegistry;
  chrome: Accessor<ChromeConfig>;
  setChrome: ChromeUpdater;
  menu: Accessor<readonly MenuItem[]>;
  gps: Accessor<GpsFix>;
  link: Accessor<"off" | "connecting" | "connected">;
  /**
   * The dashboard, 0 closed .. 1 open, on a phone a little under 0 while the
   * shelf is tucked away. The chart's buttons ride on it too.
   */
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
  /** Open the bar at the top in full: the anchor, or the route. */
  showBar: () => void;
  /** Bumped by `showBar`. */
  barAsked: Accessor<number>;
  /** Make that bar a tab: a route is about to be followed. */
  foldBar: () => void;
  /** Bumped by `foldBar`. */
  foldAsked: Accessor<number>;
  /** The chart's corner buttons and the menu. */
  corner: Corner;
  /** Px the bar and the alarms take at the top, at rest. */
  topUsed: Accessor<number>;
  /** The pane the chart and the shell share, in px. Changes on resize only. */
  size: Accessor<{ w: number; h: number }>;
  /** A chart tool that needs the bottom edge to itself is open. */
  yielded: Accessor<boolean>;
}
