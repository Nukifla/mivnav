// The planner's commands for the app's registry: open and close it, a new
// route, and Go while it is open. Its own keys are planner/parts/keys.ts.

import { defineCommand, type Command } from "../../../frontend/src/core/chrome/command";
import type { CommandDeps } from "../../../frontend/src/core/chrome/commands";
import { ROUTE_EDIT_MODE_ID, type PlannerSession } from "./planner/engine";
import { ROUTE_KEY } from "./planner/parts/keys";
import type { Planner } from "./planner/types";

export function plannerCommands(deps: CommandDeps, planner: Planner, session: PlannerSession): Command[] {
  const isOpen = (): boolean => deps.activeMode() === ROUTE_EDIT_MODE_ID;
  return [
    defineCommand({
      id: "mode-route",
      label: isOpen() ? "Close route planner" : "Plan route",
      group: "Chart modes",
      hint: "Where to? Or change the route being followed",
      keywords: ["route", "waypoint", "navigate", "plan", "leg", "edit"],
      keybinding: ROUTE_KEY,
      run: (ctx) => {
        deps.toggleMode(ROUTE_EDIT_MODE_ID);
        ctx.close();
      },
    }),
    defineCommand({
      id: "route-new",
      label: "New route",
      group: "Chart modes",
      hint: "Plan a route from scratch",
      keywords: ["route", "new", "blank", "plan", "create", "waypoint"],
      run: (ctx) => {
        session.openBlank();
        ctx.close();
      },
    }),
    defineCommand({
      id: "route-go",
      label: "Follow this route (GO)",
      group: "Chart modes",
      hint: "Start following the route being planned",
      keywords: ["go", "follow", "activate", "start", "route"],
      enabled: () => isOpen() && planner.stops().length > 1 && !planner.summary()?.problem,
      run: (ctx) => {
        void planner.go();
        ctx.close();
      },
    }),
  ];
}
