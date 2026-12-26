// Live-updating detail for the open info panel. `InfoProvider.watch` says when
// a record has changed; `detail` itself stays one-shot.

import { createMemo, createResource, type Accessor } from "solid-js";
import { resolveDetail, watchHit } from "./registry";
import type { InfoDetail, InfoHit, InfoProvider } from "./types";

/**
 * A hit's identity for "is this still the same subject?": provider + id, as in
 * `state.ts`'s `sameHits`. Not the object: a repeat tap or a live re-query
 * hands over a fresh `InfoHit` for the same thing.
 */
export function hitKey(hit: InfoHit): string {
  return `${hit.providerId}\u0000${hit.id}`;
}

/**
 * Resolved record behind `hit`, kept current: the old record stays until a new
 * one lands, so a ticking source refreshes without flashing "Loading…".
 * Only for the same hit: each resolve is tagged with the hit it was asked for,
 * so when the panel swaps to hit B in place the accessor reads `undefined`
 * until B's own record lands, never A's record under B's title.
 */
export function createHitDetail(
  providers: readonly InfoProvider[],
  hit: Accessor<InfoHit | undefined>,
): Accessor<InfoDetail | undefined> {
  // `watchHit` belongs here, in the tracking scope, not in the fetcher: reading
  // a provider's live state is what subscribes the panel to it.
  const ask = createMemo(() => {
    const current = hit();
    if (!current) return null; // `null` is createResource's "nothing to ask"
    watchHit(providers, current);
    return { hit: current };
  });

  // Resolved per hit, not per query: a tap can land on a dozen objects and the
  // user reads one. Async because a provider's record may live elsewhere (AIS's
  // full vessel record).
  const [resolved] = createResource(ask, async ({ hit: current }) => ({
    key: hitKey(current),
    detail: await resolveDetail(providers, current),
  }));
  return () => {
    const r = resolved();
    const current = hit();
    return r && current && r.key === hitKey(current) ? r.detail : undefined;
  };
}
