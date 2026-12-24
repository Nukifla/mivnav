// The new dashboard with this app's own parts plugged in: the menu, the route
// and anchor bars, the alarms' looks. Core knows none of the features.

import MapPinned from "lucide-solid/icons/map-pinned";
import Moon from "lucide-solid/icons/moon";
import RouteIcon from "lucide-solid/icons/route";
import Sailboat from "lucide-solid/icons/sailboat";
import Settings from "lucide-solid/icons/settings";
import Spline from "lucide-solid/icons/spline";
import Ship from "lucide-solid/icons/ship";
import TriangleAlert from "lucide-solid/icons/triangle-alert";
import { onCleanup, onMount, type Accessor, type Component, type ParentComponent } from "solid-js";
import type { Command as AppCommand } from "./core/chrome/command";
import type { GeoPoint } from "./core/chrome/geo";
import { createClock, createFixAge } from "./core/chrome/core";
import { CPA_MODES } from "./core/chrome/Launcher";
import type { CpaMode } from "./core/collisionSettings";
import { createLooks } from "./core/shell/alarm";
import type { MenuItem } from "./core/shell/ctx";
import { cover, setCover } from "./core/shell/geometry";
import { createHistory } from "./core/shell/history";
import { Shell } from "./core/shell/Shell";
import type { ShellState } from "./core/shell/state";
import { createValueEnv } from "./core/shell/values";
import type { SignalKState } from "./core/signalk";
import { THEMES, type ThemeId } from "./core/style/look";
import type { AnchorFeature } from "./features/anchor";
import { createAnchorLook, createAnchorNav } from "./features/anchor/navSource";
import type { MobModel } from "./features/mob";
import { createMobLook } from "./features/mob/look";
import type { RoutesModel } from "./features/route";
import { createRouteNav } from "./features/route/navSource";
import { routePlanner } from "./core/routePlanner";
import type { RouteNav } from "./core/shell/nav/types";

const ICON = 18;

export interface MenuDeps {
  openRoutes: () => void;
  openNotices: () => void;
  openBuddies: () => void;
  openMarks: () => void;
  openSettings: () => void;
  theme: Accessor<ThemeId | "">;
  setTheme: (id: ThemeId) => void;
  cpaMode: Accessor<CpaMode>;
  setCpaMode: (m: CpaMode) => void;
  /** How many there are; 0 or not known yet shows nothing. */
  counts: { routes: () => number; marks: () => number; buddies: () => number; notices: () => number };
}

const many = (n: () => number) => () => (n() > 0 ? String(n()) : "");

/** With a route planner the drawing tool is no tool of its own (its mode is
 * hidden); it still has its place among them. */
export const drawRouteItem = (run: () => void): MenuItem => ({
  id: "draw-route",
  group: "chart",
  label: "Draw route",
  icon: () => <Spline size={24} aria-hidden="true" />,
  run,
});

/** Static: what changes is read inside. */
export const shellMenu = (d: MenuDeps): readonly MenuItem[] => [
  { id: "routes", group: "lists", label: "Routes", icon: () => <RouteIcon size={ICON} />, run: d.openRoutes, detail: many(d.counts.routes) },
  { id: "marks", group: "lists", label: "Marks", icon: () => <MapPinned size={ICON} />, run: d.openMarks, detail: many(d.counts.marks) },
  { id: "buddies", group: "lists", label: "Buddies", icon: () => <Sailboat size={ICON} />, run: d.openBuddies, detail: many(d.counts.buddies) },
  { id: "notices", group: "lists", label: "Notices", icon: () => <TriangleAlert size={ICON} />, run: d.openNotices, detail: many(d.counts.notices) },
  {
    id: "theme",
    group: "screen",
    label: "Themes",
    icon: () => <Moon size={ICON} />,
    run: () => {},
    choices: THEMES,
    chosen: d.theme,
    choose: (id) => d.setTheme(id as ThemeId),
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
];

export interface NewDashboardProps {
  state: ShellState;
  signalk: SignalKState;
  routes: RoutesModel;
  anchor: AnchorFeature["control"];
  mob: MobModel;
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
      looks={{ ...createLooks(signalk, history), "anchor.watch": createAnchorLook(signalk, env), "mob.alarm": createMobLook(signalk, p.mob) }}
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
