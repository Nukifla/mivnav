// "What route is here?" — an `InfoProvider` surfacing the DRAWN route on a
// plain TAP when NOT in the editor. See docs/architecture/route-info-provider.md.

import type { Accessor } from "solid-js";
import RouteIcon from "lucide-solid/icons/route";
import Pencil from "lucide-solid/icons/pencil";
import CircleStop from "lucide-solid/icons/circle-stop";
import Download from "lucide-solid/icons/download";
import ListOrdered from "lucide-solid/icons/list-ordered";
import Navigation from "lucide-solid/icons/navigation";
import SkipForward from "lucide-solid/icons/skip-forward";
import EyeOff from "lucide-solid/icons/eye-off";
import TextCursorInput from "lucide-solid/icons/text-cursor-input";
import type { RoutePlanner } from "../../core/routePlanner";
import type { QueryableMap } from "../../core/info/queryGuard";
import { scopedQuery } from "../../core/info/queryGuard";
import type {
  InfoAction,
  InfoDetail,
  InfoHit,
  InfoPoint,
  InfoProvider,
  InfoQuery,
  InfoRow,
} from "../../core/info/types";
import { formatDuration, formatRange } from "../../core/format";
import type { Route } from "../../core/routes";
import { ROUTE_LINE_LAYER } from "./layers";
import { MAX_NAME_LENGTH } from "./gpx";
import { formatEta, GO_HERE_ROUTE_ID, planRouteMetrics } from "./index";

export const ROUTE_PROVIDER_ID = "routes";

/** The live follow metrics the card needs: how far and how long to the end.
 * The time is `Infinity` when becalmed, and then not shown. Structurally the
 * `metrics` memo's result. */
export interface RouteFollowMetrics {
  dtgNm: number;
  ttgDestSec: number;
}

export interface RouteProviderDeps {
  /** The live map, filled in by the sibling overlay's `ensure`. `undefined`
   * until then, when `queryAt` answers nothing. Typed structurally so the
   * provider drives against a `queryRenderedFeatures` double in tests. */
  map: Accessor<QueryableMap | undefined>;
  /** The route the chart DRAWS (`shownRoute`). Read live so a tap resolves against what is on screen. */
  route: Accessor<Route | null>;
  /** True while a route planner is open; `queryAt` answers nothing then. */
  editing: Accessor<boolean>;
  /** Every saved route: the card shows the latest copy of the one tapped. */
  routes?: Accessor<readonly Route[]>;
  /** The live boat→destination metrics, or null with no fix / no leg. Read at
   * resolve time and by `watch`, so the ETA stays honest under an open panel. */
  metrics: Accessor<RouteFollowMetrics | null>;
  /** The registered route planner (core/routePlanner.ts), or null: present,
   * "Edit" opens the route in it. */
  planner: Accessor<RoutePlanner | null>;
  /** The id of the route being followed, or null. Decides between
   * Follow and Stop. */
  activeRouteId: Accessor<string | null>;
  /** Stop following the active route — the model's `stopFollowing`. */
  stopFollowing: () => void;
  /** Give the route another name. Absent hides "Rename". */
  rename?: (route: Route, name: string) => void;
  /** The followed leg's target waypoint id, or null — marks the row and
   * places the Next/Previous controls. Absent → no follow controls. */
  activeWaypointId?: Accessor<string | null>;
  /** Follow this route (already confirmed if another one was followed — the
   * card asks inline). Absent hides "Follow". */
  follow?: (route: Route) => void;
  /** On to the followed route's next waypoint. */
  skipWaypoint?: (delta: 1) => void;
  /** Make a waypoint of this route the target ("Start here"). */
  startAt?: (routeId: string, waypointId: string) => void;
  /** Download the route as a .gpx file (`./download.ts`). Absent hides it. */
  exportGpx?: (route: Route) => void;
  /** Open the leg table on the route (features/legTable). Absent hides it. */
  showLegs?: (route: Route) => void;
  /** The route drawn without being followed (`RoutesModel.showRoute`), and
   * how to take it off the chart — the card's "Hide". */
  viewedRouteId?: Accessor<string | null>;
  hideRoute?: () => void;
}

const nm = (n: number): string => {
  const r = formatRange(n);
  return `${r.value} ${r.unit}`;
};

/** "12.4 nm · 2 h 29 min": how far, and how long at the planned speed. */
function summary(route: Route): string {
  const plan = planRouteMetrics(route.waypoints, route.plan_speed_kn);
  return Number.isFinite(plan.totalSec) ? `${nm(plan.totalNm)} · ${formatDuration(plan.totalSec)}` : nm(plan.totalNm);
}

/** The card's hit for `route` — what a tap on its line yields, and what
 * band.top's tap opens (no `lngLat` then: there is no tapped spot, and the
 * panel must not warp the chart). */
export function routeHit(route: Route, lngLat?: InfoPoint): InfoHit {
  return {
    providerId: ROUTE_PROVIDER_ID,
    id: route.id,
    // A route CONSTRAINS the passage — the info ranking files routes under
    // "regulated" (see types.ts InfoPriority). Never a danger or an aid, so
    // it can't outrank a charted hazard under the same tap.
    priority: "regulated",
    precision: "line",
    title: route.name.trim() || "Route",
    subtitle: summary(route),
    // The tapped spot on the line — marks where the finger landed.
    ...(lngLat ? { lngLat } : {}),
    pointTools: false,
    // The route as tapped, for when it is no longer among the saved ones.
    payload: route,
  };
}

/** A point's own name, or "". The planner calls every bend it puts between two
 * stops "Waypoint": that is no name. */
const ownName = (route: Route, i: number): string => {
  const w = route.waypoints[i];
  const name = w?.name.trim() ?? "";
  return w && !w.stop && name === "Waypoint" ? "" : name;
};
const wpName = (route: Route, i: number): string => ownName(route, i) || `Point ${i + 1}`;

export function createRouteProvider(deps: RouteProviderDeps): InfoProvider {
  const isFollowed = (route: Route): boolean => deps.activeRouteId() === route.id;
  const targetIndex = (route: Route): number => {
    const id = isFollowed(route) ? (deps.activeWaypointId?.() ?? null) : null;
    return id === null ? -1 : route.waypoints.findIndex((w) => w.id === id);
  };
  /** The latest copy of the route tapped: an edit or a rename shows at once. */
  const latest = (hit: InfoHit): Route | null =>
    deps.routes?.().find((r) => r.id === hit.id) ?? (hit.payload as Route | undefined) ?? deps.route();

  /** Under the name: what to do with the route now. */
  const actions = (route: Route): InfoAction[] => {
    const planner = deps.planner();
    const edit = (primary: boolean): InfoAction[] =>
      planner ? [{ label: "Edit", icon: Pencil, primary, run: () => planner.editRoute(route) }] : [];
    if (!isFollowed(route)) {
      const other = deps.activeRouteId();
      return [
        ...(deps.follow && route.waypoints.length > 0
          ? [
              {
                label: "Follow",
                icon: Navigation,
                primary: true,
                run: () => deps.follow!(route),
                // Another route is being sailed: replacing it is never one stray tap.
                ...(other
                  ? { confirm: { question: `Switch to ${route.name.trim() || "this route"}?`, label: "Switch" } }
                  : {}),
              },
            ]
          : []),
        ...edit(false),
        ...(deps.hideRoute && deps.viewedRouteId?.() === route.id
          ? [{ label: "Hide", icon: EyeOff, run: () => deps.hideRoute!() }]
          : []),
      ];
    }
    const i = targetIndex(route);
    const n = route.waypoints.length;
    return [
      ...edit(true),
      { label: "Stop", icon: CircleStop, run: () => deps.stopFollowing() },
      ...(deps.skipWaypoint && i >= 0 && i < n - 1
        ? [{ label: "Next", icon: SkipForward, keepOpen: true, run: () => deps.skipWaypoint!(1) }]
        : []),
      ...(deps.startAt && i >= 0 && n > 1
        ? [
            {
              label: "Steer to…",
              run: () => {},
              form: {
                fields: [
                  {
                    key: "wp",
                    label: "Point",
                    value: route.waypoints[i]!.id,
                    maxLength: 64,
                    options: route.waypoints.map((w, k) => ({ value: w.id, label: `${k + 1}. ${wpName(route, k)}` })),
                  },
                ],
                submitLabel: "Steer here",
                submit: (v: Record<string, string>) => {
                  if (v.wp) deps.startAt!(route.id, v.wp);
                },
              },
            },
          ]
        : []),
    ];
  };

  /** Last on the card: what is rarely wanted. */
  const footerActions = (route: Route): InfoAction[] => [
    ...(deps.showLegs && route.waypoints.length >= 2
      ? [{ label: "Legs", icon: ListOrdered, run: () => deps.showLegs!(route) }]
      : []),
    ...(deps.exportGpx ? [{ label: "GPX", icon: Download, run: () => deps.exportGpx!(route) }] : []),
    // "Go here" keeps one route of its own, named after where it goes.
    ...(deps.rename && route.id !== GO_HERE_ROUTE_ID
      ? [
          {
            label: "Rename",
            icon: TextCursorInput,
            run: () => {},
            form: {
              fields: [{ key: "name", label: "Route name", value: route.name, maxLength: MAX_NAME_LENGTH }],
              submit: (v: Record<string, string>) => deps.rename!(route, v.name ?? ""),
            },
          },
        ]
      : []),
  ];

  return {
    id: ROUTE_PROVIDER_ID,
    label: "Route",

    // The route's identity mark in the list and header — a route glyph. A LINE
    // hit has no per-point symbol, so there is no `icon(hit)`; this fallback is
    // the whole of it (else the seam shows the generic priority chip).
    defaultIcon: RouteIcon,

    queryAt(q: InfoQuery): InfoHit[] {
      // Never surface the route as a subject while the planner is open.
      if (deps.editing()) return [];
      const map = deps.map();
      const route = deps.route();
      // A line needs two points to be drawn (and hit-tested).
      if (!map || !route || route.waypoints.length < 2) return [];
      const { x, y } = q.point;
      const r = q.radius;
      const query = scopedQuery(map, { layerIds: [ROUTE_LINE_LAYER] });
      const features = query([
        [x - r, y - r],
        [x + r, y + r],
      ]);
      if (features.length === 0) return [];
      return [routeHit(route, q.lngLat)];
    },

    // Everything `detail` reads: following starts and stops, the target moves,
    // the route is edited, and the distance runs down, all under an open card.
    watch() {
      deps.routes?.();
      deps.planner();
      deps.activeWaypointId?.();
      deps.viewedRouteId?.();
      if (deps.activeRouteId() !== null) deps.metrics();
    },

    detail(hit: InfoHit): InfoDetail {
      const route = latest(hit);
      if (!route) return { sections: [] };
      const plan = planRouteMetrics(route.waypoints, route.plan_speed_kn);
      const followed = isFollowed(route);
      const ti = targetIndex(route);

      const now: InfoRow[] = [];
      if (ti >= 0) now.push({ label: "Next", value: wpName(route, ti) });
      const m = followed ? deps.metrics() : null;
      if (m) {
        now.push({ label: "To go", value: nm(m.dtgNm) });
        // Becalmed (Infinity): no meaningful arrival.
        if (Number.isFinite(m.ttgDestSec)) now.push({ label: "Arrival", value: formatEta(m.ttgDestSec) });
      }

      // The stops with their distance from the start. A bend, or a point drawn
      // by hand without a name, tells nothing here: the leg table has them all.
      const last = route.waypoints.length - 1;
      const stops: InfoRow[] = route.waypoints.flatMap((w, i) => {
        const shown = i === 0 || i === last || ownName(route, i) !== "" || !!w.stay_min;
        if (!shown) return [];
        return [
          {
            label: `${i === ti ? "→ " : ""}${wpName(route, i)}`,
            value: nm(i === 0 ? 0 : (plan.legs[i - 1]?.cumulativeNm ?? 0)),
          },
        ];
      });

      return {
        title: route.name.trim() || "Route",
        subtitle: followed ? `Following · ${nm(plan.totalNm)}` : summary(route),
        actions: actions(route),
        sections: [{ rows: now }, { label: "Stops", rows: stops }],
        footerActions: footerActions(route),
        evenActions: true,
      };
    },
  };
}
