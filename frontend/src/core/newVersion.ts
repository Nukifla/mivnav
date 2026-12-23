// Is the server serving a newer app than the one running here? Then a notice
// offers to reload. Works by comparing the hashed file names in the server's
// index.html with this page's own, because the boat's plain-HTTP LAN has no
// Service Worker to tell us.

import { onCleanup } from "solid-js";
import type { NoticesModel } from "./chrome/notices";
import { reloadOntoNewBuild } from "./softwareUpdate";

const CHECK_MS = 60_000;
/** How long "Later" keeps quiet about the same version. */
export const LATER_MS = 60 * 60_000;
const NOTICE_ID = "new-version";

/** The build an index.html belongs to: its entry script and stylesheet. Null
 * for anything else (the dev server's page, a proxy's error page). Only the
 * first of each: the running page gains more as chunks load. */
export function buildOf(html: string): string | null {
  const script = /<script[^>]*\ssrc="(\/assets\/[^"]+)"/.exec(html)?.[1];
  if (!script) return null;
  const css = /<link[^>]*\shref="(\/assets\/[^"]+\.css)"/.exec(html)?.[1];
  return [script, css].filter(Boolean).join(" ");
}

export interface VersionWatchSeams {
  running: string | null;
  fetchIndex: () => Promise<string>;
  offer: () => void;
  withdraw: () => void;
  now: () => number;
}

export function createVersionWatch(s: VersionWatchSeams) {
  let shown: string | null = null;
  let quiet: { build: string; until: number } | null = null;
  return {
    async check(): Promise<void> {
      if (!s.running) return;
      let build: string | null;
      try {
        build = buildOf(await s.fetchIndex());
      } catch {
        return; // Restarting or out of reach: the next check will tell.
      }
      if (!build) return;
      if (build === s.running) {
        // Rolled back to what runs here.
        if (shown) s.withdraw();
        shown = null;
        return;
      }
      if (shown) return void (shown = build);
      if (quiet?.build === build && s.now() < quiet.until) return;
      shown = build;
      s.offer();
    },
    later(): void {
      if (shown) quiet = { build: shown, until: s.now() + LATER_MS };
      shown = null;
    },
  };
}

// Read while the app's modules load, before any chunk adds its own files.
const running = typeof document === "undefined" ? null : buildOf(document.documentElement.outerHTML);

async function fetchIndex(): Promise<string> {
  // The query keeps the Service Worker from answering with its stored copy.
  const res = await fetch(`/index.html?check=${Date.now()}`, { cache: "no-store" });
  if (!res.ok) throw new Error(String(res.status));
  return res.text();
}

let checkNow: () => void = () => {};
/** Look now instead of at the next minute (a new Service Worker took over). */
export const checkForNewVersion = (): void => checkNow();

/** Watch for as long as the owner lives. */
export function watchForNewVersion(notices: NoticesModel): void {
  const watch = createVersionWatch({
    running,
    fetchIndex,
    now: () => Date.now(),
    withdraw: () => notices.dismiss(NOTICE_ID),
    offer: () =>
      notices.push({
        id: NOTICE_ID,
        title: "New version on the server",
        detail: "Reload to use it on this screen.",
        sticky: true,
        action: {
          label: "Reload",
          run: () => {
            notices.push({ id: "reloading", title: "Loading the new version…", sticky: true });
            void reloadOntoNewBuild();
          },
        },
        dismiss: { label: "Later", run: watch.later },
      }),
  });
  const check = (): void => {
    if (document.visibilityState === "visible") void watch.check();
  };
  checkNow = check;
  const timer = setInterval(check, CHECK_MS);
  document.addEventListener("visibilitychange", check);
  // A part of the app the server no longer has: it was updated.
  window.addEventListener("vite:preloadError", check);
  onCleanup(() => {
    checkNow = () => {};
    clearInterval(timer);
    document.removeEventListener("visibilitychange", check);
    window.removeEventListener("vite:preloadError", check);
  });
}
