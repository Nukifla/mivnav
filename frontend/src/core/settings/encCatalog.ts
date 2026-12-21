// Free official ENC (S-57) charts from the OpenCPN chart catalogues — the
// DOM-free half of `EncCharts.tsx`: wire types, filtering, the selection's
// size and limits, and the Updates line. Backend: `/api/ocharts/enc/*`
// (`mivnav.features.ocharts.enc`, `.enc_install`).

import type { BBox } from "./regions";

export interface EncProvider {
  id: string;
  name: string;
  /** "" when the catalogue does not say; the publisher's terms apply. */
  licence: string;
  terms_url: string;
}

export interface EncCatalog {
  id: string;
  label: string;
  /** OpenCPN's tree, e.g. "USA - NOAA & Inland charts / ENC / by States". */
  section: string;
  url: string;
  group: string;
  provider: EncProvider;
  /** Epoch seconds of the copy on the boat; null if never fetched. */
  fetched_at?: number | null;
}

export interface EncInstalledSet {
  group: string;
  set_id: string;
  provider: Partial<EncProvider>;
  charts: number;
  size: number;
  installed_at: string;
}

export interface EncLimits {
  max_charts: number;
  max_bytes: number;
}

export interface EncCatalogList {
  catalogs: EncCatalog[];
  sources: { fetched_at: number | null; bundled: boolean };
  installed: EncInstalledSet[];
  limits: EncLimits;
}

export interface EncChart {
  id: string;
  title: string;
  url: string;
  version: string;
  edition: string;
  update: string;
  date: string;
  scale: number | null;
  status: string;
  size: number | null;
  bbox: [number, number, number, number] | null;
  withdrawn: boolean;
  installed: { version: string; date: string } | null;
  update_available: boolean;
}

export interface EncCatalogContents {
  catalog: EncCatalog;
  title: string;
  created: string;
  fetched_at: number | null;
  /** Why the copy shown is not a fresh one; "" if it is. */
  error: string;
  charts: EncChart[];
  installed_elsewhere: string[];
}

/** The ENC usage bands, from the third character of an IHO cell name
 * (`US5WA17M` → 5, Harbour). Charts named otherwise have no band. */
export const BANDS: Record<string, string> = {
  "1": "Overview",
  "2": "General",
  "3": "Coastal",
  "4": "Approach",
  "5": "Harbour",
  "6": "Berthing",
};

export function bandOf(chart: Pick<EncChart, "id">): string | null {
  const m = /^[A-Z0-9]{2}([1-6])[A-Z0-9]{5}$/.exec(chart.id);
  return m ? m[1] : null;
}

/** Catalogue sections in the order OpenCPN lists them, each with its catalogues. */
export function groupBySection(catalogs: readonly EncCatalog[]): [string, EncCatalog[]][] {
  const out = new Map<string, EncCatalog[]>();
  for (const c of catalogs) {
    const list = out.get(c.section) ?? [];
    list.push(c);
    out.set(c.section, list);
  }
  return [...out.entries()];
}

function intersects(b: readonly number[], box: BBox): boolean {
  return b[0] <= box.max_lon && b[2] >= box.min_lon && b[1] <= box.max_lat && b[3] >= box.min_lat;
}

export interface EncFilter {
  query: string;
  /** Boxes of the chosen region; null = anywhere. */
  boxes: readonly BBox[] | null;
  /** Usage band ("1".."6"), "" = every band. */
  band: string;
  /** "installed" = only what is on the boat; "updates" = only those with a newer version. */
  show: "all" | "installed" | "updates";
}

/** The catalogue rows the filter lets through. A chart without a bbox is
 * kept by a region filter only if it is installed: the chartcatalogs files
 * have no coverage at all, so "in this region" cannot be said of them. */
export function filterCharts(charts: readonly EncChart[], f: EncFilter): EncChart[] {
  const q = f.query.trim().toLowerCase();
  return charts.filter((c) => {
    if (f.show === "installed" && !c.installed) return false;
    if (f.show === "updates" && !c.update_available) return false;
    if (f.band && bandOf(c) !== f.band) return false;
    if (q && !c.id.toLowerCase().includes(q) && !c.title.toLowerCase().includes(q)) return false;
    if (f.boxes) {
      if (!c.bbox) return false;
      if (!f.boxes.some((box) => intersects(c.bbox!, box))) return false;
    }
    return true;
  });
}

export interface SelectionSummary {
  /** Charts that would be downloaded (new, or a newer version). */
  download: number;
  bytes: number;
  /** Of those, how many the catalogue gives no size for. */
  unknown: number;
  /** Selected and installed: what "Remove" would remove. */
  removable: number;
  tooMany: boolean;
  tooBig: boolean;
  /** One line for under the list. */
  label: string;
}

export function selectionSummary(
  charts: readonly EncChart[],
  selected: ReadonlySet<string>,
  limits: EncLimits,
): SelectionSummary {
  let download = 0;
  let bytes = 0;
  let unknown = 0;
  let removable = 0;
  for (const c of charts) {
    if (!selected.has(c.id)) continue;
    if (c.installed) removable += 1;
    if (c.withdrawn) continue;
    if (c.installed && !c.update_available) continue;
    download += 1;
    if (c.size == null) unknown += 1;
    else bytes += c.size;
  }
  const tooMany = download > limits.max_charts;
  const tooBig = bytes > limits.max_bytes;
  let label = "";
  if (download > 0) {
    const size = encSize(bytes);
    label = `${download} chart${download === 1 ? "" : "s"} to download`;
    if (size) label += `, ${size}`;
    if (unknown > 0) label += unknown === download ? " (size not stated)" : ` + ${unknown} of unknown size`;
  } else if (selected.size > 0) {
    label = "Nothing to download — selected charts are up to date.";
  }
  if (tooMany) label += ` — at most ${limits.max_charts} per install, pick a smaller area.`;
  else if (tooBig) label += ` — at most ${encSize(limits.max_bytes)} per install, pick a smaller area.`;
  return { download, bytes, unknown, removable, tooMany, tooBig, label };
}

/** "Select all shown" may never exceed one install: on NOAA's whole-US
 * catalogue the unfiltered list is 7,000 charts. */
export function canSelectAll(shown: readonly EncChart[], limits: EncLimits): boolean {
  const selectable = shown.filter((c) => !c.withdrawn);
  return selectable.length > 0 && selectable.length <= limits.max_charts;
}

export function encSize(bytes: number): string {
  if (!bytes) return "";
  if (bytes < 1e6) return `${Math.max(1, Math.round(bytes / 1e3))} kB`;
  const mb = bytes / 1e6;
  return mb >= 1000 ? `${(mb / 1000).toFixed(1)} GB` : `${Math.round(mb)} MB`;
}

/** The `enc` part of `GET /ocharts/updates` (absent from an older server). */
export interface EncUpdatesStatus {
  checked_at: number | null;
  error: string;
  available: string[];
  withdrawn: string[];
}

/** The ENC catalogues' own line under Updates; "" when none are installed
 * (the server asks nothing then, so there is nothing to say). */
export function encUpdatesSummary(u: EncUpdatesStatus | null | undefined, when: string): string {
  if (!u || u.checked_at == null) return "";
  if (u.error) return `ENC charts: could not check everything (${when}): ${u.error}`;
  const parts: string[] = [];
  if (u.available.length > 0) parts.push(`new versions of ${u.available.join(", ")} available`);
  if (u.withdrawn.length > 0)
    parts.push(`${u.withdrawn.length} withdrawn by the publisher (${u.withdrawn.slice(0, 5).join(", ")})`);
  return parts.length > 0 ? `ENC charts: ${parts.join("; ")} — ${when}.` : `ENC charts ${when}.`;
}

/** The status word for one row. */
export function chartBadge(c: EncChart): { text: string; tone: "ok" | "notice" | "alarm" | "" } {
  if (c.withdrawn) return { text: c.installed ? "Withdrawn — installed" : "Withdrawn", tone: "alarm" };
  if (c.update_available) return { text: "Update", tone: "notice" };
  if (c.installed) return { text: "Installed", tone: "ok" };
  return { text: "", tone: "" };
}
