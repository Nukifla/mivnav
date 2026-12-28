// Places to sail to, from the shared index (/api/search). The harbours around
// are fetched once and searched here: the list is there at once, and a typed
// name only has to ask the server for what lies further off.
//
// And what to call a spot (`nameAt`): after one's own marks, those harbours, what
// else there is at the waterside, and what the charts have (/api/cells/names).

import { deviceSetting } from "../../../../core/persist";
import type { GeoPoint } from "../../../../core/chrome/geo";
import type { SearchResult } from "../../../../core/search/client";
import type { PlanFetch } from "../../routing";
import type { Place, PlaceRow, Places } from "../types";
import { straightNm } from "./line";
import { Lru } from "./lru";

/** The index's words for a harbour: a marina is one too. */
const HARBOUR = new Set(["marina", "harbour"]);
/** Other categories one sails to. The index also has shops, toilets, vessels
 * and notices. */
const OTHER = new Set(["anchorage", "mooring", "bay", "island", "beach", "lock", "fuel", "place", "town", "village", "city"]);

/** Half the size of what is fetched around a point, degrees of latitude. */
const AROUND_DEG = 0.8;
/** This much of it must be left on every side, or it is fetched anew. */
const ENOUGH_DEG = 0.3;
const RECENT = 6;
/** So near to a harbour a point is in it; a bit further, off it. */
const HERE_NM = 0.2;
const OFF_NM = 0.8;
/** So near one is at a mark, a mooring or a quay. */
const AT_NM = 0.1;
/** One's own marks are asked for again after this. */
const MARKS_MS = 10_000;
/** At the waterside: where one lies, and what one goes there for. What stands
 * first is the better name for the spot. */
const WATERSIDE = ["anchorage", "mooring", "fuel", "slipway", "boatyard", "club", "restaurant", "cafe", "pub"];

interface Found extends GeoPoint {
  name: string;
  kind: "harbour" | "place";
  words: string;
}

/** What the charts call a spot (`GET /cells/names`). */
interface ChartNames {
  close: string | null;
  around: string | null;
  sea: string | null;
}

export const fold = (t: string): string =>
  t
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/ß/g, "ss")
    .replace(/ø/g, "o")
    .replace(/æ/g, "ae");

/** The index has a harbour once per source and chart region, each with its own
 * name for it: one of them is enough. The shortest name is the plainest. */
export function distinct(rows: readonly SearchResult[]): Found[] {
  const found = rows
    .flatMap((r): Found[] => {
      const name = r.title?.trim();
      const category = r.category ?? "";
      const harbour = HARBOUR.has(category);
      const detail = String(r.data?.kind_detail ?? category);
      if (!name || r.lat === null || r.lon === null) return [];
      // A harbour office is filed as a marina.
      if (harbour ? !HARBOUR.has(detail) : !OTHER.has(category)) return [];
      return [{ name, lng: r.lon, lat: r.lat, kind: harbour ? "harbour" : "place", words: fold(name) }];
    })
    .sort((a, b) => a.name.length - b.name.length || (a.name < b.name ? -1 : 1));
  const out: Found[] = [];
  for (const f of found) {
    const same = out.some((o) => {
      if (o.kind !== f.kind || Math.abs(o.lat - f.lat) > 0.02) return false;
      const nm = straightNm(o, f);
      return nm < 0.12 || (nm < 1 && o.words === f.words);
    });
    if (!same) out.push(f);
  }
  return out;
}

const row = (f: Found, near: GeoPoint): PlaceRow => ({
  name: f.name,
  lng: f.lng,
  lat: f.lat,
  kind: f.kind,
  nm: straightNm(near, f),
});

/** Best first: a name that begins so, then harbours, then the nearest. */
export function matching(found: readonly Found[], q: string, near: GeoPoint, limit: number): PlaceRow[] {
  const words = fold(q.trim()).split(/\s+/).filter(Boolean);
  const rank = (f: Found): number =>
    (f.words.startsWith(words[0] ?? "") ? 0 : 2) + (f.kind === "harbour" ? 0 : 1);
  return found
    .filter((f) => words.every((w) => f.words.includes(w)))
    .map((f) => ({ f, r: rank(f), nm: straightNm(near, f) }))
    .sort((a, b) => a.r - b.r || a.nm - b.nm)
    .slice(0, limit)
    .map(({ f }) => row(f, near));
}

interface Area {
  at: GeoPoint;
  halfLng: number;
  rows: Promise<readonly Found[]>;
  here: readonly Found[] | null;
}

function coerceRecent(raw: unknown): Place[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((p) => typeof p?.name === "string" && Number.isFinite(p.lng) && Number.isFinite(p.lat))
    .map((p) => ({ name: p.name, lng: p.lng, lat: p.lat, kind: p.kind === "place" ? "place" : "harbour" }) as Place)
    .slice(0, RECENT);
}

export function createPlaces(deps: { fetch?: PlanFetch } = {}): Places {
  const get = async (params: Record<string, string>): Promise<SearchResult[]> => {
    const res = await (deps.fetch ?? fetch)(`/api/search?${new URLSearchParams(params)}`);
    if (!res.ok) throw new Error(`search: ${res.status}`);
    return ((await res.json()) as { results: SearchResult[] }).results ?? [];
  };

  let areas: Area[] = [];
  const holds = (a: Area, p: GeoPoint): boolean =>
    Math.abs(p.lat - a.at.lat) <= AROUND_DEG - ENOUGH_DEG &&
    Math.abs(p.lng - a.at.lng) <= (a.halfLng * (AROUND_DEG - ENOUGH_DEG)) / AROUND_DEG;

  const around = (p: GeoPoint): Area => {
    const had = areas.find((a) => holds(a, p));
    if (had) return had;
    const halfLng = AROUND_DEG / Math.max(0.2, Math.cos((p.lat * Math.PI) / 180));
    const bbox = [p.lng - halfLng, p.lat - AROUND_DEG, p.lng + halfLng, p.lat + AROUND_DEG]
      .map((v) => v.toFixed(4))
      .join(",");
    const area: Area = {
      at: { lng: p.lng, lat: p.lat },
      halfLng,
      here: null,
      rows: Promise.all(
        ["marina", "harbour", "anchorage"].map((category) => get({ category, bbox, limit: "2000" })),
      ).then((all) => (area.here = distinct(all.flat()))),
    };
    areas = [area, ...areas].slice(0, 6);
    // Not remembered as empty: the next look tries again.
    area.rows.catch(() => (areas = areas.filter((a) => a !== area)));
    return area;
  };

  const nearestOf = (found: readonly Found[], near: GeoPoint, limit: number): PlaceRow[] =>
    found
      .filter((f) => f.kind === "harbour")
      .map((f) => row(f, near))
      .sort((a, b) => a.nm - b.nm)
      .slice(0, limit);

  const [recent, setRecent] = deviceSetting<Place[]>("planner.recent", { coerce: coerceRecent });
  const answers = new Lru<readonly Found[]>(60);

  const names = new Lru<string>(300);
  const closest = <T extends GeoPoint>(rows: readonly T[], p: GeoPoint, within: number): { row: T; nm: number } | null => {
    let best: { row: T; nm: number } | null = null;
    for (const row of rows) {
      if (Math.abs(row.lat - p.lat) > 0.02) continue;
      const nm = straightNm(row, p);
      if (nm < (best?.nm ?? within)) best = { row, nm };
    }
    return best;
  };

  const json = async <T>(url: string): Promise<T> => {
    const res = await (deps.fetch ?? fetch)(url);
    if (!res.ok) throw new Error(`${url}: ${res.status}`);
    return (await res.json()) as T;
  };

  type Named = GeoPoint & { name: string };
  let marks: { at: number; rows: Promise<readonly Named[]> } | null = null;
  const markAt = async (p: GeoPoint): Promise<string> => {
    if (!marks || Date.now() - marks.at > MARKS_MS) {
      const rows = json<{ marks: { name: string; lat: number; lon: number }[] }>("/api/marks")
        .then((r) => r.marks.filter((m) => m.name.trim()).map((m) => ({ name: m.name.trim(), lat: m.lat, lng: m.lon })))
        .catch(() => []);
      marks = { at: Date.now(), rows };
    }
    return closest(await marks.rows, p, AT_NM)?.row.name ?? "";
  };

  const watersideAt = async (p: GeoPoint): Promise<string> => {
    const lat = AT_NM / 60;
    const lng = lat / Math.max(0.2, Math.cos((p.lat * Math.PI) / 180));
    const bbox = [p.lng - lng, p.lat - lat, p.lng + lng, p.lat + lat].map((v) => v.toFixed(5)).join(",");
    const rows = (await get({ source: "poi", bbox, limit: "100" })).flatMap((r) => {
      const name = r.title?.trim() ?? "";
      const rank = WATERSIDE.indexOf(r.category ?? "");
      return name.length > 2 && rank >= 0 && r.lat !== null && r.lon !== null ? [{ name, rank, lat: r.lat, lng: r.lon }] : [];
    });
    const rank = Math.min(...rows.map((r) => r.rank));
    return closest(rows.filter((r) => r.rank === rank), p, AT_NM)?.row.name ?? "";
  };

  /** `sure`: everything could be asked. */
  const lookUp = async (p: GeoPoint): Promise<{ name: string; sure: boolean }> => {
    let sure = true;
    const missing = <T>(instead: T) => () => ((sure = false), instead);
    const harbours = around(p).rows.catch(missing<readonly Found[]>([]));
    const chart = json<ChartNames>(`/api/cells/names?lon=${p.lng.toFixed(5)}&lat=${p.lat.toFixed(5)}`).catch(
      missing<ChartNames>({ close: null, around: null, sea: null }),
    );
    const waterside = watersideAt(p).catch(missing(""));
    const harbour = closest(await harbours, p, OFF_NM);
    // Nothing says more than the harbour one is in: no need to wait for the rest.
    if (harbour && harbour.nm <= HERE_NM) return { name: harbour.row.name, sure };
    const { close, around: off, sea } = await chart;
    const name = close || (await waterside) || (harbour && `Off ${harbour.row.name}`) || off || sea || "";
    return { name, sure };
  };

  const nearest: Places["nearest"] = async (near, limit) => {
    try {
      return nearestOf(await around(near).rows, near, limit);
    } catch {
      return [];
    }
  };

  return {
    nearest,
    known(q, near, limit) {
      const found = areas.find((a) => holds(a, near))?.here ?? [];
      return q.trim() ? matching(found, q, near, limit) : nearestOf(found, near, limit);
    },
    async search(q, near, limit) {
      const text = q.trim();
      if (!text) return nearest(near, limit);
      const key = fold(text);
      const nearby = around(near).rows.catch(() => [] as readonly Found[]);
      let far = answers.get(key);
      if (!far) {
        try {
          far = distinct(await get({ q: text, lat: String(near.lat), lon: String(near.lng), limit: "40" }));
          answers.set(key, far);
        } catch {
          far = [];
        }
      }
      const found = [...(await nearby)];
      for (const f of far) if (!found.some((o) => o.kind === f.kind && straightNm(o, f) < 0.12)) found.push(f);
      return matching(found, text, near, limit);
    },
    recent,
    remember(p) {
      if (p.boat || !p.name) return;
      const kept: Place = { name: p.name, lng: p.lng, lat: p.lat, kind: p.kind ?? "place" };
      setRecent((all) => [kept, ...all.filter((o) => o.name !== p.name && straightNm(o, p) > 0.05)].slice(0, RECENT));
    },
    async nameAt(p) {
      const mark = await markAt(p);
      if (mark) return mark;
      const key = `${p.lat.toFixed(4)},${p.lng.toFixed(4)}`;
      const had = names.get(key);
      if (had !== undefined) return had;
      const { name, sure } = await lookUp(p);
      if (sure) names.set(key, name);
      return name;
    },
  };
}
