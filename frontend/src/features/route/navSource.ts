// The followed route for the bar at the top of the chart (core/shell/nav).

import { createMemo, type Accessor } from "solid-js";
import { bearingDeg } from "../../core/chrome/geo";
import { knotsFromMs } from "../../core/cpa";
import { createStale } from "../../core/shell/nav/stale";
import type { NavMark, RouteLive, RouteNav } from "../../core/shell/nav/types";
import type { ValueEnv } from "../../core/shell/values/types";
import { selfField, type SignalKState } from "../../core/signalk";
import { shares } from "./graphics";
import { routeMetrics, sailedPart, wpPoint, type RoutesModel } from "./index";

/** Off the track further than this is worth a colour (`route.xte`'s limit). */
const OFF_NM = 0.1;

export interface RouteNavDeps {
  signalk: SignalKState;
  model: Pick<RoutesModel, "followLeg" | "skipWaypoint" | "startAt" | "stopFollowing">;
  env: Pick<ValueEnv, "linkAge" | "fixAge">;
  now: Accessor<number>;
}

/** Turn from one course to the next, -180..180, negative to port. */
export const turnBetween = (from: number, to: number): number => ((((to - from + 180) % 360) + 360) % 360) - 180;

export function createRouteNav(d: RouteNavDeps): RouteNav {
  const leg = createMemo(() => d.model.followLeg(), undefined, {
    equals: (a, b) => a?.route === b?.route && a?.index === b?.index,
  });
  const route = createMemo(() => leg()?.route ?? null);
  const target = createMemo(() => leg()?.index ?? -1);
  /** An end on land is never steered to: not a mark, not in what is left. */
  const sailed = createMemo(() => sailedPart(route()?.waypoints ?? [], target()));
  const measured = createMemo(() => shares(sailed()));

  const marks = createMemo<readonly NavMark[]>(() => {
    const w = sailed();
    const { at, totalNm } = measured();
    return w.map((p, i) => {
      const here = i === 0 ? 0 : (at[i - 1] ?? 0);
      const before = i < 2 ? 0 : (at[i - 2] ?? 0);
      return {
        id: p.id,
        index: i,
        name: p.name.trim() || `Mark ${i + 1}`,
        at: here,
        courseDeg: i === 0 ? null : bearingDeg(wpPoint(w[i - 1]!), wpPoint(p)),
        legNm: i === 0 ? null : (here - before) * totalNm,
      };
    });
  });

  const live = createMemo<RouteLive | null>(() => {
    const l = leg();
    const lat = selfField(d.signalk, "lat");
    const lng = selfField(d.signalk, "lng");
    if (!l || lat === undefined || lng === undefined) return null;
    const sog = selfField(d.signalk, "sogMs");
    const m = routeMetrics({ lat, lng }, sailed(), l.index, knotsFromMs(sog ?? 0));
    const total = measured().totalNm;
    return {
      dtwNm: m.dtwNm,
      dtgNm: m.dtgNm,
      brgDeg: m.brgDeg,
      ttwSec: m.ttgSec,
      ttdSec: m.ttgDestSec,
      sogKn: sog === undefined ? null : knotsFromMs(sog),
      xte: m.xte,
      done: total > 0 ? Math.min(1, Math.max(0, 1 - m.dtgNm / total)) : 0,
    };
  });

  const turnDeg = createMemo<number | null>(() => {
    const next = marks()[target() + 1];
    if (target() < 0 || !next || next.courseDeg === null) return null;
    // Towards the first point there is no leg yet: turn from where we point.
    const now = marks()[target()]?.courseDeg ?? live()?.brgDeg;
    return now === undefined ? null : turnBetween(now, next.courseDeg);
  });

  const etaMs = (index: number): number | null => {
    const m = live();
    const to = marks()[index];
    const at = marks()[target()];
    if (!m || !to || !at || index < target()) return null;
    const nm = m.dtwNm + (to.at - at.at) * measured().totalNm;
    // The same speed the time to the end was worked out with.
    const sec = m.dtgNm > 0 ? (m.ttdSec * nm) / m.dtgNm : 0;
    return Number.isFinite(sec) ? d.now() + sec * 1000 : null;
  };

  const stale = createMemo(createStale(d.signalk, d.env));

  return {
    kind: "route",
    active: () => leg() !== null,
    stale,
    now: d.now,
    marks,
    target,
    turnDeg,
    live,
    etaMs,
    offTrack: createMemo(() => stale() === null && (live()?.xte?.nm ?? 0) > OFF_NM),
    previous: () => d.model.skipWaypoint(-1),
    next: () => d.model.skipWaypoint(1),
    stop: () => d.model.stopFollowing(),
    startAt: (id) => {
      const r = route();
      return r ? d.model.startAt(r.id, id) : Promise.resolve(false);
    },
  };
}
