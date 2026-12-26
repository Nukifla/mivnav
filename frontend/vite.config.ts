import { readdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { brotliCompress, gzip } from "node:zlib";
import { defineConfig, type Plugin, type ProxyOptions } from "vite";
import solid from "vite-plugin-solid";
import tailwindcss from "@tailwindcss/vite";
import { VitePWA } from "vite-plugin-pwa";

// The config runs under node/bun, but the project tsconfig is DOM-only and
// pulling in @types/node for one env read is not worth it.
declare const process: { env: Record<string, string | undefined> };

/** Extra hostnames the dev/preview server answers to beyond localhost and
 * bare IPs, e.g. MIVNAV_ALLOWED_HOSTS=.example.org,nav.local when opening the
 * dev server from another device by name. Comma-separated; a leading dot
 * allows every subdomain. */
const allowedHosts = (process.env.MIVNAV_ALLOWED_HOSTS ?? "")
  .split(",")
  .map((h) => h.trim())
  .filter(Boolean);

/** A backend vite can't connect to is answered 502 Bad Gateway — what a real
 * reverse proxy says — instead of vite's default 500, which the boot splash
 * (core/splash.ts `describeFetchError`) would read as the server itself
 * failing rather than not running. Runs before vite's own error handler,
 * which then sees the response already sent and leaves it alone. */
const badGatewayOnRefused: NonNullable<ProxyOptions["configure"]> = (proxy) =>
  proxy.on("error", (_err, _req, res) => {
    // `res` is a raw socket for a WebSocket upgrade: nothing to answer.
    if (!("writeHead" in res) || res.headersSent || res.writableEnded) return;
    res.writeHead(502, { "content-type": "text/plain" }).end("backend unreachable");
  });

/**
 * Write `.br`/`.gz` beside the big build outputs, for the backend to send as
 * they are (backend/mivnav/api/spa.py): compressing 2.6 MB of JS per open is
 * too much work for a Raspberry Pi. Browsers only accept brotli over https.
 */
function precompress(): Plugin {
  let outDir = "";
  return {
    name: "mivnav-precompress",
    apply: "build",
    enforce: "post",
    configResolved: (config) => void (outDir = resolve(config.root, config.build.outDir)),
    async writeBundle() {
      const files = (await readdir(outDir, { recursive: true })).filter((f) => /\.(js|css|wasm|pbf|html)$/.test(f) && f !== "sw.js");
      await Promise.all(
        files.map(async (f) => {
          const path = join(outDir, f);
          const raw = await readFile(path);
          if (raw.length < 1024) return;
          await writeFile(`${path}.gz`, await promisify(gzip)(raw, { level: 9 }));
          await writeFile(`${path}.br`, await promisify(brotliCompress)(raw));
        }),
      );
    },
  };
}

/** Two cuts in MapLibre's own work, both for styles like ours that put the
 * same long expression (the SCAMIN fade) on most of ~175 layers. The regexes
 * are on the minified source, so an upgrade that moves things fails the build:
 * check the reasoning here still holds, then adjust. */
function leanMapLibre(): Plugin {
  const patches: { what: string; find: RegExp; times: number; put: string }[] = [
    {
      // Workers send each tile back with the parsed form of every data-driven
      // paint expression in it: most of the cost of a tile, there and again on
      // arrival. The main thread needs only the zoom stops, and swaps in the
      // layer's own expression before evaluating one
      // (`ProgramConfiguration.updatePaintArrays`).
      what: "leave parsed expressions out of tile messages",
      find: /(\w+)\("(ZoomDependentExpression|ZoomConstantExpression)",(\w+)\)/g,
      times: 2,
      put: '$1("$2",$3,{omit:["_styleExpression"]})',
    },
    {
      // Every layer parses its own copy, on the main thread and in each
      // worker, before the first tile is touched. A parsed expression holds
      // nothing of its layer and is evaluated synchronously, so equal ones
      // (same property spec, same global state) can be one object.
      what: "parse equal expressions once",
      find: /const r=(\w+)\(t,e,n\);if\("error"===r\.result\)throw new Error\(r\.value\.map/g,
      times: 1,
      put:
        "const r=(()=>{const a=$1.seen??=new WeakMap,g=n??$1;let b=a.get(e);b||a.set(e,b=new WeakMap);" +
        "let c=b.get(g);c||b.set(g,c=new Map);const k=JSON.stringify(t);let v=c.get(k);" +
        'return v||(c.size>500&&c.clear(),c.set(k,v=$1(t,e,n))),v})();if("error"===r.result)throw new Error(r.value.map',
    },
  ];
  return {
    name: "mivnav-lean-maplibre",
    transform(code, id) {
      if (!/maplibre-gl\/dist\/maplibre-gl\.js$/.test(id)) return;
      for (const { what, find, times, put } of patches) {
        const found = code.match(find)?.length ?? 0;
        if (found !== times) this.error(`maplibre-gl has changed, can't ${what}: ${found} matches, not ${times}`);
        code = code.replace(find, put);
      }
      return { code, map: null };
    },
  };
}

export default defineConfig({
  plugins: [
    leanMapLibre(),
    precompress(),
    solid(),
    tailwindcss(),
    // PWA: installable app shell, safe offline policy. A stale chart, position
    // or AIS target is a safety hazard, so the service worker never caches
    // live data. It precaches only the built static shell (JS/CSS/HTML/icons).
    //
    // All URLs are relative (start_url/scope "/"): HTTPS and the public host
    // live in an external reverse proxy, so the manifest and SW must work
    // behind it regardless of the origin they are served from.
    VitePWA({
      registerType: "autoUpdate",
      // No SW in the dev server: Vite injects its HMR client into the SW's
      // module graph, and that client touches `document`/`window`, so the
      // worker throws during evaluation. Dev mode has its own small fallback
      // cache instead; see chartProtocol.ts's `registerChartProtocol`.
      devOptions: { enabled: false },
      // injectManifest, not generateSW: tiles need a hand-written fetch
      // handler (src/sw.ts) so MapLibre's own tile worker can fetch them
      // directly.
      strategies: "injectManifest",
      srcDir: "src",
      filename: "sw.ts",
      includeAssets: ["favicon-32x32.png", "apple-touch-icon.png", "icon.svg"],
      manifest: {
        name: "mivnav",
        short_name: "mivnav",
        description: "Chart plotter for sailing boats.",
        start_url: "/",
        scope: "/",
        // Immersive by default: an installed PWA gets a full-screen,
        // chrome-less surface (`fullscreen`), falling back to `standalone`
        // where the platform won't grant it. `display_override` is consulted
        // first (in order) by browsers that support it; `display` is the
        // legacy fallback. iOS Safari ignores `fullscreen` and caps at
        // standalone. NOTE: a `display` change only lands after the PWA is
        // re-installed.
        display: "fullscreen",
        display_override: ["fullscreen", "standalone"],
        // No `orientation` key on purpose: `orientation: "any"` overrides the
        // OS auto-rotate lock. Omitting it makes the PWA respect the system
        // setting; rotation still works via the OS toggle.
        //
        // theme_color is explicitly `undefined`, not merely left out:
        // vite-plugin-pwa merges over a default of "#42b883", and an explicit
        // `undefined` overwrites it so `JSON.stringify` drops the key. Without
        // a theme_color, Android/Chrome draws behind the status bar; any
        // value, black included, is painted as an opaque slab when it falls
        // back from `fullscreen` to `standalone`. Same reason index.html has
        // no theme-color meta tag. The plugin's "theme_color is missing" build
        // warning is safe to ignore: Chrome's install criteria don't include
        // it.
        //
        // Both only land after the PWA is re-installed.
        theme_color: undefined,
        background_color: "#ffffff",
        icons: [
          { src: "pwa-192x192.png", sizes: "192x192", type: "image/png" },
          { src: "pwa-512x512.png", sizes: "512x512", type: "image/png" },
          {
            src: "pwa-maskable-512x512.png",
            sizes: "512x512",
            type: "image/png",
            purpose: "maskable",
          },
        ],
      },
      // `injectManifest` has its own top-level option for the precache
      // manifest; `workbox.globPatterns` is generateSW-only and is ignored
      // here. Precache only the built shell: charts, tiles and the API are not
      // build outputs, so they can never be served from the precache. The ~2
      // MB WASM decoder a plugin can bring is a lazy asset, not shell, and
      // stays out too. The resulting list seeds `self.__WB_MANIFEST`, consumed
      // by `precacheAndRoute` in src/sw.ts.
      injectManifest: {
        globPatterns: ["**/*.{js,css,html,svg,png,ico,woff2}"],
        // The default cap is 2 MiB and the main JS bundle sits just under it,
        // so one more dependency would silently drop the whole app out of the
        // precache.
        maximumFileSizeToCacheInBytes: 8 * 1024 * 1024,
      },
    }),
  ],
  // The @openmeteo packages (used by a plugin) ship an Emscripten `.om` reader
  // that locates its WASM at runtime with `fetch(new
  // URL("om_reader_wasm.web.wasm", import.meta.url))`. esbuild's dep
  // pre-bundling rewrites `import.meta.url` to point inside `.vite/deps/`,
  // where the `.wasm` was never copied, so the fetch falls through to the SPA
  // `index.html`. Excluding the three packages keeps them as real ESM served
  // from node_modules. The production build handles the same `new URL(...,
  // import.meta.url)` natively.
  optimizeDeps: {
    exclude: [
      "@openmeteo/weather-map-layer",
      "@openmeteo/file-reader",
      "@openmeteo/file-format-wasm",
    ],
  },
  server: {
    // Listen on all interfaces so other devices on the network can reach it.
    host: true,
    allowedHosts,
    // Plugins live beside the frontend, in <repo>/plugins (src/plugins.ts).
    fs: { allow: [".", "../plugins"] },
    proxy: {
      // Backend (uv run fastapi dev) listens on 8000 by default; MIVNAV_API
      // points a scratch frontend at a scratch backend (e2e).
      //
      // The prefix is forwarded unchanged: the backend mounts its API under
      // /api (mivnav.api.app), so /api is identical in dev and prod.
      "/api": {
        target: process.env.MIVNAV_API ?? "http://localhost:8000",
        changeOrigin: true,
        configure: badGatewayOnRefused,
        // /api/signalk/stream is a WebSocket: the backend proxies its one
        // SignalK connection to every device over it, and without this the
        // upgrade is answered by vite instead.
        ws: true,
      },
    },
  },
  // `vite preview` (a built `dist/`, service worker included) needs the same
  // /api proxy as `server` above, or every API/tile call 404s from vite's own
  // static server instead of reaching the backend.
  preview: {
    host: true,
    allowedHosts,
    proxy: {
      "/api": {
        target: process.env.MIVNAV_API ?? "http://localhost:8000",
        changeOrigin: true,
        configure: badGatewayOnRefused,
        ws: true,
      },
    },
  },
});
