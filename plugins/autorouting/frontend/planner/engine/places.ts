// Places to sail to, from the shared index (/api/search). The harbours around
// are fetched once and searched here: the list is there at once, and a typed
// name only has to ask the server for what lies further off.

import { deviceSetting } from "../../../../../frontend/src/core/persist";
import type { GeoPoint } from "../../../../../frontend/src/core/chrome/geo";
import type { SearchResult } from "../../../../../frontend/src/core/search/client";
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

interface Found extends GeoPoint {
  name: string;
  kind: "harbour" | "place";
  words: string;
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
  const nameIn = (found: readonly Found[], p: GeoPoint): string => {
    let best: Found | null = null;
    let nm = OFF_NM;
    for (const f of found) {
      if (Math.abs(f.lat - p.lat) > 0.02) continue;
      const d = straightNm(f, p);
      if (d < nm) {
        nm = d;
        best = f;
      }
    }
    if (!best) return "";
    return nm <= HERE_NM ? best.name : `Off ${best.name}`;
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
      const key = `${p.lat.toFixed(4)},${p.lng.toFixed(4)}`;
      const had = names.get(key);
      if (had !== undefined) return had;
      try {
        const name = nameIn(await around(p).rows, p);
        names.set(key, name);
        return name;
      } catch {
        return "";
      }
    },
  };
}
