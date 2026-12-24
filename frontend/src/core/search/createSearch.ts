// A search as you type: places and vessels from the server, and a typed
// position as a result of its own. Shared by the search panel and the menu.

import { createEffect, createMemo, createSignal, onCleanup, untrack, type Accessor } from "solid-js";
import type { GeoPoint } from "../chrome/geo";
import { formatCoordinate, parseCoordinate } from "../coordinate";
import { search as runSearch, type SearchResult } from "./client";

const DEBOUNCE_MS = 250;

/** "harbourmaster" → "Harbourmaster". Display only: `category` is whatever raw
 * string the source wrote. */
export function prettyCategory(category: string): string {
  const words = category.replace(/_/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** A query that reads as a position is a result by itself, at once. */
export function coordinateResult(query: string): SearchResult | null {
  const r = parseCoordinate(query);
  if (!r.ok) return null;
  return {
    id: `coordinate:${r.value.lat},${r.value.lng}`,
    source: "coordinate",
    region: "",
    category: null,
    title: formatCoordinate(r.value.lat, r.value.lng),
    text: null,
    lat: r.value.lat,
    lon: r.value.lng,
    data: {},
    updated_at: 0,
  };
}

export interface Search {
  coordinate: Accessor<SearchResult | null>;
  results: Accessor<SearchResult[]>;
  loading: Accessor<boolean>;
  failed: Accessor<boolean>;
}

export function createSearch(query: Accessor<string>, center: Accessor<GeoPoint | undefined>): Search {
  const [results, setResults] = createSignal<SearchResult[]>([]);
  const [loading, setLoading] = createSignal(false);
  const [failed, setFailed] = createSignal(false);
  // Both torn down on the next key, so a fast retype can't land a stale answer.
  createEffect(() => {
    const q = query();
    if (!q.trim()) {
      setResults([]);
      setLoading(false);
      setFailed(false);
      return;
    }
    setLoading(true);
    setFailed(false);
    const ac = new AbortController();
    const timer = setTimeout(() => {
      // untrack: reading center reactively would retrigger this effect (and
      // refire the search) on every map pan tick.
      runSearch(q, ac.signal, untrack(center))
        .then((r) => {
          setResults(r);
          setLoading(false);
        })
        .catch((err) => {
          if ((err as { name?: string })?.name !== "AbortError") {
            setFailed(true);
            setLoading(false);
          }
        });
    }, DEBOUNCE_MS);
    onCleanup(() => {
      clearTimeout(timer);
      ac.abort();
    });
  });
  return { coordinate: createMemo(() => coordinateResult(query())), results, loading, failed };
}
