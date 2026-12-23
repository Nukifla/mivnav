// The fetch wrapper for POST /api/routing/plan (the plugin's backend half) —
// same shape as the host's core/routes.ts client for the route store: a
// thin, injectable wrapper, house lat/lon <-> GeoPoint {lng,lat} translation
// at this one seam so nothing above it has to know the wire spells it
// differently. See the backend's routes.py for the response shape this
// mirrors. Request/response types are local, not `api.generated`'s.
//
// Used by the route planner (./planner/engine: "Go here" and the From/Stop/To
// list) and the route-test probe (./routeTest).

import type { GeoPoint } from "../../../frontend/src/core/chrome/geo";

export type CheckKind = "depth" | "sounding" | "wreck" | "rock" | "obstruction" | "unsurveyed" | "bridge";

/** One thing on the chart that makes a leg one to check by eye. */
export interface CheckReason {
  /** Index of the leg, as in `checkManuallyLegs`. */
  leg: number;
  what: CheckKind;
  /** Charted depth, metres; of a bridge the clearance when closed. */
  leastM?: number;
  /** The deep end of a depth charted as a range. */
  mostM?: number;
  /** On the leg. */
  at: GeoPoint;
}

export interface PlannedWay {
  waypoints: GeoPoint[];
  distanceNm: number;
  /** As `PlanResult.approximateLegs`. */
  approximateLegs: boolean[];
  /** As `PlanResult.checkManuallyLegs`. */
  checkManuallyLegs: boolean[];
  /** Why, of each kind the worst per leg. Not in a `live` answer. */
  checkReasons: CheckReason[];
}

export interface PlanResult {
  /** The real path: `[from, to]` when nothing was in the way, or a bent
   * multi-point route around charted danger — never empty. */
  waypoints: GeoPoint[];
  distanceNm: number;
  /** The standing "no rules stage yet" caveat on a found route, plus one
   * entry per approximate RUN (see `approximateLegs`) explaining why —
   * see the backend's own PlanResponse docstring. */
  warnings: string[];
  /** One entry per leg (`waypoints[i]` -> `waypoints[i + 1]`): `true`
   * where that leg is a straight-line stand-in — a real hazard (start/end
   * itself inside charted danger, or the search otherwise couldn't reach
   * that far), or the grid resolution this corridor was searched at being
   * too coarse to see a real, narrow hazard the exact per-leg re-check
   * still caught — draw it as a warning, not an ordinary route leg. Not
   * only `[0]`/`[length-1]`: a flagged leg can fall anywhere in the
   * middle of a long route. All `false` is the ordinary, fully-exact
   * case. */
  approximateLegs: boolean[];
  /** One entry per leg, same shape/order as `approximateLegs`: `true`
   * where that leg needs a human's own judgement — crosses charted
   * `UNSARE` (unsurveyed area) water, OR crosses a `BRIDGE` this boat
   * can't clear closed but that can mechanically open (this app has no
   * way to confirm an opening is actually available). Purely
   * informational, never a reason a leg was routed differently — both
   * are soft preferences for the search now, not hard hazards
   * (`chartcore::routing::hazards`' own module-doc notes); this is a
   * "check this stretch manually" flag, not a warning of danger. `[]`
   * (never `undefined`) when the backend sent none. */
  checkManuallyLegs: boolean[];
  /** As in `PlannedWay`. */
  checkReasons: CheckReason[];
  /** Other ways there, different in kind and close to this one (round an
   * island the other side), the better ones first. `[]` without any. */
  alternatives: PlannedWay[];
  /** Present only when `planRoute` was called with `debug: true` — one
   * entry per search worth showing (the direct search, or each stitched
   * leg the fine search rejected), each the box it looked in and, for a
   * rejected leg, its constraint rings and search grid. The debug layer's own core
   * payload (#owqqcdqe, 2026-08-10): "add a debugging layer... to check
   * why it puts points where they are". `undefined` when debug wasn't
   * asked for — distinct from `[]` (asked for, genuinely nothing to
   * show), so a caller can tell "not fetched" from "fetched, empty". */
  debugLegs?: DebugLeg[];
  /** Present only when `debug: true` AND the route was stitched along
   * the coarse routing-graph corridor — that corridor, before the fine
   * search refined it, so an odd bend can be told apart as the guide's
   * or the fine search's. */
  debugCoarseWaypoints?: GeoPoint[];
}

/** One real search's own debug geometry — see `PlanResult.debugLegs`.
 *
 * Two shapes land here. The direct search contributes
 * `bbox` + `hazardRings` (`leg_debug_info`, backend). A coarse
 * stitch leg that the fine search REJECTED contributes the richer
 * `find_artifact_route_debug` set — `reason`, `constraintRings` by class,
 * and `field` (the search grid raster). Every field is optional; a
 * renderer draws whatever a given leg carries. */
export interface DebugLeg {
  /** `(w, s, e, n)` degrees — the candidate-cell box this leg's own search
   * actually looked in. Direct-search legs only. */
  bbox?: [number, number, number, number];
  /** Every hazard ring this leg's search treated as unsafe, each a closed
   * polygon ring. Rendered as-is (no hole/fill-rule reconstruction).
   * Raster / direct-artifact legs only. */
  hazardRings?: GeoPoint[][];
  /** WHICH of the fine search's failure points fired: `"ok"` (the leg was
   * fine — a partially-recovered stitch), `"no_field"`, `"start_blocked"`,
   * `"goal_blocked"`, `"severed"` (walkable start and goal, no path
   * between), `"grid_too_large"`. `find_artifact_route_debug` legs only. */
  reason?: string;
  /** The leg's own `(from, to)` — the coarse-guide pair the fine search
   * was asked to connect. */
  from?: GeoPoint;
  to?: GeoPoint;
  /** Ground metres from `from`/`to` to the cell `nearest_walkable` actually
   * snapped to — `null` when that end never snapped at all (chartcore's
   * `f64::NAN` sentinel, turned into JSON `null` server-side: a bare `NaN`
   * literal isn't valid JSON and `JSON.parse` would throw on it), e.g. a
   * `start_blocked`/`goal_blocked` leg's own blocked end.
   * `find_artifact_route_debug` legs only. */
  startSnapM?: number | null;
  goalSnapM?: number | null;
  /** Every constraint class the build produced for this leg's corridor,
   * keyed by name (`hard`, `charted_depth`, `coverage`, `depth_avoid`,
   * `depth_soft`, `unsurveyed`, `caution`, `cable`, `tss`, `preferred`,
   * `survey`, `atba`, `check_manually`), each a list of rings. */
  constraintRings?: Record<string, GeoPoint[][]>;
  /** The fine search's own cell grid — `null` when no field was built. */
  field?: DebugField | null;
}

/** The `"artifact"`/`"mivnav"` fine search's cell grid, for the debug
 * overlay — a raster of what the search could and could not cross. */
export interface DebugField {
  cols: number;
  rows: number;
  cellSizeM: number;
  /** NW, NE, SE, SW as `[lng, lat]` — MapLibre image-source corner order. */
  corners: [[number, number], [number, number], [number, number], [number, number]];
  /** `cols * rows` bytes, row-major from the NW corner — `0` open · `1`
   * hard · `2` unknown-blocked · `3` unknown-graced · `4` soft-penalised.
   * Empty when the grid was too large to serialise. */
  codes: Uint8Array;
  /** The snapped start/goal as `[col, row]`, or `null` when that endpoint
   * had no walkable cell within the grace radius. */
  startCell?: [number, number] | null;
  goalCell?: [number, number] | null;
}

/** base64 (backend `codes_b64`) → one byte per cell. */
function decodeFieldCodes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** How far a plan has got. */
export interface PlanProgress {
  /** The ways so far, the likely best first. `[]`: the last ones led nowhere. */
  ways: WaySoFar[];
}

export interface WaySoFar {
  waypoints: GeoPoint[];
  /** Every leg has passed the check against the charts. Until then the line
   * may cross anything. */
  checked: boolean;
}

const BASE = "/api/routing";
const EVENT_STREAM = "text/event-stream";

export class PlanError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "PlanError";
  }
}

export type PlanFetch = (input: string, init?: RequestInit) => Promise<Response>;

/** Is `plan` the "the router couldn't verify at least one leg of this
 * request" case — a real hazard at an end, the search otherwise couldn't
 * connect all the way, or a leg anywhere in the middle the exact per-leg
 * re-check flagged — rather than the ordinary fully-exact route?
 * Structured, not a warning-text substring match:
 * `PlanResponse.approximate_legs` is exactly this fact, straight from
 * `chartcore.shortest_path` itself. Shared by both callers that need to
 * tell the two apart (./planner/engine/sail.ts, ./routeTest's pill). */
export function planIsUnreachable(plan: Pick<PlanResult, "approximateLegs">): boolean {
  return plan.approximateLegs.some(Boolean);
}

/** What to call a plan with unchecked legs. When only its first or last leg
 * is one, the rest is a real route: to the water nearest an end nobody can
 * sail to. */
export function uncheckedTitle(plan: Pick<PlanResult, "approximateLegs">): string {
  const legs = plan.approximateLegs;
  return !legs.every(Boolean) && !legs.slice(1, -1).some(Boolean)
    ? "Route isn’t checked all the way"
    : "Route may cross charted danger";
}

/** A route is about to be asked for near `at`: lets the server get ready, so
 * the first plan is quick. Nothing depends on it. */
export function prepareRouting(at: GeoPoint | null, fetchImpl: PlanFetch = fetch): void {
  const body = JSON.stringify(at ? { at: { lat: at.lat, lon: at.lng } } : {});
  const headers = { "Content-Type": "application/json" };
  fetchImpl(`${BASE}/prepare`, { method: "POST", headers, body }).catch(() => {});
}

/** `fetchImpl` is the seam a test drives — same shape as
 * `core/autopilot.ts`'s injected fetch, chosen over `mock.module` for the
 * same reason: a module mock leaks across every test file in one bun run
 * (see CLAUDE.md), and this module is reached from more than one. */
export async function planRoute(
  from: GeoPoint,
  to: GeoPoint,
  draftM?: number,
  fetchImpl: PlanFetch = fetch,
  debug = false,
  onProgress?: (progress: PlanProgress) => void,
): Promise<PlanResult> {
  const res = await fetchImpl(`${BASE}/plan`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(onProgress ? { Accept: EVENT_STREAM } : {}),
    },
    body: JSON.stringify({
      from: { lat: from.lat, lon: from.lng },
      to: { lat: to.lat, lon: to.lng },
      ...(draftM !== undefined ? { draft_m: draftM } : {}),
      ...(debug ? { debug: true } : {}),
    }),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new PlanError(res.status, detail || `${res.status} ${res.statusText}`);
  }
  const streamed = res.headers.get("Content-Type")?.startsWith(EVENT_STREAM);
  return planFromWire(
    streamed ? await watchPlan(res, onProgress) : ((await res.json()) as WirePlan),
  );
}

/** One leg asked of the router by the planner. */
export interface RouterQuestion {
  from: GeoPoint;
  to: GeoPoint;
  /** Metres; left out: the boat's own. */
  draftM?: number;
  mastM?: number;
  /** Quick: one way, no fallback, no second-best. */
  live?: boolean;
}

export type NoWayKind = "end_shallow" | "start_shallow" | "no_way" | "land";

export interface RouterAnswer {
  /** The best first. Never empty. */
  ways: PlannedWay[];
  warnings: string[];
  noWay?: { kind: NoWayKind; at?: GeoPoint; depthM?: number; needM?: number };
  /** `live` was asked where only a full plan can answer. */
  liveUnavailable: boolean;
  /** What the router planned for, metres. */
  needM?: number;
  mastM?: number;
}

/** Ask for one leg. `onRough` gets the best line so far while it is looked for. */
export async function askRouter(
  q: RouterQuestion,
  opts: { fetch?: PlanFetch; signal?: AbortSignal; onRough?: (way: WaySoFar) => void } = {},
): Promise<RouterAnswer> {
  const res = await (opts.fetch ?? fetch)(`${BASE}/plan`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: EVENT_STREAM },
    body: JSON.stringify({
      from: { lat: q.from.lat, lon: q.from.lng },
      to: { lat: q.to.lat, lon: q.to.lng },
      ...(q.draftM !== undefined ? { draft_m: q.draftM } : {}),
      ...(q.mastM !== undefined ? { mast_m: q.mastM } : {}),
      ...(q.live ? { live: true } : {}),
    }),
    signal: opts.signal,
  });
  if (!res.ok) throw new PlanError(res.status, await res.text().catch(() => ""));
  const body = res.headers.get("Content-Type")?.startsWith(EVENT_STREAM)
    ? await watchPlan(res, ({ ways }) => ways[0] && opts.onRough?.(ways[0]))
    : ((await res.json()) as WirePlan);
  const plan = planFromWire(body);
  const no = body.no_way;
  return {
    ways: [plan, ...plan.alternatives].map(({ waypoints, distanceNm, approximateLegs, checkManuallyLegs, checkReasons }) => ({
      waypoints,
      distanceNm,
      approximateLegs,
      checkManuallyLegs,
      checkReasons,
    })),
    warnings: plan.warnings,
    noWay: no
      ? {
          kind: no.title_kind,
          at: no.at ? { lng: no.at.lon, lat: no.at.lat } : undefined,
          depthM: no.depth_m ?? undefined,
          needM: no.need_m ?? undefined,
        }
      : undefined,
    liveUnavailable: body.live_unavailable ?? false,
    needM: body.need_m ?? undefined,
    mastM: body.mast_m ?? undefined,
  };
}

export interface DepthProfile {
  /** Below zero it dries. Null also when part of the line has no charted depth. */
  least: { m: number; at: GeoPoint } | null;
  endDepthM: number | null;
  /** Where the line meets land or a danger. */
  blocked: GeoPoint | null;
  /** The last point is on land. */
  land: boolean;
}

/** The charted depths along a line; of one point: how deep it is there. */
export async function depthProfile(
  points: readonly GeoPoint[],
  draftM?: number,
  opts: { fetch?: PlanFetch; signal?: AbortSignal } = {},
): Promise<DepthProfile> {
  const res = await (opts.fetch ?? fetch)(`${BASE}/profile`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      points: points.map((p) => ({ lat: p.lat, lon: p.lng })),
      ...(draftM !== undefined ? { draft_m: draftM } : {}),
    }),
    signal: opts.signal,
  });
  if (!res.ok) throw new PlanError(res.status, await res.text().catch(() => ""));
  const body = (await res.json()) as {
    least: { depth_m: number; at: WirePoint } | null;
    end_depth_m: number | null;
    blocked?: WirePoint | null;
    unknown?: boolean;
    land?: boolean;
  };
  const at = (p: WirePoint): GeoPoint => ({ lng: p.lon, lat: p.lat });
  return {
    least: body.least && !body.unknown ? { m: body.least.depth_m, at: at(body.least.at) } : null,
    endDepthM: body.end_depth_m ?? null,
    blocked: body.blocked ? at(body.blocked) : null,
    land: body.land ?? false,
  };
}

type WirePoint = { lat: number; lon: number };

interface WireReason {
  leg: number;
  what: CheckKind;
  least_m?: number | null;
  most_m?: number | null;
  at: WirePoint;
}

interface WirePlan {
  waypoints: WirePoint[];
  distance_nm: number;
  warnings: string[];
  approximate_legs: boolean[];
  check_manually_legs: boolean[];
  check_reasons?: WireReason[];
  no_way?: { title_kind: NoWayKind; at?: WirePoint | null; depth_m?: number | null; need_m?: number | null } | null;
  live_unavailable?: boolean | null;
  need_m?: number | null;
  mast_m?: number | null;
  alternatives?: {
    waypoints: WirePoint[];
    distance_nm: number;
    approximate_legs: boolean[];
    check_manually_legs?: boolean[];
    check_reasons?: WireReason[];
  }[];
  debug_legs:
    | {
        bbox?: [number, number, number, number];
        hazard_rings?: [number, number][][];
        reason?: string;
        from?: [number, number];
        to?: [number, number];
        start_snap_m?: number | null;
        goal_snap_m?: number | null;
        constraint_rings?: Record<string, [number, number][][]>;
        field?: {
          cols: number;
          rows: number;
          cell_size_m: number;
          corners: [number, number][];
          codes_b64: string;
          start_cell?: [number, number] | null;
          goal_cell?: [number, number] | null;
        } | null;
      }[]
    | null;
  debug_coarse_waypoints: [number, number][] | null;
}

type WirePiece =
  | { kind: "ways"; ways: { waypoints: WirePoint[]; checked: boolean }[] }
  | { kind: "done"; plan: WirePlan }
  | { kind: "error"; status: number; detail: string };

const toPoints = (points: readonly WirePoint[]): GeoPoint[] =>
  points.map((w) => ({ lng: w.lon, lat: w.lat }));

/** An older server gives none. */
const toReasons = (reasons: readonly WireReason[] = []): CheckReason[] =>
  reasons.map((r) => ({
    leg: r.leg,
    what: r.what,
    leastM: r.least_m ?? undefined,
    mostM: r.most_m ?? undefined,
    at: { lng: r.at.lon, lat: r.at.lat },
  }));

/** Read a streamed plan (the backend's `plan_route`) to its end. */
async function watchPlan(
  res: Response,
  onProgress?: (progress: PlanProgress) => void,
): Promise<WirePlan> {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let rest = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) throw new PlanError(0, "the connection to the router was lost");
    const events = (rest + decoder.decode(value, { stream: true })).split("\n\n");
    rest = events.pop()!;
    for (const event of events) {
      const piece = JSON.parse(event.replace(/^data: /, "")) as WirePiece;
      if (piece.kind === "done") return piece.plan;
      if (piece.kind === "error") throw new PlanError(piece.status, piece.detail);
      onProgress?.({
        ways: piece.ways.map((w) => ({ waypoints: toPoints(w.waypoints), checked: w.checked })),
      });
    }
  }
}

function planFromWire(body: WirePlan): PlanResult {
  const ringsToPts = (rings: [number, number][][]): GeoPoint[][] =>
    rings.map((ring) => ring.map(([lng, lat]) => ({ lng, lat })));
  return {
    waypoints: toPoints(body.waypoints),
    distanceNm: body.distance_nm,
    warnings: body.warnings,
    approximateLegs: body.approximate_legs,
    // `?? []`, not a bare pass-through: existing callers/tests built
    // before this field existed send a response with no
    // `check_manually_legs` key at all, and every consumer
    // (`groupApproximateRuns`-shaped indexing, `.some()`) expects a real
    // array, never `undefined`.
    checkManuallyLegs: body.check_manually_legs ?? [],
    checkReasons: toReasons(body.check_reasons),
    alternatives: (body.alternatives ?? []).map((way) => ({
      waypoints: toPoints(way.waypoints),
      distanceNm: way.distance_nm,
      approximateLegs: way.approximate_legs,
      checkManuallyLegs: way.check_manually_legs ?? [],
      checkReasons: toReasons(way.check_reasons),
    })),
    debugLegs: body.debug_legs?.map((leg) => ({
      bbox: leg.bbox,
      hazardRings: leg.hazard_rings ? ringsToPts(leg.hazard_rings) : undefined,
      reason: leg.reason,
      from: leg.from ? { lng: leg.from[0], lat: leg.from[1] } : undefined,
      to: leg.to ? { lng: leg.to[0], lat: leg.to[1] } : undefined,
      startSnapM: leg.start_snap_m,
      goalSnapM: leg.goal_snap_m,
      constraintRings: leg.constraint_rings
        ? Object.fromEntries(
            Object.entries(leg.constraint_rings).map(([k, rings]) => [k, ringsToPts(rings)]),
          )
        : undefined,
      field:
        leg.field == null
          ? leg.field
          : {
              cols: leg.field.cols,
              rows: leg.field.rows,
              cellSizeM: leg.field.cell_size_m,
              corners: leg.field.corners as DebugField["corners"],
              codes: decodeFieldCodes(leg.field.codes_b64),
              startCell: leg.field.start_cell ?? null,
              goalCell: leg.field.goal_cell ?? null,
            },
    })),
    debugCoarseWaypoints: body.debug_coarse_waypoints?.map(([lng, lat]) => ({ lng, lat })),
  };
}
