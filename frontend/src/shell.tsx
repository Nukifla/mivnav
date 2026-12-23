// The new dashboard with this app's own parts plugged in: the menu, the route
// and anchor bars, the alarms' looks. Core knows none of the features.

import Command from "lucide-solid/icons/command";
import MapPinned from "lucide-solid/icons/map-pinned";
import Moon from "lucide-solid/icons/moon";
import RefreshCw from "lucide-solid/icons/refresh-cw";
import RouteIcon from "lucide-solid/icons/route";
import Sailboat from "lucide-solid/icons/sailboat";
import Search from "lucide-solid/icons/search";
import Settings from "lucide-solid/icons/settings";
import Ship from "lucide-solid/icons/ship";
import TriangleAlert from "lucide-solid/icons/triangle-alert";
import { onCleanup, onMount, type Accessor, type Component, type ParentComponent } from "solid-js";
import type { Command as AppCommand } from "./core/chrome/command";
import type { GeoPoint } from "./core/chrome/geo";
import { createClock, createFixAge } from "./core/chrome/core";
import { CPA_MODES, hardResetClient, PALETTE_MODES } from "./core/chrome/Launcher";
import type { CpaMode } from "./core/collisionSettings";
import { createLooks } from "./core/shell/alarm";
import type { MenuItem } from "./core/shell/ctx";
import { cover, setCover } from "./core/shell/geometry";
import { createHistory } from "./core/shell/history";
import { Shell } from "./core/shell/Shell";
import type { ShellState } from "./core/shell/state";
import { createValueEnv } from "./core/shell/values";
import type { SignalKState } from "./core/signalk";
import type { Palette } from "./core/style/colors";
import type { AnchorFeature } from "./features/anchor";
import { createAnchorLook, createAnchorNav } from "./features/anchor/navSource";
import type { RoutesModel } from "./features/route";
import { createRouteNav } from "./features/route/navSource";
import { routePlanner } from "./core/routePlanner";
import type { RouteNav } from "./core/shell/nav/types";

const ICON = 18;

export interface MenuDeps {
  openPalette: () => void;
  openSearch: () => void;
  openRoutes: () => void;
  openNotices: () => void;
  openBuddies: () => void;
  openMarks: () => void;
  openSettings: () => void;
  palette: Accessor<Palette>;
  setPalette: (p: Palette) => void;
  cpaMode: Accessor<CpaMode>;
  setCpaMode: (m: CpaMode) => void;
  /** There is a keyboard to press the shortcuts on. */
  keys: Accessor<boolean>;
}

const hint = (d: MenuDeps, keys: string) => () => (d.keys() ? keys : "");

/** Everything the old rail's menu had. Static: what changes is read inside. */
export const shellMenu = (d: MenuDeps): readonly MenuItem[] => [
  { id: "search", group: "chart", label: "Search", icon: () => <Search size={ICON} />, run: d.openSearch, detail: hint(d, "Ctrl F") },
  { id: "commands", group: "chart", label: "All commands", icon: () => <Command size={ICON} />, run: d.openPalette, detail: hint(d, "Ctrl K") },
  { id: "routes", group: "lists", label: "Routes", icon: () => <RouteIcon size={ICON} />, run: d.openRoutes },
  { id: "marks", group: "lists", label: "Marks", icon: () => <MapPinned size={ICON} />, run: d.openMarks },
  { id: "buddies", group: "lists", label: "Buddies", icon: () => <Sailboat size={ICON} />, run: d.openBuddies },
  { id: "notices", group: "lists", label: "Notices to Mariners", icon: () => <TriangleAlert size={ICON} />, run: d.openNotices },
  {
    id: "palette",
    group: "screen",
    label: "Colours",
    icon: () => <Moon size={ICON} />,
    run: () => {},
    choices: PALETTE_MODES,
    chosen: d.palette,
    choose: (id) => d.setPalette(id as Palette),
  },
  {
    id: "cpa",
    group: "screen",
    label: "Collision alarm",
    icon: () => <Ship size={ICON} />,
    run: () => {},
    choices: CPA_MODES,
    chosen: d.cpaMode,
    choose: (id) => d.setCpaMode(id as CpaMode),
  },
  { id: "settings", group: "app", label: "Settings", icon: () => <Settings size={ICON} />, run: d.openSettings },
  {
    id: "reset",
    group: "app",
    label: "Clear cache and reload",
    icon: () => <RefreshCw size={ICON} />,
    run: () => void hardResetClient(),
    confirm: "This also clears this device's settings. Clear?",
  },
];

export interface NewDashboardProps {
  state: ShellState;
  signalk: SignalKState;
  routes: RoutesModel;
  anchor: AnchorFeature["control"];
  /** Where the mouse is on the chart. */
  pointer: Accessor<GeoPoint | null>;
  commands: Accessor<readonly AppCommand[]>;
}

export const NewDashboard: Component<NewDashboardProps> = (p) => {
  const { signalk } = p;
  const now = createClock();
  const history = createHistory({ signalk });
  const env = createValueEnv({ signalk, now, fixAge: createFixAge(signalk, now), history });
  const anchorNav = createAnchorNav({
    signalk,
    controller: p.anchor.controller,
    maxSeenM: () => p.anchor.maxSeenM?.(),
    history,
    env,
    now,
  });
  const routeNav: RouteNav = {
    ...createRouteNav({ signalk, model: p.routes, env, now }),
    edit: () => {
      const planner = routePlanner();
      const route = p.routes.followLeg()?.route;
      return planner && route ? () => planner.editRoute(route) : null;
    },
  };
  return (
    <Shell
      state={p.state}
      env={env}
      nav={[anchorNav, routeNav]}
      looks={{ ...createLooks(signalk), "anchor.watch": createAnchorLook(signalk, env) }}
      pointer={p.pointer}
      commands={p.commands}
    />
  );
};

/** The part of the chart that can be seen, as a box to place cards in. It
 * takes no touch itself; with nothing covered it is the whole pane. */
export const VisibleChart: ParentComponent = (p) => (
  <div
    class="pointer-events-none absolute"
    style={{ top: `${cover().top}px`, right: `${cover().right}px`, bottom: `${cover().bottom}px`, left: `${cover().left}px` }}
  >
    {p.children}
  </div>
);

/** A chart tool's own bar along the bottom of a phone: over the chart, which
 * keeps its size, and told to the chart as covered. */
export const ToolBar: ParentComponent = (p) => {
  let el!: HTMLDivElement;
  onMount(() => {
    const ro = new ResizeObserver(() => setCover("tool", el.offsetHeight > 0 ? { bottom: el.offsetHeight } : null));
    ro.observe(el);
    onCleanup(() => {
      ro.disconnect();
      setCover("tool", null);
    });
  });
  return (
    <div ref={el} class="absolute inset-x-0 bottom-0 z-20">
      {p.children}
    </div>
  );
};
