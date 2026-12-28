// Right click inside the planner: what can be done with the stop, the leg or
// the water under the mouse. The chart says where (`ui.menu`).

import { createMemo, Show, type JSX } from "solid-js";
import ArrowUpDown from "lucide-solid/icons/arrow-up-down";
import ChevronRight from "lucide-solid/icons/chevron-right";
import MapPin from "lucide-solid/icons/map-pin";
import Navigation from "lucide-solid/icons/navigation";
import Plus from "lucide-solid/icons/plus";
import Route from "lucide-solid/icons/route";
import Sailboat from "lucide-solid/icons/sailboat";
import Search from "lucide-solid/icons/search";
import Slash from "lucide-solid/icons/slash";
import Trash from "lucide-solid/icons/trash-2";
import { formatCoordinate } from "../../../../core/coordinate";
import { Menu, Popup, type MenuEntry } from "../../../../core/shell/pc/Popup";
import "../../../../core/shell/pc/pc.css";
import type { PlannerCtx } from "../ctx";
import type { ChartMenu } from "../ui";
import type { PlanWay } from "../types";
import { gainsText } from "./format";
import { openSearch, takePoint } from "./pick";

const otherWay = (way: PlanWay): string => ["Other way", gainsText(way)].filter(Boolean).join(": ");
import "./parts.css";

export interface MenuContent {
  readonly title: string;
  readonly entries: readonly MenuEntry[];
}

const icon = (I: typeof Plus) => () => <I size={17} />;

export function menuContent(ctx: PlannerCtx, m: ChartMenu): MenuContent {
  const { planner } = ctx;
  const stops = planner.stops();
  const hit = m.hit;
  if (hit && "stop" in hit) {
    const i = stops.findIndex((s) => s.id === hit.stop);
    const s = stops[i];
    if (!s) return { title: "", entries: [] };
    const first = i === 0;
    return {
      title: s.name || formatCoordinate(s.lat, s.lng),
      entries: [
        first
          ? planner.session().kind === "plan" && { label: "Start elsewhere", icon: icon(Search), run: () => openSearch(ctx, { kind: "from" }) }
          : { label: "Change", icon: icon(Search), run: () => openSearch(ctx, { kind: "change", id: s.id }) },
        !first && stops.length > 2 && { label: "Remove", icon: icon(Trash), hint: "Del", run: () => planner.removeStop(s.id) },
      ],
    };
  }
  if (hit) {
    const leg = planner.legs()[hit.leg];
    const end = stops[hit.leg + 1];
    if (!leg || !end) return { title: "", entries: [] };
    const straight = leg.mode === "straight";
    return {
      title: end.name ? `Leg to ${end.name}` : "This leg",
      entries: [
        straight
          ? { label: "Make it automatic", icon: icon(Route), run: () => planner.setMode(hit.leg, "auto") }
          : { label: "Make it straight", icon: icon(Slash), run: () => planner.setMode(hit.leg, "straight") },
        leg.ways.length > 1 && { label: otherWay(leg.ways[1 - leg.chosen]!), icon: icon(ArrowUpDown), run: () => planner.chooseWay(hit.leg, 1 - leg.chosen) },
        { label: "Add stop here", icon: icon(Plus), run: () => void planner.addStop({ ...hit.at, name: "" }, hit.leg + 1) },
      ],
    };
  }
  const take = (how: "by" | "on" | "from" | "to") => () => takePoint(ctx, how, m.at);
  return {
    title: m.at.name || formatCoordinate(m.at.lat, m.at.lng),
    entries: [
      { label: "Stop here", icon: icon(MapPin), run: take("by") },
      { label: "Go on to here", icon: icon(ChevronRight), run: take("on") },
      { label: "Go here instead", icon: icon(Navigation), run: take("to") },
      planner.session().kind === "plan" && { label: "Start here", icon: icon(Sailboat), run: take("from") },
    ],
  };
}

export function PlannerMenu(p: { ctx: PlannerCtx }): JSX.Element {
  const { ui, planner } = p.ctx;
  let root!: HTMLDivElement;
  const close = (): void => ui.setMenu(null);
  /** A name that arrives later changes the title, not the place of the menu. */
  const shown = createMemo(() => (planner.open() ? ui.menu() : null), null, {
    equals: (a, b) => a === b || (!!a && !!b && a.x === b.x && a.y === b.y),
  });
  return (
    <div ref={root} class="pc-shell rp-menu">
      <Show when={shown()} keyed>
        {(m) => {
          const now = (): ChartMenu => ui.menu() ?? m;
          const at = root.getBoundingClientRect();
          const content = createMemo(() => menuContent(p.ctx, now()));
          return (
            <Show when={content().entries.some(Boolean)}>
              <Popup
                root={root}
                chartW={() => at.width}
                onClose={close}
                onOpenerPress={() => {}}
                spec={{
                  at: { x: at.left + m.x, y: at.top + m.y },
                  label: "On the chart",
                  role: "menu",
                  body: () => (
                    <>
                      <p class="rp-mt">{content().title}</p>
                      <Menu entries={content().entries} close={close} />
                    </>
                  ),
                }}
              />
            </Show>
          );
        }}
      </Show>
    </div>
  );
}
