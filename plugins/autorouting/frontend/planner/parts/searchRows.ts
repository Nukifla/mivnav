// The lines of "Where to?" as plain data: which ones, in which order.

import { rangeNm, type GeoPoint } from "../../../../../frontend/src/core/chrome/geo";
import type { Route } from "../../../../../frontend/src/core/routes";
import { fold } from "../engine/places";
import type { Place, PlaceRow, PlanStop } from "../types";
import type { SearchFor } from "../ui";

export type SearchRow =
  | { readonly kind: "head"; readonly key: string; readonly text: string; readonly note: string }
  /** `nm`: straight; null: there is nothing to measure from. */
  | { readonly kind: "place"; readonly key: string; readonly place: Place; readonly nm: number | null }
  | { readonly kind: "boat"; readonly key: string }
  | { readonly kind: "last"; readonly key: string; readonly title: string; readonly nm: number }
  | { readonly kind: "route"; readonly key: string; readonly route: Route };
export type PickRow = Exclude<SearchRow, { kind: "head" }>;

export interface SearchInput {
  readonly what: SearchFor;
  /** The text the places below were found for. */
  readonly q: string;
  readonly found: readonly PlaceRow[];
  /** What was typed is a position. */
  readonly position: Place | null;
  readonly nearest: readonly PlaceRow[];
  readonly recent: readonly Place[];
  readonly near: GeoPoint | null;
  readonly stops: readonly PlanStop[];
  readonly last: { readonly title: string; readonly nm: number } | null;
  readonly saved: readonly Route[];
  readonly savedOnly: boolean;
  readonly hasBoat: boolean;
  /** "or tap the chart" */
  readonly tap: string;
}

const MOST_FOUND = 7;
const MOST_NEAREST = 6;
const HERE_NM = 0.3;
const SAME_NM = 0.05;

export const placeKey = (p: Place): string => `${p.lat.toFixed(5)},${p.lng.toFixed(5)}`;

const hasText = (text: string, q: string): boolean => fold(text).includes(fold(q));

export function searchRows(s: SearchInput): SearchRow[] {
  const to = s.what.kind === "to";
  const from = s.what.kind === "from";
  const place = (p: Place & { nm?: number }): SearchRow => ({
    kind: "place",
    key: `p${placeKey(p)}`,
    place: p,
    nm: s.near ? rangeNm(s.near, p) : null,
  });
  const route = (r: Route): SearchRow => ({ kind: "route", key: `r${r.id}`, route: r });
  const head = (text: string, note = ""): SearchRow => ({ kind: "head", key: `h${text}`, text, note });
  /** Neither where we are already, nor a stop there is already. */
  const useful = (p: Place): boolean =>
    (!s.near || rangeNm(s.near, p) > HERE_NM) &&
    (to || from || !s.stops.some((t) => rangeNm(p, t) < SAME_NM));

  if (s.savedOnly) {
    const list = s.q ? s.saved.filter((r) => hasText(r.name, s.q)) : s.saved;
    return [head(list.length ? "Saved routes" : s.q ? `No saved route called “${s.q}”` : "No saved routes yet"), ...list.map(route)];
  }

  if (s.q) {
    const rows: SearchRow[] = [
      ...(s.position ? [place(s.position)] : []),
      ...s.found.filter((p) => to || useful(p)).slice(0, MOST_FOUND).map(place),
      ...(to ? s.saved.filter((r) => hasText(r.name, s.q)).map(route) : []),
    ];
    return rows.length ? rows : [head(`Nothing called “${s.q}” here`, s.tap)];
  }

  // Said once, beside the first heading.
  let note = s.tap;
  const said = (): string => {
    const n = note;
    note = "";
    return n;
  };
  const rows: SearchRow[] = [];
  if (from && s.hasBoat) rows.push({ kind: "boat", key: "boat" });
  if (to && s.last) rows.push(head("Not sailed yet", said()), { kind: "last", key: "last", ...s.last });
  const recent = from ? [] : s.recent.filter(useful);
  if (recent.length) rows.push(head("Recent", said()), ...recent.map(place));
  const taken = new Set(recent.map(placeKey));
  const nearest = s.nearest.filter((p) => useful(p) && !taken.has(placeKey(p))).slice(0, MOST_NEAREST);
  if (nearest.length) rows.push(head("Nearest, straight line", said()), ...nearest.map(place));
  if (!rows.some((r) => r.kind === "head")) rows.push(head("Type a name or a position", said()));
  return rows;
}

/** A name in three pieces, the middle one being what was typed: "gro" finds
 * the "Grö" of Grömitz, as the search itself does. */
export function marked(name: string, q: string): readonly [string, string, string] {
  if (!q) return [name, "", ""];
  const plainly = name.toLowerCase().indexOf(q.toLowerCase());
  if (plainly >= 0) return [name.slice(0, plainly), name.slice(plainly, plainly + q.length), name.slice(plainly + q.length)];
  // One letter can fold into two (ß): remember which one each came from.
  const from: number[] = [];
  let plain = "";
  for (let i = 0; i < name.length; i++) {
    const f = fold(name[i]!);
    plain += f;
    for (let k = 0; k < f.length; k++) from.push(i);
  }
  const text = fold(q);
  let len = text.length;
  let i = plain.indexOf(text);
  if (i < 0) {
    // Several words are looked for one by one; the first one is marked.
    const word = text.split(/\s+/)[0]!;
    len = word.length;
    i = len ? plain.indexOf(word) : -1;
  }
  if (i < 0) return [name, "", ""];
  const a = from[i]!;
  const b = from[i + len - 1]! + 1;
  return [name.slice(0, a), name.slice(a, b), name.slice(b)];
}
