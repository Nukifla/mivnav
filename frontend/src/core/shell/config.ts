// The shell's own slice of a device's chrome config: which values sit on the
// shelf, which on the PC strip, and how big each dashboard card is. Pages ARE
// `dashboard.tabs`, so the old dashboard and the shell share one layout.
// Pure: every writer returns a new config and no-ops on ids that are not there.

import {
  addWidgetToTab,
  moveWidgetToTab,
  removeWidgetFromTab,
  type ChromeConfig,
} from "../chrome/config";
import type { Registry } from "../chrome/registry";

export type Size = "S" | "M" | "L";

/** The shelf shows however many are chosen, up to this (the user's pick). */
export const SHELF_MAX = 7;
export const STRIP_MAX = 14;

export interface ShellConfig {
  /** The new dashboard is in use on this device. */
  on: boolean;
  /** Instrument ids on the shelf, in the user's order. */
  shelf: string[];
  /** Instrument ids on the PC strip, in the user's order. */
  strip: string[];
  /** Card sizes by tab, then instrument. Sparse: absent means "S". */
  sizes: Record<string, Record<string, Size>>;
}

const isSize = (v: unknown): v is Size => v === "S" || v === "M" || v === "L";

const ids = (v: unknown, max: number): string[] =>
  Array.isArray(v) ? [...new Set(v.filter((x): x is string => typeof x === "string"))].slice(0, max) : [];

/** Repair whatever storage or a saved layout holds. Undefined stays undefined:
 * that is what tells `adoptShell` to seed it. */
export function normalizeShell(raw: unknown): ShellConfig | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Partial<Record<keyof ShellConfig, unknown>>;
  const sizes: ShellConfig["sizes"] = {};
  if (r.sizes && typeof r.sizes === "object")
    for (const [tab, m] of Object.entries(r.sizes as Record<string, unknown>)) {
      if (!m || typeof m !== "object") continue;
      const kept = Object.entries(m as Record<string, unknown>).filter(
        (e): e is [string, Size] => isSize(e[1]) && e[1] !== "S",
      );
      if (kept.length) sizes[tab] = Object.fromEntries(kept);
    }
  return { on: r.on !== false, shelf: ids(r.shelf, SHELF_MAX), strip: ids(r.strip, STRIP_MAX), sizes };
}

/** What a page starts with: the values worth a drawing get room for one. */
const START: Readonly<Record<string, Size>> = {
  "nav.sog": "M",
  "nav.pos": "M",
  "env.depth": "M",
  "wind.app": "L",
  "wind.true": "M",
  "route.wpt": "M",
  "route.xte": "M",
  "ap.control": "L",
  "ap.rudder": "M",
};

/** Those sizes, for every page that holds one of them. */
function startSizes(cfg: ChromeConfig): ShellConfig["sizes"] {
  const sizes: ShellConfig["sizes"] = {};
  for (const t of cfg.dashboard.tabs)
    for (const id of t.order) if (START[id]) (sizes[t.id] ??= {})[id] = START[id];
  return sizes;
}

/**
 * Seed the shell from the rail the device already has: its first seven shown
 * tiles become the shelf. A tile past those that is on no page would vanish,
 * so it goes onto the first page. A tile hidden on the rail stays hidden.
 */
export function adoptShell(cfg: ChromeConfig, reg: Registry): ChromeConfig {
  if (cfg.shell) return cfg;
  const shown = cfg.bands.rail.order.filter((id) => {
    const inst = reg.byId(id);
    // A minted widget is not in the bare registry; the config itself knows it.
    if (cfg.enabled[id] === false) return false;
    if (!inst) return id in cfg.dashboard.widgets;
    // What comes and goes (a route, an alarm) has the bar and the alarm card now.
    return inst.needsRoom !== "board" && !/^(route|anchor|link|gnss|mob)\./.test(id) && !(inst.desktopOnly && cfg.pointerCoarse);
  });
  let next = cfg;
  const first = cfg.dashboard.tabs[0];
  if (first)
    for (const id of shown.slice(SHELF_MAX))
      if (!cfg.dashboard.tabs.some((t) => t.order.includes(id))) next = addWidgetToTab(next, first.id, id);
  return {
    ...next,
    shell: { on: true, shelf: shown.slice(0, SHELF_MAX), strip: shown.slice(0, STRIP_MAX), sizes: startSizes(next) },
  };
}

const patch = (cfg: ChromeConfig, p: Partial<ShellConfig>): ChromeConfig =>
  cfg.shell ? { ...cfg, shell: { ...cfg.shell, ...p } } : cfg;

/** A deleted value leaves the rows and its sizes too: ids are used again. */
export const forgetValue = (s: ShellConfig, id: string): ShellConfig => ({
  ...s,
  shelf: s.shelf.filter((x) => x !== id),
  strip: s.strip.filter((x) => x !== id),
  sizes: Object.fromEntries(
    Object.entries(s.sizes).flatMap(([tab, m]) => {
      const kept = Object.entries(m).filter(([x]) => x !== id);
      return kept.length ? [[tab, Object.fromEntries(kept)]] : [];
    }),
  ),
});

export const setShellOn = (cfg: ChromeConfig, on: boolean): ChromeConfig => patch(cfg, { on });

export const sizeOf = (cfg: ChromeConfig, tab: string, id: string): Size =>
  cfg.shell?.sizes[tab]?.[id] ?? "S";

export function setSize(cfg: ChromeConfig, tab: string, id: string, size: Size): ChromeConfig {
  if (!cfg.shell || sizeOf(cfg, tab, id) === size) return cfg;
  const m = { ...cfg.shell.sizes[tab] };
  if (size === "S") delete m[id];
  else m[id] = size;
  const sizes = { ...cfg.shell.sizes, [tab]: m };
  if (!Object.keys(m).length) delete sizes[tab];
  return patch(cfg, { sizes });
}

type RowKey = "shelf" | "strip";
const MAX: Record<RowKey, number> = { shelf: SHELF_MAX, strip: STRIP_MAX };

const enable = (cfg: ChromeConfig, id: string): ChromeConfig => {
  if (cfg.enabled[id] !== false) return cfg;
  const enabled = { ...cfg.enabled };
  delete enabled[id];
  return { ...cfg, enabled };
};

export const rowFull = (cfg: ChromeConfig, row: RowKey): boolean =>
  (cfg.shell?.[row].length ?? 0) >= MAX[row];

/** Put a value on the shelf or strip at `at` (default last). No-op when full. */
export function addToRow(cfg: ChromeConfig, row: RowKey, id: string, at?: number): ChromeConfig {
  const cur = cfg.shell?.[row];
  if (!cur || cur.includes(id) || cur.length >= MAX[row]) return cfg;
  const next = [...cur];
  next.splice(at ?? next.length, 0, id);
  return patch(enable(cfg, id), { [row]: next });
}

/** Drop what the shelf holds beyond what this screen shows, before a change to
 * it: or taking one value off would let a hidden one slide in. */
export function trimShelf(cfg: ChromeConfig, hidden: readonly string[]): ChromeConfig {
  const cur = cfg.shell?.shelf;
  return cur?.some((id) => hidden.includes(id)) ? patch(cfg, { shelf: cur.filter((id) => !hidden.includes(id)) }) : cfg;
}

export function removeFromRow(cfg: ChromeConfig, row: RowKey, id: string): ChromeConfig {
  const cur = cfg.shell?.[row];
  return cur?.includes(id) ? patch(cfg, { [row]: cur.filter((x) => x !== id) }) : cfg;
}

const moved = (list: readonly string[], id: string, before: string | null): string[] => {
  const rest = list.filter((x) => x !== id);
  const i = before === null ? -1 : rest.indexOf(before);
  rest.splice(i < 0 ? rest.length : i, 0, id);
  return rest;
};

/** Move by the id it lands in front of (null = last), not by index: the stored
 * order can hold ids this device does not show. */
export function moveInRow(cfg: ChromeConfig, row: RowKey, id: string, before: string | null): ChromeConfig {
  const cur = cfg.shell?.[row];
  return cur?.includes(id) && id !== before ? patch(cfg, { [row]: moved(cur, id, before) }) : cfg;
}

export function moveCard(cfg: ChromeConfig, tab: string, id: string, before: string | null): ChromeConfig {
  const t = cfg.dashboard.tabs.find((x) => x.id === tab);
  if (!t?.order.includes(id) || id === before) return cfg;
  const tabs = cfg.dashboard.tabs.map((x) => (x === t ? { ...x, order: moved(x.order, id, before) } : x));
  return { ...cfg, dashboard: { ...cfg.dashboard, tabs } };
}

export function addCard(cfg: ChromeConfig, tab: string, id: string, size: Size = "S"): ChromeConfig {
  return setSize(addWidgetToTab(cfg, tab, id), tab, id, size);
}

export function removeCard(cfg: ChromeConfig, tab: string, id: string): ChromeConfig {
  return removeWidgetFromTab(setSize(cfg, tab, id, "S"), tab, id);
}

/** Move a card to another page, keeping its size. */
export function moveCardToTab(cfg: ChromeConfig, id: string, from: string, to: string): ChromeConfig {
  if (from === to || !cfg.dashboard.tabs.some((t) => t.id === to)) return cfg;
  const size = sizeOf(cfg, from, id);
  // Only `from` lets go of it: a value may honestly sit on two pages.
  const kept = cfg.dashboard.tabs.filter((t) => t.id !== from && t.id !== to && t.order.includes(id));
  const out = moveWidgetToTab(setSize(cfg, from, id, "S"), id, to);
  const back = kept.reduce((c, t) => {
    const tabs = c.dashboard.tabs.map((x) => (x.id === t.id ? { ...x, order: [...t.order] } : x));
    return { ...c, dashboard: { ...c.dashboard, tabs } };
  }, out);
  return setSize(back, to, id, size);
}
