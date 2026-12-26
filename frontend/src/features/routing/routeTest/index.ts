// Route test: a click-and-see probe for POST /api/routing/plan
// (mivnav/features/routing), switched on in Settings → Diagnostics. It draws
// whatever the router comes back with, plus its debug layer.
//
// Deliberately not the route editor's "Go here": that commits to an actual
// followed leg (SignalK publish, autopilot engagement). Nothing here is boat
// state, and leaving the mode drops it (same `enter`/`leave` = `clear` shape
// as Measure).
//
// Two taps: the first places `from`, the second places `to` and fires the
// request. A third tap starts a new probe.

import { createSignal, type Accessor } from "solid-js";
import { coerceBoolean, deviceSetting } from "../../../core/persist";
import { defineSetting } from "../../../core/settings/registry";
import { DIAGNOSTICS } from "../../../core/settings/device";
import type { SettingsCtx } from "../../../core/settings/ctx";
import type { GeoPoint } from "../../../core/chrome/geo";
import { defineFeature, type AppFeature } from "../../../core/chrome/feature";
import { createRouteTestOverlay } from "./overlay";
import { routeTestCommands } from "./commands";
import { planIsUnreachable, planRoute, type PlanFetch, type PlanResult } from "../routing";

/** The probe's chart-mode id. */
export const ROUTE_TEST_MODE_ID = "routeTest";

/**
 * The pill's one-line status for a completed plan. The backend always appends
 * its standing caveat last (see the backend's `PlanResponse` docstring), so
 * `warnings.slice(0, -1)` is the approximate-end reason(s). Shown verbatim
 * when the route is approximate; a fully-exact route is summarised instead.
 */
function describeResult(r: PlanResult): string {
  if (planIsUnreachable(r)) {
    const base = r.warnings.slice(0, -1).join(" ") || r.warnings[0]!;
    // When the mivnav coarse stitch failed, `debugLegs` carries WHICH of
    // the fine search's failure points fired on the rejected leg — the
    // one thing the warning text cannot say. Surface it after the prose.
    const reasons = [
      ...new Set(
        (r.debugLegs ?? [])
          .map((leg) => leg.reason)
          .filter((x): x is string => !!x && x !== "ok"),
      ),
    ];
    return reasons.length ? `${base} [fine search: ${reasons.join(", ")}]` : base;
  }
  const bends = r.waypoints.length - 2;
  return bends > 0
    ? `Routed around charted danger (${bends} bend${bends === 1 ? "" : "s"})`
    : "Clear — direct line, no charted hazard nearby";
}

export type RouteTestStatus = "idle" | "loading" | "error";

export interface RouteTestModel {
  from: Accessor<GeoPoint | null>;
  to: Accessor<GeoPoint | null>;
  result: Accessor<PlanResult | null>;
  status: Accessor<RouteTestStatus>;
  errorMessage: Accessor<string | null>;
}

export function createRouteTest(opts: { fetch?: PlanFetch } = {}): {
  feature: AppFeature;
  model: RouteTestModel;
} {
  const [from, setFrom] = createSignal<GeoPoint | null>(null);
  const [to, setTo] = createSignal<GeoPoint | null>(null);
  const [result, setResult] = createSignal<PlanResult | null>(null);
  const [status, setStatus] = createSignal<RouteTestStatus>("idle");
  const [errorMessage, setErrorMessage] = createSignal<string | null>(null);

  const clear = () => {
    setFrom(null);
    setTo(null);
    setResult(null);
    setStatus("idle");
    setErrorMessage(null);
  };

  const runPlan = async (a: GeoPoint, b: GeoPoint) => {
    setStatus("loading");
    setErrorMessage(null);
    try {
      // `debug: true` always: this mode is the debugging layer. Every other
      // caller of `planRoute` leaves it off, since the extra
      // hazard-ring/corridor payload can be large (a single coastline ring can
      // run to tens of thousands of points).
      const r = await planRoute(a, b, undefined, opts.fetch, true);
      setResult(r);
      setStatus("idle");
    } catch (e) {
      setStatus("error");
      setErrorMessage(e instanceof Error ? e.message : String(e));
    }
  };

  const model: RouteTestModel = { from, to, result, status, errorMessage };

  // A developer tool, not a sailing one: its button and `T` launcher only
  // exist once this per-device Diagnostics toggle is on. Off by default.
  const [enabled, setEnabled] = deviceSetting<boolean>("routeTestEnabled", {
    coerce: (raw) => coerceBoolean(raw, false),
  });

  const feature = defineFeature({
    id: "routeTest",
    overlay: createRouteTestOverlay(model),
    commands: routeTestCommands(enabled),
    settings: {
      settings: [
        defineSetting<SettingsCtx>({
          id: "routeTestEnabled",
          scope: "device",
          control: { kind: "toggle" },
          label: "Route test tool",
          help: "Show the \"Test route\" button — tap two points to probe the routing backend, with its debug overlay. For development.",
          group: DIAGNOSTICS,
          order: 50,
          default: false,
          coerce: (raw) => coerceBoolean(raw, false),
          read: () => enabled(),
          write: (_c, v) => setEnabled(v as boolean),
        }),
      ],
    },
    modes: [
      {
        id: ROUTE_TEST_MODE_ID,
        label: "Test route",
        hidden: () => !enabled(),
        enter: clear,
        leave: clear,
        hint: () =>
          status() === "loading"
            ? "Checking against live chart data…"
            : !from()
              ? "Tap the start point"
              : !to()
                ? "Tap the end point"
                : "Tap again to start a new test",
        onClick: (click) => {
          const pt: GeoPoint = { lng: click.lngLat.lng, lat: click.lngLat.lat };
          // A completed (or not yet started) probe: the next tap begins a
          // fresh one at the new point, same "two taps in, two taps out"
          // rule Measure uses — `to()`, not `result()`, decides it, so a
          // still-loading probe still resets rather than getting stuck.
          if (!from() || to()) {
            setFrom(pt);
            setTo(null);
            setResult(null);
            setStatus("idle");
            setErrorMessage(null);
          } else {
            setTo(pt);
            void runPlan(from()!, pt);
          }
          return true;
        },
        pill: () => {
          const err = errorMessage();
          const r = result();
          return {
            status:
              status() === "loading"
                ? "Checking…"
                : err
                  ? `Request failed: ${err}`
                  : r
                    ? describeResult(r)
                    : undefined,
            actions: [
              {
                id: "clear",
                label: "Clear",
                disabled: !from() && !to(),
                run: clear,
              },
            ],
          };
        },
      },
    ],
  });

  return { feature, model };
}
