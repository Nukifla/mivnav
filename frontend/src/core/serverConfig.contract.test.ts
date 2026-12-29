import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Drift guard for the server config schema. serverConfig.ts hand-types the
// config document the backend returns from GET /config and accepts on PATCH
// /config. The authority is the Pydantic `Config` model, assembled in
// backend/mivnav/config/model.py from per-feature slice classes (see CLASS_FILE
// below). A field the UI does not model is silently invisible to the settings
// panel.
//
// This lists the backend's config fields per section and asserts the frontend
// type covers them. A new backend field fails here until it is either mirrored
// or added to BACKEND_ONLY with a reason.

const MODEL_PY = join(import.meta.dir, "../../../backend/mivnav/config/model.py");
const SERVER_CONFIG_TS = join(import.meta.dir, "serverConfig.ts");
const ROUTING_CONFIG_TS = join(import.meta.dir, "../features/routing/config.ts");

// Config slice classes that live in their feature's own package. Anything not
// listed is defined in MODEL_PY.
const CLASS_FILE: Record<string, string> = {
  OchartsConfig: join(import.meta.dir, "../../../backend/mivnav/features/ocharts/config.py"),
  NavConfig: join(import.meta.dir, "../../../backend/mivnav/features/route/config.py"),
  RoutingConfig: join(import.meta.dir, "../../../backend/mivnav/features/routing/config.py"),
  TrackConfig: join(import.meta.dir, "../../../backend/mivnav/features/track/config.py"),
  MivportConfig: join(import.meta.dir, "../../../backend/mivnav/features/poi/mivport/config.py"),
  PoiConfig: join(import.meta.dir, "../../../backend/mivnav/features/poi/config.py"),
};

/**
 * The fields of a Pydantic model class, from its source file (CLASS_FILE,
 * falling back to MODEL_PY). A field is a `name: type` at the class's own
 * 4-space indent; `model_config`, methods (`def`), decorators and `@property`
 * computed values are not fields and are skipped by construction (none match `^
 * name:`). Throws on an unknown class so a rename fails loud rather than
 * yielding an empty set.
 */
function pyFields(cls: string): string[] {
  const path = CLASS_FILE[cls] ?? MODEL_PY;
  const src = readFileSync(path, "utf8");
  const lines = src.split("\n");
  const start = lines.findIndex((l) => new RegExp(`^class ${cls}\\(`).test(l));
  if (start === -1) throw new Error(`class ${cls} not found in ${path}`);
  const fields: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^class /.test(line) || /^\S/.test(line)) break; // next class / dedent to module level
    const m = line.match(/^ {4}(\w+)\s*:/);
    if (m && m[1] !== "model_config") fields.push(m[1]);
  }
  if (fields.length === 0) throw new Error(`no fields parsed for ${cls}`);
  return fields;
}

/** The property names of a TS `export interface`, from the source. */
function tsInterfaceFields(src: string, name: string): string[] {
  const m = src.match(new RegExp(`export interface ${name}\\s*\\{([\\s\\S]*?)\\n\\}`));
  if (!m) throw new Error(`interface ${name} not found in ${SERVER_CONFIG_TS}`);
  return [...m[1].matchAll(/^\s*(\w+)\??\s*:/gm)].map((f) => f[1]);
}

/** The keys of an inline object typing one field of an interface, e.g. the
 * `credentials: { ocharts: … }` member of ServerConfig. */
function tsInlineObjectKeys(src: string, iface: string, field: string): string[] {
  const body = src.match(new RegExp(`export interface ${iface}\\s*\\{([\\s\\S]*?)\\n\\}`));
  if (!body) throw new Error(`interface ${iface} not found`);
  const m = body[1].match(new RegExp(`${field}\\s*:\\s*\\{([^}]*)\\}`));
  if (!m) throw new Error(`inline object field ${field} not found on ${iface}`);
  return [...m[1].matchAll(/(\w+)\s*:/g)].map((f) => f[1]);
}

const tsSrc = readFileSync(SERVER_CONFIG_TS, "utf8");

/**
 * Backend config fields the frontend does not model, each with the reason it is
 * safe to omit. Anything not listed here must appear in the matching frontend
 * type — that is the gate.
 */
const BACKEND_ONLY: Record<string, string> = {
  // Each out-of-tree plugin's own settings block (backend mivnav.plugins),
  // validated by that plugin; the core settings UI never reads or writes it.
  "Config.plugins": "per-plugin settings, opaque to the core UI",
  // Read and written through /plugins (Settings → Plugins), not the config
  // document — the switch also has to list what is installed.
  "Config.plugins_disabled": "switched via /plugins (Settings → Plugins)",
  "RoutingConfig.mivnav_leg_m": "auto-router tuning, no panel edits it",
  "RoutingConfig.artifact_auto_build_idle_min": "auto-router tuning, no panel edits it",
  "RoutingConfig.artifact_previous_edition_fallback": "auto-router tuning, no panel edits it",
  "RoutingConfig.sail_polar": "a whole table, read and set through /routing/polar (features/routing/polar.ts)",
  "Config.weather": "where the forecasts come from (features/weather), hand-edited; the areas are datasets",
  "Config.migrations_done": "migration bookkeeping, never edited",
  // The device's stable SignalK identity, minted once by the access-request
  // handshake and never edited by a human. The backend owns it end to end
  // (signalkAccess.ts); nothing in the settings UI reads or writes it.
  "Config.signalk_client_id":
    "device identity minted by the access-request flow; never shown or edited",
  // The autopilot write token: a secret, always null on the wire (redacted),
  // obtained via the access-request handshake and never typed by hand. Its
  // presence is surfaced through meta.signalk_token_set, so — unlike the
  // o-charts password, which has a form (OchartsCredentialsView) — the config
  // document type models no signalk credentials at all.
  "CredentialsConfig.signalk":
    "write-only token from the access-request flow; presence shown via meta.signalk_token_set",
  // The mivport login: the token is a secret (redacted on the wire), set and
  // dropped only by /mivport/account/{login,register,device,logout}; the
  // username and role reach the UI through GET /mivport/account
  // (features/poi/mivport), never through the config document.
  "CredentialsConfig.mivport":
    "mivport token + username, managed by the /mivport/account routes; the UI reads the account there",
  // The POI slice is modelled for `osm_imports` alone (Settings →
  // Advanced). The Overpass endpoints and bake zooms are backend tuning —
  // hand-edit + POST /config/reload — no panel edits them.
  "PoiConfig.overpass_url": "Overpass endpoint, backend tuning",
  "PoiConfig.overpass_fallback_urls": "Overpass fallbacks, backend tuning",
  "PoiConfig.overpass_use_area": "Overpass query shape, backend tuning",
  "PoiConfig.min_zoom": "POI bake zoom range, backend tuning",
  "PoiConfig.max_zoom": "POI bake zoom range, backend tuning",
  // Satellite imagery sources + the offline PMTiles data-location — the exact
  // parallel of the POI slice. The client drives satellite through the dedicated
  // /satellite/{catalog,tiles,sets} + /ingest/satellite endpoints (source picker,
  // region bake, per-set management) and toggles the overlay via a device
  // setting, so the server-config document models no satellite slice.
  "Config.satellite":
    "satellite imagery source + PMTiles data-location tuning; the client uses the /satellite and /ingest/satellite endpoints + a device overlay toggle, not server config",
  // The Protomaps basemap's build host, zoom range and pmtiles-binary tuning
  // (mivnav.features.osm_world.config), like the poi/satellite slices above.
  // The client reads /osm_world/catalog + /osm_world/tiles, bakes through
  // /datasets, and toggles visibility via the device setting showOsmBase.
  "Config.osm_world":
    "osm_world build-host/zoom/pmtiles-binary tuning; the client uses /osm_world/catalog + /osm_world/tiles + /datasets and the shared showOsmBase overlay toggle, not server config",
  // The shared search index's SQLite path. The client only calls GET /search
  // (core/search); it does not manage where the index file lives.
  "Config.search":
    "shared search index data-location tuning; the client only calls GET /search, not server config",
  // Declared offline datasets (id/provider/region/schedule/params), managed
  // through the dedicated GET/POST/DELETE /datasets endpoints rather than as a
  // document field.
  "Config.datasets":
    "declared datasets are managed via the dedicated /datasets endpoints, not server config",
  // The Niord source's host/firing-area/attachment-cache tuning
  // (mivnav.features.notices.config). The client reads /notices/* and toggles
  // the overlay via device settings; no settings panel edits this slice. Which
  // regions and when are not here: each notices dataset carries them (Datasets
  // tab, /datasets).
  "Config.notices":
    "Niord source tuning (host, firing areas, attachment cache); regions and schedule live on notices datasets (/datasets), the client uses /notices/* and device overlay toggles",
};

/** Each backend model mapped to the frontend type that must cover it. */
const SECTIONS: { py: string; fields: string[] }[] = [
  { py: "OchartsConfig", fields: tsInterfaceFields(tsSrc, "OchartsServerConfig") },
  { py: "NavConfig", fields: tsInterfaceFields(tsSrc, "NavServerConfig") },
  { py: "SignalKConfig", fields: tsInterfaceFields(tsSrc, "SignalKServerConfig") },
  { py: "TrackConfig", fields: tsInterfaceFields(tsSrc, "TrackServerConfig") },
  { py: "UpdatesConfig", fields: tsInterfaceFields(tsSrc, "UpdatesServerConfig") },
  { py: "NetworkConfig", fields: tsInterfaceFields(tsSrc, "NetworkServerConfig") },
  { py: "MivportConfig", fields: tsInterfaceFields(tsSrc, "MivportServerConfig") },
  { py: "PoiConfig", fields: tsInterfaceFields(tsSrc, "PoiServerConfig") },
  { py: "RoutingConfig", fields: tsInterfaceFields(readFileSync(ROUTING_CONFIG_TS, "utf8"), "AutoroutingConfig") },
  { py: "Config", fields: tsInterfaceFields(tsSrc, "ServerConfig") },
  { py: "OchartsCredentials", fields: tsInterfaceFields(tsSrc, "OchartsCredentialsView") },
  { py: "CredentialsConfig", fields: tsInlineObjectKeys(tsSrc, "ServerConfig", "credentials") },
];

describe("server config schema stays in lockstep with the backend model", () => {
  test("the parse is non-trivial (guards against a vacuous pass)", () => {
    expect(pyFields("OchartsConfig").length).toBeGreaterThan(5);
    expect(tsInterfaceFields(tsSrc, "OchartsServerConfig").length).toBeGreaterThan(5);
  });

  for (const { py, fields } of SECTIONS) {
    test(`${py}: every user-facing backend field is modelled by the frontend`, () => {
      const frontend = new Set(fields);
      const missing = pyFields(py).filter(
        (f) => !frontend.has(f) && !(`${py}.${f}` in BACKEND_ONLY),
      );
      expect(missing).toEqual([]);
    });
  }

  test("the prefetch knob is modelled (the divergence this test was added for)", () => {
    // A user-facing o-charts setting the panel must be able to see.
    expect(tsInterfaceFields(tsSrc, "OchartsServerConfig")).toContain("prefetch");
  });

  test("the serving-detail tuning knobs are modelled (Chart detail advanced)", () => {
    // The serving-detail settings the "Chart detail (advanced)" section reads
    // and writes. The generic backend→frontend check above covers them too;
    // this pins the frontend side so a rename cannot silently drop a control.
    const fields = tsInterfaceFields(tsSrc, "OchartsServerConfig");
    for (const knob of [
      "over_zoom",
      "under_zoom",
      "detail_gap",
      "overview_detail_cutoff",
      "max_cells_per_tile",
    ])
      expect(fields).toContain(knob);
  });

  test("the chart-detail bias is modelled (the Chart detail slider)", () => {
    // `chart_detail` is the SCAMIN bias B the "Chart detail" slider writes and
    // the chart style reads client-side to stay on the server's own drop
    // boundary. Pinned so a rename can't drop it.
    expect(tsInterfaceFields(tsSrc, "OchartsServerConfig")).toContain("chart_detail");
  });

  test("every BACKEND_ONLY exclusion still names a real backend field", () => {
    // A stale exclusion is a hole in the gate — if the backend drops the field,
    // its excuse must go too, or a future re-add sails through unmodelled.
    for (const dotted of Object.keys(BACKEND_ONLY)) {
      const [cls, field] = dotted.split(".");
      expect(pyFields(cls)).toContain(field);
    }
  });
});
