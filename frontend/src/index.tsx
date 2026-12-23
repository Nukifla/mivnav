/* @refresh reload */
import "./core/map/prewarm"; // first: the workers start while the rest loads
import { render } from "solid-js/web";
import { registerSW } from "virtual:pwa-register";
import { loadPlugins } from "./plugins";
import { disabledPlugins, lastDisabledPlugins } from "./core/pluginSwitch";
import App from "./App";
import { prefetchCatalog } from "./core/catalog";
import { remember, remembered } from "./core/bootMemory";
import { checkForNewVersion } from "./core/newVersion";
import { hasStored } from "./core/persist";
import { prefetchDefaultProfile } from "./core/profiles";
import { recallChartDetail, seedChartDetail } from "./core/serverConfig";
import { prefetchOsmWorldCatalog } from "./features/osm_world/catalog";
import { mivportPoiSource } from "./features/poi/mivport";
import { MIVPORT_LIVE_LAYER_ID } from "./features/poi/mivport/liveLayer";
import { MIVPORT_LOCAL_LAYER_ID } from "./features/poi/mivport/localLayer";
import { registerPoiQueryLayers, registerPoiSource } from "./features/poi/sources";
import { loadThemes, recallThemes } from "./core/style/themes/source";
import { describeFetchError, faultHint, setSplashFault, setSplashStatus, splashShowing } from "./core/splash";
import "./index.css";

// Built-in POI sources besides OpenStreetMap, before any plugin's.
registerPoiSource(mivportPoiSource());
// The boat's own mivport changes (features/poi/mivport/localLayer.ts) answer
// taps like the baked POIs, and so does the live layer (liveLayer.ts).
registerPoiQueryLayers([MIVPORT_LOCAL_LAYER_ID, MIVPORT_LIVE_LAYER_ID]);

// Every plugin present under <repo>/plugins (none: an empty object) but the
// ones switched off in Settings → Plugins, registered before anything reads
// settings (the default-profile prefetch below coerces them, plugin slices
// included) and before the app renders, so the POI feature, icons and Layers
// panel see what they add.
const PLUGIN_MODULES = import.meta.glob("../../plugins/*/frontend/index.ts");
/** Fetch and register all but `off`: a plugin that is off isn't even loaded.
 * Its folder is its id, as on the server. */
async function startPlugins(off: ReadonlySet<string>): Promise<void> {
  const wanted = Object.entries(PLUGIN_MODULES).filter(([path]) => !off.has(path.split("/").at(-3)!));
  const loaded = await Promise.all(
    wanted.map(async ([path, load]) => {
      try {
        return [[path, await load()]];
      } catch (e) {
        console.error(`plugin ${path} failed to load`, e);
        return [];
      }
    }),
  );
  loadPlugins(Object.fromEntries(loaded.flat()), off);
}
// From the last list this screen saw, if any. Plugins can't be swapped out of a
// running app, so if the server's list turns out different the app restarts on
// it while still behind the splash; later than that, the next open has it.
const knownOff = lastDisabledPlugins();
const disabledNow = disabledPlugins(2500); // bounded; unreachable = the last list
const pluginsLoaded = (knownOff ? Promise.resolve(knownOff) : disabledNow).then(startPlugins);
if (knownOff) {
  void disabledNow.then((off) => {
    const same = off.size === knownOff.size && [...off].every((id) => knownOff.has(id));
    if (!same && splashShowing()) location.reload();
  });
}

// The app's JS is running: index.html's own load-failure messages stand down
// and the splash status is ours from here (core/splash.ts).
(window as { __mivnavBooted?: boolean }).__mivnavBooted = true;

// A boat plotter PWA stays OPEN for days, and vite-plugin-pwa only checks for
// a new SW on page load, so without an explicit poll it never updates. Poll
// hourly and on focus. The new one installs by itself; the reload is the user's
// to press (core/newVersion.ts), unless the app is still behind the splash.
registerSW({
  immediate: true,
  onNeedReload: () => (splashShowing() ? location.reload() : checkForNewVersion()),
  onRegisteredSW(_swUrl, registration) {
    if (!registration) return;
    const checkForUpdate = () => void registration.update();
    setInterval(checkForUpdate, 60 * 60 * 1000);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") checkForUpdate();
    });
  },
});

/** THE THEME BOOT GATE: both theme halves are awaited BEFORE first render, so
 * a night-palette mariner never gets a frame of day chrome. Best-effort with
 * a timeout, so a cold/unreachable backend doesn't hold the plotter on blank. */
const THEME_BOOT_TIMEOUT_MS = 3000;

/** The theme CSS the server sent last time, until its answer replaces it. */
function recallThemeCss(): boolean {
  const css = remembered<string>("themesCss");
  if (typeof css !== "string") return false;
  const style = document.createElement("style");
  style.textContent = css;
  document.head.appendChild(style);
  return true;
}

function loadThemeCss(): Promise<void> {
  // Same URL as the <link>, so this is the browser's own cached copy.
  const keep = () =>
    void fetch("/api/themes.css")
      .then(async (r) => r.ok && remember("themesCss", await r.text()))
      .catch(() => {});
  return new Promise((resolve) => {
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = "/api/themes.css";
    link.addEventListener("load", () => {
      resolve();
      keep();
    });
    link.addEventListener("error", () => resolve());
    document.head.appendChild(link);
  });
}

function withTimeout(p: Promise<unknown>): Promise<unknown> {
  return Promise.race([p, new Promise((resolve) => setTimeout(resolve, THEME_BOOT_TIMEOUT_MS))]);
}

// Every input of the map's style that comes from the server rides the same
// gate: diffing them in after the map is built froze the main thread (see
// MapView's onMount). A screen that has been here before passes it at once on
// last time's answers (core/bootMemory.ts); the same requests still go out, and
// whatever comes back different is applied then. Only a first-ever open waits,
// with the timeout above.
// The catalog is the server probe the splash reports on: it's the one fetch
// every boot needs, and its failure says whether the server answered at all.
setSplashStatus("Connecting to server…");
const slowServer = setTimeout(() => setSplashStatus("Connecting to server…", "Still waiting for an answer."), 1500);
const catalogProbe = prefetchCatalog().then((err) => {
  clearTimeout(slowServer);
  if (err === undefined) setSplashStatus("Connected · loading settings…");
  else setSplashStatus(describeFetchError(err), faultHint(err, navigator.onLine));
});
const themes = loadThemes();
const themeCss = loadThemeCss();
const chartDetail = seedChartDetail();
const osmWorld = prefetchOsmWorldCatalog();
const unless = (recalled: boolean, answer: Promise<unknown>) => (recalled ? undefined : withTimeout(answer));
void Promise.all([
  unless(recallThemes(), themes),
  unless(recallThemeCss(), themeCss),
  unless(remembered("catalog") !== undefined, catalogProbe),
  unless(recallChartDetail(), chartDetail),
  unless(remembered("osmWorld") !== undefined, osmWorld),
  unless(hasStored("settings"), pluginsLoaded.then(() => prefetchDefaultProfile(false))),
  pluginsLoaded,
]).then(() => {
  clearTimeout(slowServer);
  try {
    render(() => <App />, document.getElementById("root")!);
  } catch (e) {
    // No WebGL, a bug on some device: behind the splash this is a blank page.
    console.error(e);
    const why = e instanceof Error ? e.message : String(e);
    setSplashFault("The app failed to start", why, () => location.reload());
  }
});
