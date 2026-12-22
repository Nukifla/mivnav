// The live picture as plain data, and the difference between two of them.
// Runs in the worker (engine.ts) and on the main thread (signalk.ts): the
// worker works out what changed, the main thread applies it and keeps the
// very same object for everything that did not. No Solid, no DOM.

import type {
  Anchor,
  Autopilot,
  Collision,
  CollisionNotice,
  Course,
  MobMark,
  MobNotice,
  PathValue,
  SignalKStatus,
  Vessel,
} from "../signalk";
import type { CollisionSettings } from "../collisionSettings";
import type { GnssSettings } from "../gnssSettings";
import type { Shallow, ShallowNotice, ShallowSettings } from "../shallow";

/** What the server remembers about this stay at anchor. Any field is null
 * until known. */
export interface AnchorWatch {
  /** ISO 8601, the server's clock. Null when the anchor was already down when
   * the server first heard of it. */
  droppedAt: string | null;
  furthestM: number | null;
  mostWindMs: number | null;
  leastDepthM: number | null;
  windDirAtDropDeg: number | null;
}

/** The server's message, as sent: a whole picture every time. */
export interface Snapshot {
  status?: SignalKStatus;
  self?: Vessel | null;
  targets?: Vessel[];
  autopilot?: Autopilot | null;
  course?: Course | null;
  paths?: Record<string, PathValue>;
  anchor?: Anchor;
  anchorWatch?: AnchorWatch | null;
  collision?: Collision;
  collisionNotices?: Record<string, CollisionNotice>;
  collisionSettings?: CollisionSettings;
  fixLost?: boolean;
  fixAge?: number;
  gnssSettings?: GnssSettings;
  shallow?: Shallow;
  shallowNotice?: ShallowNotice;
  shallowSettings?: ShallowSettings;
  mob?: MobMark;
  mobNotice?: MobNotice;
}

/** Everything but the targets, with absence settled. */
export interface Parts {
  status: SignalKStatus;
  self: Vessel | null;
  autopilot: Autopilot | null;
  course: Course | null;
  paths: Record<string, PathValue>;
  anchor: Anchor | null;
  anchorWatch: AnchorWatch | null;
  collision: Collision | null;
  collisionNotices: Record<string, CollisionNotice>;
  /** The three settings are null until heard, then kept when a message lacks
   * them: a screen cut off still alarms by the last ones. */
  collisionSettings: CollisionSettings | null;
  gnssSettings: GnssSettings | null;
  shallowSettings: ShallowSettings | null;
  fixLost: boolean;
  fixAge: number | null;
  shallow: Shallow | null;
  shallowNotice: ShallowNotice | null;
  mob: MobMark | null;
  mobNotice: MobNotice | null;
}

/** One target, and when (browser clock) its data last changed. */
export interface Row {
  v: Vessel;
  at: number;
}

/** Never changed in place: an unchanged part is the same object in the next. */
export interface LiveState {
  parts: Parts;
  selfAt: number;
  rows: readonly Row[];
}

export const EMPTY: LiveState = {
  parts: {
    // Not "off": off is a fact about the boat, and until the backend has
    // said so we do not have one.
    status: "connecting",
    self: null,
    // Null, not `{}`: nothing heard is not a disengaged pilot. See `Autopilot`.
    autopilot: null,
    course: null,
    paths: {},
    anchor: null,
    anchorWatch: null,
    collision: null,
    collisionNotices: {},
    collisionSettings: null,
    gnssSettings: null,
    shallowSettings: null,
    fixLost: false,
    fixAge: null,
    shallow: null,
    shallowNotice: null,
    mob: null,
    mobNotice: null,
  },
  selfAt: 0,
  rows: [],
};

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/** Equal by value, for anything JSON can hold. Key order does not matter. */
export function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a)) {
    return Array.isArray(b) && a.length === b.length && a.every((v, i) => same(v, b[i]));
  }
  if (!isObj(a) || !isObj(b)) return false;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  for (const k of keys) if (!(k in b) || !same(a[k], b[k])) return false;
  return true;
}

/** How one value became another: replaced, or some of its keys did. A moving
 * ship then costs its few changed numbers, not its name and size again. */
export type Change = { to: unknown } | { set: Obj; drop?: string[] };

export function changeOf(a: unknown, b: unknown): Change {
  if (!isObj(a) || !isObj(b)) return { to: b };
  const set: Obj = {};
  for (const k of Object.keys(b)) if (!(k in a) || !same(a[k], b[k])) set[k] = b[k];
  const drop = Object.keys(a).filter((k) => !(k in b));
  return drop.length ? { set, drop } : { set };
}

export function changed(a: unknown, c: Change): unknown {
  if ("to" in c) return c.to;
  const out = { ...(a as Obj), ...c.set };
  for (const k of c.drop ?? []) delete out[k];
  return out;
}

const PARTS = Object.keys(EMPTY.parts) as (keyof Parts)[];

/** The next picture. `now` stamps what is new or different: the server sends
 * everything whenever ANYTHING changes, so stamping it all would make every
 * silent ship look fresh each time another one moved. */
export function advance(prev: LiveState, s: Snapshot, now: number): LiveState {
  const p = prev.parts;
  const next: Parts = {
    status: s.status ?? "connecting",
    self: s.self ?? null,
    // Straight through, never filled in: the backend already omits every
    // field it hasn't heard; `?? null` only covers the whole key missing.
    autopilot: s.autopilot ?? null,
    course: s.course ?? null,
    paths: s.paths ?? {},
    anchor: s.anchor ?? null,
    anchorWatch: s.anchorWatch ?? null,
    collision: s.collision ?? null,
    collisionNotices: s.collisionNotices ?? {},
    collisionSettings: s.collisionSettings ?? p.collisionSettings,
    gnssSettings: s.gnssSettings ?? p.gnssSettings,
    shallowSettings: s.shallowSettings ?? p.shallowSettings,
    fixLost: s.fixLost === true,
    fixAge: s.fixAge ?? null,
    shallow: s.shallow ?? null,
    shallowNotice: s.shallowNotice ?? null,
    mob: s.mob ?? null,
    mobNotice: s.mobNotice ?? null,
  };
  for (const k of PARTS) if (same(p[k], next[k])) (next as unknown as Obj)[k] = p[k];

  const old = new Map(keyed(prev.rows.map((r) => r.v)).map((key, i) => [key, prev.rows[i]]));
  const targets = s.targets ?? [];
  const keys = keyed(targets);
  const rows = targets.map((v, i): Row => {
    const was = old.get(keys[i]);
    return was && same(was.v, v) ? was : { v, at: now };
  });
  const still = rows.length === prev.rows.length && rows.every((r, i) => r === prev.rows[i]);
  return {
    parts: next,
    selfAt: next.self === p.self ? prev.selfAt : now,
    rows: still ? prev.rows : rows,
  };
}

/** Who each target is, best first, as `vesselId` (info/vessel.ts) decides it.
 * Made unique, so two nameless ships on one spot stay two rows. */
function keyed(targets: readonly Vessel[]): string[] {
  const seen = new Set<string>();
  return targets.map((v) => {
    let key = (v as { id?: string }).id || (v.mmsi ? `mmsi:${v.mmsi}` : `at:${v.lat},${v.lng}`);
    while (seen.has(key)) key += "'";
    seen.add(key);
    return key;
  });
}

export interface Patch {
  parts?: Partial<Record<keyof Parts, Change>>;
  selfAt?: number;
  rows?: {
    /** For each new row, which old row it was (-1: a new ship). Left out
     * when the list is the same ships in the same order. */
    from?: number[];
    /** `[row, change, at]` for every new or changed row not in `moves`. */
    set: [number, Change, number][];
    /** Rows where only numbers changed: nearly all of them. */
    moves?: Moves[];
  };
}

/** Rows whose same few numbers changed (`lng`, `lat`, `cogDeg`…), as one flat
 * list: `row, at, ...values` for each. Two hundred little objects cost the
 * main thread more to unpack than the message they came from. */
export interface Moves {
  keys: string[];
  data: Float64Array;
}

/** What turns `a` into `b`, or null. Both from `advance`, so an unchanged
 * part is the same object and costs one comparison. */
export function diff(a: LiveState, b: LiveState): Patch | null {
  const patch: Patch = {};
  for (const k of PARTS) {
    if (a.parts[k] !== b.parts[k]) (patch.parts ??= {})[k] = changeOf(a.parts[k], b.parts[k]);
  }
  if (a.selfAt !== b.selfAt) patch.selfAt = b.selfAt;
  if (a.rows !== b.rows) {
    const index = new Map(keyed(a.rows.map((r) => r.v)).map((key, i) => [key, i]));
    const from = keyed(b.rows.map((r) => r.v)).map((key) => index.get(key) ?? -1);
    const set: [number, Change, number][] = [];
    const moves = new Map<string, { keys: string[]; data: number[] }>();
    b.rows.forEach((row, i) => {
      const was = a.rows[from[i]];
      if (was === row) return;
      const c = changeOf(was?.v, row.v);
      if ("to" in c || c.drop || Object.values(c.set).some((v) => typeof v !== "number")) {
        set.push([i, c, row.at]);
        return;
      }
      const keys = Object.keys(c.set);
      const kind = keys.join();
      let m = moves.get(kind);
      if (!m) moves.set(kind, (m = { keys, data: [] }));
      m.data.push(i, row.at, ...(Object.values(c.set) as number[]));
    });
    patch.rows = { set };
    if (from.length !== a.rows.length || from.some((f, i) => f !== i)) patch.rows.from = from;
    if (moves.size) patch.rows.moves = [...moves.values()].map((m) => ({ keys: m.keys, data: Float64Array.from(m.data) }));
  }
  return patch.parts || patch.rows || patch.selfAt !== undefined ? patch : null;
}

export function applyPatch(a: LiveState, patch: Patch): LiveState {
  let parts = a.parts;
  if (patch.parts) {
    const next = { ...a.parts } as unknown as Obj;
    for (const [k, c] of Object.entries(patch.parts)) next[k] = changed(next[k], c);
    parts = next as unknown as Parts;
  }
  let rows = a.rows;
  if (patch.rows) {
    const next = patch.rows.from ? patch.rows.from.map((i) => a.rows[i]) : a.rows.slice();
    for (const [i, c, at] of patch.rows.set) next[i] = { v: changed(next[i]?.v, c) as Vessel, at };
    for (const { keys, data } of patch.rows.moves ?? []) {
      for (let d = 0; d < data.length; ) {
        const i = data[d++];
        const at = data[d++];
        const v = { ...next[i].v } as unknown as Obj;
        for (const k of keys) v[k] = data[d++];
        next[i] = { v: v as unknown as Vessel, at };
      }
    }
    rows = next;
  }
  return { parts, selfAt: patch.selfAt ?? a.selfAt, rows };
}
