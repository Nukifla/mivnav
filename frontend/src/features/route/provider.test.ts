/**
 * The route info provider (#RT-INFO): it answers a plain tap on the DRAWN route
 * line from its OWN layer only (via the C5 `scopedQuery` guard, scoped to
 * `ROUTE_LINE_LAYER`), builds a card with the route's name/length
 * (+ what is left of it while following) and its stops, and its "Edit"
 * action opens the route planner's editor on the route (when one is registered). Driven against a
 * `queryRenderedFeatures`-shaped double, like poi/provider.test.ts.
 */

import { describe, expect, test } from "bun:test";
import type { MapGeoJSONFeature } from "maplibre-gl";
import type { QueryableMap } from "../../core/info/queryGuard";
import type { InfoDetail, InfoHit, InfoQuery } from "../../core/info/types";
import { DEFAULT_PLAN_SPEED_KN, type Route } from "../../core/routes";
import { ROUTE_LINE_LAYER } from "./layers";
import { createRouteProvider, ROUTE_PROVIDER_ID, type RouteFollowMetrics, type RouteProviderDeps } from "./provider";
import { GO_HERE_ROUTE_ID } from "./index";
import { routeGlance } from "./RouteList";

const QUERY: InfoQuery = { point: { x: 100, y: 100 }, lngLat: { lng: 10.2, lat: 55.5 }, radius: 8 };

const route = (over: Partial<Route> = {}): Route => ({
  id: "r1",
  name: "Weekend passage",
  waypoints: [
    { id: "a", name: "Start", lat: 55.0, lon: 10.0 },
    { id: "b", name: "", lat: 55.5, lon: 10.5 },
    { id: "c", name: "Harbour", lat: 56.0, lon: 11.0 },
  ],
  plan_speed_kn: DEFAULT_PLAN_SPEED_KN,
  rev: 1,
  updated: 0,
  ...over,
});

const lineFeature = (): MapGeoJSONFeature =>
  ({ source: "route", properties: { kind: "line", id: "r1" }, layer: { id: ROUTE_LINE_LAYER }, id: 1 }) as unknown as MapGeoJSONFeature;

const mapOver = (features: MapGeoJSONFeature[]): QueryableMap => ({
  queryRenderedFeatures: () => features,
  getLayer: () => ({}),
});

interface ProviderOpts {
  features?: MapGeoJSONFeature[];
  drawn?: Route | null;
  editing?: boolean;
  metrics?: RouteFollowMetrics | null;
  /** A route planner is registered; its `editRoute` is this. */
  onEdit?: (r: Route) => void;
  activeRouteId?: string | null;
  onStop?: () => void;
  extra?: Partial<RouteProviderDeps>;
}

const providerOver = (opts: ProviderOpts = {}) =>
  createRouteProvider({
    map: () => mapOver(opts.features ?? [lineFeature()]),
    route: () => (opts.drawn === undefined ? route() : opts.drawn),
    editing: () => opts.editing ?? false,
    metrics: () => opts.metrics ?? null,
    planner: () =>
      opts.onEdit ? { editRoute: opts.onEdit, newRoute: () => {}, goTo: async () => true } : null,
    activeRouteId: () => opts.activeRouteId ?? null,
    stopFollowing: opts.onStop ?? (() => {}),
    ...opts.extra,
  });

describe("queryAt", () => {
  test("returns a hit when the drawn route line is under the tap", () => {
    const hits = providerOver().queryAt(QUERY);
    expect(hits.length).toBe(1);
    expect(hits[0].providerId).toBe(ROUTE_PROVIDER_ID);
    expect(hits[0].id).toBe("r1");
    expect(hits[0].priority).toBe("regulated");
    expect(hits[0].precision).toBe("line");
    expect(hits[0].title).toBe("Weekend passage");
    expect(hits[0].lngLat).toEqual(QUERY.lngLat);
  });

  test("returns nothing when the tap box hits no route line", () => {
    expect(providerOver({ features: [] }).queryAt(QUERY)).toEqual([]);
  });

  test("returns nothing while the editor is open", () => {
    expect(providerOver({ editing: true }).queryAt(QUERY)).toEqual([]);
  });

  test("returns nothing when no route is drawn", () => {
    expect(providerOver({ drawn: null }).queryAt(QUERY)).toEqual([]);
  });

  test("returns nothing for a route with fewer than two waypoints (no line drawn)", () => {
    const one = route({ waypoints: [{ id: "a", name: "Start", lat: 55, lon: 10 }] });
    expect(providerOver({ drawn: one }).queryAt(QUERY)).toEqual([]);
  });

  test("answers nothing before the map exists", () => {
    const p = createRouteProvider({
      map: () => undefined,
      route: () => route(),
      editing: () => false,
      metrics: () => null,
      planner: () => null,
      activeRouteId: () => null,
      stopFollowing: () => {},
    });
    expect(p.queryAt(QUERY)).toEqual([]);
  });
});

const sync = (d: InfoDetail | Promise<InfoDetail>): InfoDetail => {
  if (d instanceof Promise) throw new Error("route detail must be synchronous");
  return d;
};

const hitFor = (r: Route): InfoHit => ({
  providerId: ROUTE_PROVIDER_ID,
  id: r.id,
  priority: "regulated",
  precision: "line",
  title: r.name,
  payload: r,
});

const labels = (d: InfoDetail) => d.actions?.map((a) => a.label);
const rowsOf = (d: InfoDetail) => d.sections.flatMap((x) => x.rows);
const act = (d: InfoDetail, label: string) => [...(d.actions ?? []), ...(d.footerActions ?? [])].find((a) => a.label === label);

describe("detail", () => {
  test("a route not followed: name, length and time, its stops", () => {
    const d = sync(providerOver().detail(hitFor(route())));
    expect(d.title).toBe("Weekend passage");
    expect(d.subtitle).toMatch(/ nm · /);
    expect(rowsOf(d).map((r) => r.label)).toEqual(["Start", "Harbour"]);
  });

  test("the followed route: what is left, the next mark, and no arrival when becalmed", () => {
    const at = (metrics: RouteFollowMetrics) =>
      sync(providerOver({ activeRouteId: "r1", metrics, extra: { activeWaypointId: () => "c" } }).detail(hitFor(route())));
    const d = at({ dtgNm: 12, ttgDestSec: 3600 });
    expect(d.subtitle).toStartWith("Following · ");
    expect(rowsOf(d).map((r) => r.label)).toEqual(["Next", "To go", "Arrival", "Start", "→ Harbour"]);
    expect(rowsOf(d)[0]!.value).toBe("Harbour");
    expect(rowsOf(at({ dtgNm: 12, ttgDestSec: Infinity })).some((r) => r.label === "Arrival")).toBe(false);
  });

  test("the router's bends are not listed, and are named by number as the next mark", () => {
    const r = route({
      waypoints: [
        { id: "a", name: "Start", lat: 55, lon: 10, stop: true },
        { id: "b", name: "Waypoint", lat: 55.5, lon: 10.5, stop: false },
        { id: "c", name: "Harbour", lat: 56, lon: 11, stop: true },
      ],
    });
    const d = sync(providerOver({ activeRouteId: "r1", extra: { activeWaypointId: () => "b" } }).detail(hitFor(r)));
    expect(rowsOf(d).map((x) => [x.label, x.value])[0]).toEqual(["Next", "Point 2"]);
    expect(rowsOf(d).some((x) => x.label.includes("Waypoint"))).toBe(false);
  });

  test("the buttons follow the state: Follow, or Stop / Next / Steer to", () => {
    const extra = { follow: () => {}, skipWaypoint: () => {}, startAt: () => {}, activeWaypointId: () => "b" };
    const onEdit = () => {};
    const idle = sync(providerOver({ onEdit, extra }).detail(hitFor(route())));
    expect(labels(idle)).toEqual(["Follow", "Edit"]);
    expect(act(idle, "Follow")!.primary).toBe(true);
    expect(act(idle, "Follow")!.confirm).toBeUndefined();
    const other = sync(providerOver({ onEdit, extra, activeRouteId: "other" }).detail(hitFor(route())));
    expect(act(other, "Follow")!.confirm).toBeDefined();
    const on = sync(providerOver({ onEdit, extra, activeRouteId: "r1" }).detail(hitFor(route())));
    expect(labels(on)).toEqual(["Edit", "Stop", "Next", "Steer to…"]);
    const last = sync(
      providerOver({ onEdit, activeRouteId: "r1", extra: { ...extra, activeWaypointId: () => "c" } }).detail(hitFor(route())),
    );
    expect(labels(last)).toEqual(["Edit", "Stop", "Steer to…"]);
  });

  test("Edit opens the planner on the route as it is now, not as it was tapped", () => {
    const edited: Route[] = [];
    const now = route({ name: "Renamed", rev: 2 });
    const d = sync(
      providerOver({ onEdit: (x) => edited.push(x), extra: { routes: () => [now] } }).detail(hitFor(route())),
    );
    expect(d.title).toBe("Renamed");
    act(d, "Edit")!.run();
    expect(edited).toEqual([now]);
  });

  test("no Edit with no route planner; Stop works without one", () => {
    let stopped = 0;
    const d = sync(providerOver({ activeRouteId: "r1", onStop: () => stopped++ }).detail(hitFor(route())));
    expect(act(d, "Edit")).toBeUndefined();
    act(d, "Stop")!.run();
    expect(stopped).toBe(1);
  });

  test("GPX and Rename act on the route; the Go here route has no Rename", () => {
    const exported: Route[] = [];
    const named: string[] = [];
    const p = providerOver({ extra: { exportGpx: (r) => exported.push(r), rename: (_r, n) => named.push(n) } });
    const r = route();
    const d = sync(p.detail(hitFor(r)));
    act(d, "GPX")!.run();
    expect(exported).toEqual([r]);
    act(d, "Rename")!.form!.submit({ name: "Home" });
    expect(named).toEqual(["Home"]);
    expect(act(sync(p.detail(hitFor(route({ id: GO_HERE_ROUTE_ID })))), "Rename")).toBeUndefined();
  });
});

describe("route list row glance", () => {
  const wp = (id: string, lat: number, lon: number) => ({ id, name: "", lat, lon });
  const r = (wps: Route["waypoints"]): Route => ({ id: "r", name: "", waypoints: wps, plan_speed_kn: 5, rev: 1, updated: 0 });
  test("point count and total distance", () => {
    // 0°N → 1°N up the meridian: 60 nm.
    expect(routeGlance(r([wp("a", 0, 0), wp("b", 1, 0)]))).toMatch(/^2 WP · 60(\.0+)? nm$/);
  });
  test("no distance without a leg", () => {
    expect(routeGlance(r([wp("a", 0, 0)]))).toBe("1 WP");
    expect(routeGlance(r([]))).toBe("0 WP");
  });
});
