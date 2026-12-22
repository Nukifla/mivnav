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
  /** Present: a short state shown on the right ("Night"). */
  detail?: () => string;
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
  /** The dashboard, 0 closed .. 1 open. Shell.tsx owns it: the chart's
   * buttons and the top bar ride on it too. */
  open: Motion;
  /** Where the dashboard is or is going; changes only when a movement ends or
   * is decided, never per frame. */
  isOpen: Accessor<boolean>;
  setOpen: (open: boolean, velocity?: number) => void;
  /** "Show me this value": opens its page, or its own tool (the anchor's). */
  show: (instrumentId: string) => void;
  /** Bumped by `show`: the page to turn to. */
  request: Accessor<{ tab: string; n: number } | undefined>;
  /** The pane the chart and the shell share, in px. Changes on resize only. */
  size: Accessor<{ w: number; h: number }>;
  /** A chart tool that needs the bottom edge to itself is open. */
  yielded: Accessor<boolean>;
}
