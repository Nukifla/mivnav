// What the PC dashboard may do to the config beyond `shell/config.ts`: a value
// of the user's own can sit on a page and in the rows, so making and deleting
// one must know about all of them. Pure.

import { mintWidgetId, removeWidget, type ChromeConfig, type WidgetSpec } from "../../chrome/config";
import { removeCard, removeFromRow } from "../config";

/** `page:<tab id>` or a row. */
export type Place = { row: "strip" } | { tab: string };

/** Store a new value of the user's own; seat it with `addCard` / `addToRow`. */
export function mintValue(
  cfg: ChromeConfig,
  kind: string,
  prefix: string,
  spec: WidgetSpec,
): { cfg: ChromeConfig; id: string } {
  const id = mintWidgetId(cfg, prefix);
  const widgets = { ...cfg.dashboard.widgets, [id]: { kind, spec } };
  return { cfg: { ...cfg, dashboard: { ...cfg.dashboard, widgets } }, id };
}

/** How many places show it, old rail and top band included. */
export function placesOf(cfg: ChromeConfig, id: string): number {
  const lists = [
    ...cfg.dashboard.tabs.map((t) => t.order),
    cfg.bands.rail.order,
    cfg.bands.top.order,
    cfg.shell?.shelf ?? [],
    cfg.shell?.strip ?? [],
  ];
  return lists.filter((l) => l.includes(id)).length;
}

/** Taking a user's own value off its last place would delete it for good. */
export const wouldDelete = (cfg: ChromeConfig, id: string): boolean =>
  id in cfg.dashboard.widgets && placesOf(cfg, id) <= 1;

export function removeFrom(cfg: ChromeConfig, place: Place, id: string): ChromeConfig {
  if (wouldDelete(cfg, id)) return removeWidget(cfg, id);
  return "tab" in place ? removeCard(cfg, place.tab, id) : removeFromRow(cfg, place.row, id);
}
