import { clearAllClientState } from "./tileCache";

/**
 * Settings → Advanced's escape hatch: drops caches, Service Worker and this
 * device's settings, then reloads, for stale tiles/icons/assets surviving a
 * deploy. What is cleared: `tileCache.ts`'s `clearAllClientState`.
 */
export async function hardResetClient(): Promise<void> {
  try {
    await clearAllClientState({
      // `typeof` first: the boat's plain-HTTP LAN has neither Cache
      // Storage nor Service Worker (both secure-context-only); a bare
      // reference would throw before `storage.clear()` ran.
      caches: typeof caches !== "undefined" ? caches : undefined,
      serviceWorker: typeof navigator !== "undefined" ? navigator.serviceWorker : undefined,
      storage: localStorage,
    });
  } finally {
    location.reload();
  }
}
