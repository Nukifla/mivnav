// Vessels (AIS and own ship) as an InfoProvider. A hit resolves from its id
// against the live list, so the panel can open from a list or an alarm as well
// as from a tap.

import { bearingDeg } from "../chrome/geo";
import { formatAgo, formatRangeStr, padDeg, withNickname } from "../format";
import {
  computeCpa,
  knotsFromMs,
  type CpaResult,
  type CrossingAspect,
  type CrossingSide,
  type CpaUnknownReason,
  type Risk,
  type RiskThresholds,
} from "../cpa";
import { degreesDecimalMinutes } from "../coordinate";
import { isNonVesselStation, isSarAircraft, mmsiCountry } from "../mmsi";
import { createVesselIcon, vesselIconModel } from "./BoatGlyph";
import { DEFAULT_SETTINGS, type ChartSettings } from "../style/settings";
import type { VesselOrigin } from "../signalk";
import { cpaVessel, type AisVessel } from "./vessel";
import type {
  InfoAction,
  InfoDetail,
  InfoHit,
  InfoIconProps,
  InfoPoint,
  InfoQuery,
  InfoProvider,
  InfoRow,
} from "./types";
import type { Component } from "solid-js";

export const VESSEL_PROVIDER_ID = "vessels";

// Tap tolerance for a vessel; raises the caller's radius, never lowers it. The
// 8px default (../info/attach.tsx) suits a depth contour, not a ~22px vessel
// symbol a finger can land 11px off.
const VESSEL_TAP_RADIUS_PX = 14;

// Fallback CPA thresholds (OpenCPN's units/defaults), for a caller without
// settings. Real thresholds come from settings.
export const DEFAULT_CPA_THRESHOLDS: RiskThresholds = {
  redCpaNm: 0.5,
  redTcpaMin: 20,
  yellowCpaNm: 1,
  yellowTcpaMin: 30,
};

// Nautical miles, metres under one, using `chrome/geo.ts`'s `formatRange`. `—`
// is this file's own non-finite fallback.
export function formatDistanceNm(nm: number): string {
  if (!Number.isFinite(nm)) return "—";
  return formatRangeStr(nm);
}

/**
 * Three digits and a degree sign, using `chrome/geo.ts`'s `padDeg`. The `—`
 * fallback and the [0, 360) normalisation (a bearing can arrive negative) are
 * this file's own.
 */
export function formatBearingDeg(deg: number): string {
  if (!Number.isFinite(deg)) return "—";
  return `${padDeg(((deg % 360) + 360) % 360)}°`;
}

/** SignalK's m/s to the knots a mariner reads. */
function formatSpeedMs(ms: number): string {
  return `${knotsFromMs(ms).toFixed(1)} kn`;
}

/**
 * Minutes to closest approach, as a phrase. Negative TCPA means closest
 * approach already happened, so it's phrased "X ago": a bare "-4 min" reads as
 * imminent.
 */
export function formatTcpaMin(min: number): string {
  if (!Number.isFinite(min)) return "—";
  const abs = Math.abs(min);
  let span: string;
  if (abs < 1) {
    const secs = Math.round(abs * 60);
    // Rounds to 0s: "now", not "in 0s" or "0s ago".
    if (secs === 0) return "now";
    span = `${secs} s`;
  } else if (abs < 60) span = `${abs < 10 ? abs.toFixed(1) : Math.round(abs)} min`;
  else span = `${Math.floor(abs / 60)} h ${Math.round(abs % 60)} min`;
  return min < 0 ? `${span} ago` : `in ${span}`;
}

/** Metres, without trailing zeroes: 120 m, 4.5 m. */
function formatMetres(m: number): string {
  return `${Number(m.toFixed(1))} m`;
}

/**
 * Degrees and decimal minutes, as a position is written on a chart and read
 * over the radio.
 */
export function formatLatLng(lat: number, lng: number): string {
  return `${dm(lat, "N", "S")}  ${dm(lng, "E", "W", 3)}`;
}

/**
 * Arithmetic is `../coordinate.ts`'s `degreesDecimalMinutes` (shared with
 * `info/pointProvider.ts`'s `dm`); this wrapper only owns the spacing and
 * straight quote.
 */
function dm(value: number, pos: string, neg: string, degWidth = 2): string {
  const hemi = value < 0 ? neg : pos;
  const { deg, min } = degreesDecimalMinutes(value, 3);
  return `${String(deg).padStart(degWidth, "0")}° ${min.padStart(6, "0")}' ${hemi}`;
}

/**
 * An RFC 3339 instant, in UTC and labelled so. Not the viewer's locale: an
 * unlabelled local time misleads across a border. Unparseable input is shown as
 * is.
 */
export function formatInstant(iso: string): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return iso;
  return `${new Date(t).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/** SignalK's status strings are lowercase prose; only the first letter is ours. */
function sentence(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

const ORIGIN_TEXT: Record<VesselOrigin, string> = {
  local: "Own receiver",
  online: "Online — not heard on own receiver",
  both: "Own receiver and online",
};

const RISK_LABEL: Record<Risk, string> = {
  red: "high",
  yellow: "moderate",
  green: "low",
  unknown: "unknown",
};

const ASPECT_TEXT: Record<CrossingAspect, string> = {
  // Describes what we do, relative to the target's bow (see `crossingAspect` in
  // ../cpa.ts for the sign trap). Do not paraphrase to "it passes ahead": that
  // is the opposite claim.
  ahead: "we pass ahead of it",
  astern: "we pass astern of it",
  abeam: "abeam — side by side",
  unknown: "unknown",
};

/**
 * `"abeam"` alone doesn't say which side the target is on; `side` (see
 * `crossingSide` in ../cpa.ts) fills that in.
 */
function aspectText(aspect: CrossingAspect, side: CrossingSide): string {
  if (aspect === "abeam" && side !== "unknown") return `abeam — passing to ${side}`;
  return ASPECT_TEXT[aspect];
}

const UNKNOWN_REASON_TEXT: Record<CpaUnknownReason, string> = {
  "position-unknown": "position not known",
  "own-velocity-unknown": "own course or speed not known",
  "target-velocity-unknown": "target reports no course or speed",
  "no-relative-motion": "no relative motion — the separation does not change",
};

// The collision rows. Always present when own ship is known, even when CPA
// can't be computed: a missing section would read as safe.
function collisionRows(result: CpaResult, bearingDeg: number | undefined): InfoRow[] {
  const rows: InfoRow[] = [];
  if (result.rangeNm !== undefined) {
    rows.push({ label: "Range", value: formatDistanceNm(result.rangeNm) });
  }
  // Range and bearing need only the two positions, so both survive an unknown
  // velocity.
  if (bearingDeg !== undefined) rows.push({ label: "Bearing", value: formatBearingDeg(bearingDeg) });
  if (result.kind === "computed") {
    rows.push({ label: "CPA", value: formatDistanceNm(result.cpaNm), emphasis: result.risk === "red" });
    rows.push({ label: "TCPA", value: formatTcpaMin(result.tcpaMin), emphasis: result.risk === "red" });
    rows.push({ label: "Aspect", value: aspectText(result.aspect, result.side) });
    rows.push({
      label: "Collision risk",
      value: RISK_LABEL[result.risk],
      emphasis: result.risk !== "green", // green is the only one not called out
    });
  } else {
    rows.push({
      label: "Collision risk",
      value: `unknown — ${UNKNOWN_REASON_TEXT[result.reason]}`,
      emphasis: true,
    });
  }
  return rows;
}

/** The one-line verdict that rides in the hit's subtitle. */
function collisionSummary(result: CpaResult): string {
  if (result.kind === "computed") {
    return `CPA ${formatDistanceNm(result.cpaNm)} ${formatTcpaMin(result.tcpaMin)}`;
  }
  if (result.rangeNm !== undefined) {
    return `${formatDistanceNm(result.rangeNm)} away · CPA unknown`;
  }
  return "CPA unknown";
}

// What to call a vessel that told us almost nothing. Every rung is usable
// (radio name, call sign, MMSI for DSC); "AIS target" is for a position-only
// report.
function titleOf(v: AisVessel): string {
  if (v.self) return v.name ?? "Own ship";
  return (
    withNickname(v.name, v.buddyNickname) ??
    v.callsign ??
    (v.mmsi ? `MMSI ${v.mmsi}` : "AIS target")
  );
}

/** The identifying fact, when there is no collision verdict to show instead. */
function descriptorOf(v: AisVessel): string | undefined {
  if (v.shipType) return v.shipType;
  if (v.mmsi) return `MMSI ${v.mmsi}`;
  if (v.aisClass) return `AIS class ${v.aisClass}`;
  return undefined;
}

// Add a row, or, for own ship only, a blank one. A target's missing field is
// noise; own ship's missing field tells the skipper their AIS static data isn't
// configured.
function push(rows: InfoRow[], label: string, value: string | undefined, blank: boolean): void {
  if (value !== undefined) rows.push({ label, value });
  else if (blank) rows.push({ label, value: "—" });
}

/** What it is. */
function vesselRows(v: AisVessel): InfoRow[] {
  const rows: InfoRow[] = [];
  const own = v.self === true;
  if (v.buddy) rows.push({ label: "Buddy", value: "On your buddy list" });
  if (v.buddyNote) rows.push({ label: "Buddy note", value: v.buddyNote });
  push(rows, "MMSI", v.mmsi, own);
  push(rows, "Country", mmsiCountry(v.mmsi), own);
  push(rows, "Call sign", v.callsign, own);
  push(rows, "IMO", v.imo, false);
  push(rows, "Ship type", shipTypeText(v), own);
  push(rows, "AIS class", v.aisClass, own);
  // "Flag" (SignalK's reported flag) and "Country" (MMSI registration) are kept
  // separate deliberately: a mismatch (say, after re-registration) is something
  // a mariner may want to see.
  push(rows, "Flag", v.flag, false);
  push(rows, "Home port", v.port, false);
  push(rows, "Length", v.lengthM === undefined ? undefined : formatMetres(v.lengthM), own);
  push(rows, "Beam", v.beamM === undefined ? undefined : formatMetres(v.beamM), own);
  push(rows, "Draft", v.draftM === undefined ? undefined : formatMetres(v.draftM), own);
  push(rows, "Air draft", v.airHeightM === undefined ? undefined : formatMetres(v.airHeightM), false);
  return rows;
}

function shipTypeText(v: AisVessel): string | undefined {
  if (v.shipType) return v.shipTypeId === undefined ? v.shipType : `${v.shipType} (${v.shipTypeId})`;
  return v.shipTypeId === undefined ? undefined : `AIS type ${v.shipTypeId}`;
}

/** Where it is going. */
function voyageRows(v: AisVessel): InfoRow[] {
  const rows: InfoRow[] = [];
  const own = v.self === true;
  push(rows, "Status", v.navStatus === undefined ? undefined : sentence(v.navStatus), own);
  push(rows, "Destination", v.destination, own);
  push(rows, "ETA", v.etaIso === undefined ? undefined : formatInstant(v.etaIso), own);
  push(rows, "Manoeuvre", v.specialManeuver === undefined ? undefined : sentence(v.specialManeuver), false);
  return rows;
}

/**
 * Where it is and how it is moving. Position is unconditional (a vessel without
 * one is never published, see `VesselTracker.snapshot`), so the panel is never
 * empty.
 */
function motionRows(v: AisVessel, nowMs: number): InfoRow[] {
  const rows: InfoRow[] = [];
  push(rows, "COG", v.cogDeg === undefined ? undefined : formatBearingDeg(v.cogDeg), false);
  push(rows, "SOG", v.sogMs === undefined ? undefined : formatSpeedMs(v.sogMs), false);
  push(rows, "Heading", v.headingDeg === undefined ? undefined : formatBearingDeg(v.headingDeg), false);
  push(
    rows,
    "Rate of turn",
    v.rotDegPerMin === undefined ? undefined : `${v.rotDegPerMin.toFixed(0)}°/min`,
    false,
  );
  push(rows, "Speed through water", v.stwMs === undefined ? undefined : formatSpeedMs(v.stwMs), false);
  rows.push({ label: "Position", value: formatLatLng(v.lat, v.lng) });
  if (!v.self && v.origin) rows.push({ label: "Source", value: ORIGIN_TEXT[v.origin] });
  push(rows, "Fix time", v.positionAtIso === undefined ? undefined : formatInstant(v.positionAtIso), false);
  // Local receive age (this device's clock), not `positionAtIso` (the fix's GPS
  // clock). Own ship omits this: it applies to a remote station.
  if (!v.self && v.receivedAtMs !== undefined) {
    rows.push({ label: "Last received", value: formatAgo((nowMs - v.receivedAtMs) / 1000) });
  }
  return rows;
}

export interface VesselProviderOptions {
  /**
   * The whole live picture, own ship included; see `vesselsFromSignalK`. Read
   * on every query, never cached.
   */
  vessels: () => readonly AisVessel[];
  /**
   * The boat's thresholds (`collisionSettings.ts` `riskThresholds`), so the
   * panel's verdict matches the chart's colour and the alarm.
   */
  thresholds: () => RiskThresholds;
  /** The boat's at-rest SOG (`collision.at_rest_kn`). Absent → `cpa.ts`'s default. */
  atRestKn?: () => number;
  /**
   * Live chart settings, for the per-hit icon (`palette`, `showAisRisk`),
   * matching what the map's `targetFeatures` uses for the same hull. Defaults
   * to `DEFAULT_SETTINGS`: it only affects looks, unlike `thresholds`.
   */
  settings?: () => ChartSettings;
  /**
   * Geographic to screen: a function rather than the map, so tests need no
   * WebGL or DOM.
   */
  project: (p: InfoPoint) => { x: number; y: number };
  /**
   * `Date.now()` ms, for the "Last received" row. A ticking signal
   * (attach.tsx's 1Hz `createClock`) so it counts up while open; `watch` reads
   * it to subscribe. Defaults to a non-ticking `Date.now`.
   */
  now?: () => number;
  /** Extra buttons on a vessel's panel, offered by a feature: core must not
   * know about buddies. */
  actions?: (v: AisVessel) => readonly InfoAction[];
}

// A hit for a vessel from an id alone: a list, search result or alarm calls
// `state.show([vesselInfoHit(id)])` and `detail` resolves it. Title and
// priority are placeholders `detail` overrides.
export function vesselInfoHit(id: string, title = "Vessel"): InfoHit {
  return { providerId: VESSEL_PROVIDER_ID, id, priority: "traffic", precision: "point", title };
}

export function createVesselInfoProvider(opts: VesselProviderOptions): InfoProvider {
  const settings = opts.settings ?? (() => DEFAULT_SETTINGS);
  const now = opts.now ?? (() => Date.now());
  /** Own ship is the vessel that says it is. */
  const own = (): AisVessel | undefined => opts.vessels().find((v) => v.self);

  /**
   * A target's collision assessment, or `undefined` when there is no own ship
   * to assess against, which must not render as an unknown CPA. Own ship has no
   * CPA against itself.
   */
  const assess = (v: AisVessel): CpaResult | undefined => {
    if (v.self) return undefined;
    // AtoN/base/SART stations aren't collision targets: no CPA, priority or
    // Collision section, matching aisSymbols.ts's `stationSymbol`. Nor is a SAR
    // aircraft: it flies, so a CPA against it is meaningless.
    if (isNonVesselStation(v.mmsi) || isSarAircraft(v.mmsi)) return undefined;
    const me = own();
    if (!me) return undefined;
    return computeCpa(cpaVessel(me), cpaVessel(v), {
      thresholds: opts.thresholds(),
      atRestKn: opts.atRestKn?.(),
    });
  };

  /** Bearing from own ship, when there is an own ship to take one from. */
  const bearingTo = (v: AisVessel): number | undefined => {
    const me = own();
    if (!me || v.self) return undefined;
    const b = bearingDeg(me, v);
    return Number.isFinite(b) ? b : undefined;
  };

  const priorityOf = (result: CpaResult | undefined) => {
    // Red outranks a charted wreck, but unknown stays `traffic`: calling it
    // danger would train the mariner to ignore the top of the list.
    if (result?.risk === "red") return "danger" as const;
    if (result?.risk === "yellow") return "hazard" as const;
    return "traffic" as const;
  };

  const subtitleOf = (v: AisVessel, result: CpaResult | undefined) => {
    if (v.self) return v.mmsi ? `Own ship · MMSI ${v.mmsi}` : "Own ship";
    return result ? collisionSummary(result) : descriptorOf(v);
  };

  return {
    id: VESSEL_PROVIDER_ID,
    label: "AIS",

    queryAt(query: InfoQuery): InfoHit[] {
      const r = Math.max(query.radius, VESSEL_TAP_RADIUS_PX);
      const hits: { hit: InfoHit; d: number }[] = [];
      for (const v of opts.vessels()) {
        const { x, y } = opts.project({ lng: v.lng, lat: v.lat });
        const d = Math.hypot(x - query.point.x, y - query.point.y);
        if (!(d <= r)) continue; // negated: a NaN distance is not a hit
        const result = assess(v);
        hits.push({
          d,
          hit: {
            providerId: VESSEL_PROVIDER_ID,
            id: v.id,
            priority: priorityOf(result),
            precision: "point", // always: a vessel is a position
            title: titleOf(v),
            subtitle: subtitleOf(v, result),
            lngLat: { lng: v.lng, lat: v.lat },
            payload: v, // lets a tap resolve without a second lookup; `detail` never requires it
          },
        });
      }
      // Nearest first: the tiebreak between two vessels in the same priority
      // band.
      return hits.sort((a, b) => a.d - b.d).map((h) => h.hit);
    },

    // The live position, never the possibly stale `hit.lngLat`. `undefined`
    // takes the marker off the chart (`locateHit`, ./registry.ts).
    locate(hit: InfoHit): InfoPoint | undefined {
      const v = opts.vessels().find((x) => x.id === hit.id);
      return v && { lng: v.lng, lat: v.lat };
    },

    // The vessel glyph, built from the live record and settings so it turns and
    // recolours while the panel is open. Risk comes from this provider's own
    // `assess`, so colour and rank cannot diverge.
    icon(hit: InfoHit): Component<InfoIconProps> {
      return createVesselIcon(() => {
        const v =
          opts.vessels().find((x) => x.id === hit.id) ?? (hit.payload as AisVessel | undefined);
        if (!v) return undefined;
        return vesselIconModel(v, settings(), assess(v)?.risk ?? "unknown");
      });
    },

    // Subscribes to the whole list, not the target's own record: half of what
    // `detail` shows is a CPA against own ship, which changes as we move even
    // while the target sends nothing.
    watch(): void {
      void opts.vessels();
      void opts.thresholds();
      void now(); // "Last received" counts up on its own; this re-resolves it each tick
    },

    detail(hit: InfoHit): InfoDetail {
      // Resolved from `hit.id` against the live list. The payload, a snapshot
      // from the moment of the tap, is only the fallback.
      const live = opts.vessels().find((v) => v.id === hit.id);
      const stale = live === undefined;
      const v = live ?? (hit.payload as AisVessel | undefined);
      if (!v) {
        return {
          sections: [{ rows: [{ label: "Vessel", value: "no longer being received" }] }],
        };
      }
      const result = assess(v);
      // Not on a stale record: the vessel is gone.
      const actions = stale ? [] : (opts.actions?.(v) ?? []);
      return {
        title: titleOf(v),
        subtitle: subtitleOf(v, result),
        ...(actions.length > 0 ? { footerActions: actions } : {}),
        sections: [
          // What matters at the helm first: collision, motion, destination, and
          // last what kind of ship it is.
          ...(result ? [{ label: "Collision", rows: collisionRows(result, bearingTo(v)) }] : []),
          { label: "Position", rows: motionRows(v, now()) },
          { label: "Voyage", rows: voyageRows(v) },
          { label: "Vessel", rows: vesselRows(v) },
          ...(stale
            ? [
                {
                  rows: [
                    {
                      label: "Note",
                      value: "no longer being received — shown as last heard",
                      emphasis: true,
                    },
                  ],
                },
              ]
            : []),
        ],
      };
    },
  };
}
