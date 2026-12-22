// The route editor's command contribution — its launcher, "New route", and GO
// while editing. GO is available only while route-edit is active and carries
// no keybinding. Undo/Redo are gone with the autorouting-only redesign:
// corrections are list actions (delete/reorder/Flip). The follow commands
// (Follow route…, Next/Previous waypoint, Stop) are the host route feature's.

import { defineCommand, type Command } from "../../../frontend/src/core/chrome/command";
import type { CommandDeps } from "../../../frontend/src/core/chrome/commands";
import { ROUTE_EDIT_MODE_ID, type RouteEditorModel } from "./editor";

/** Is the route editor the active mode? Gates the in-editor commands (and their
 * keybindings) so they neither clutter the palette nor fire outside the editor. */
const editing = (deps: CommandDeps): boolean => deps.activeMode() === ROUTE_EDIT_MODE_ID;

/** The route-editor launcher, "New route", and — while editing — GO. */
export function editorCommands(deps: CommandDeps, model: RouteEditorModel): Command[] {
  return [
    defineCommand({
      id: "mode-route",
      label: editing(deps) ? "Close route editor" : "Edit route",
      group: "Chart modes",
      hint: "Plan a route by tapping waypoints",
      keywords: ["waypoint", "navigate", "plan", "leg"],
      run: (ctx) => {
        deps.toggleMode(ROUTE_EDIT_MODE_ID);
        ctx.close();
      },
    }),
    // Seeds a BLANK draft regardless of any route being followed (the
    // followed one keeps tracking) — same `newRoute` the route list's button calls.
    defineCommand({
      id: "route-new",
      label: "New route",
      group: "Chart modes",
      hint: "Start a fresh blank route in the editor",
      keywords: ["route", "new", "blank", "plan", "create", "waypoint"],
      run: (ctx) => {
        model.newRoute();
        ctx.close();
      },
    }),
    // Flushes the pending auto-save and names the nearest waypoint the active
    // leg (invariant #8) — same `saveAndFollow` the sheet's GO button drives.
    defineCommand({
      id: "route-go",
      label: "Follow this route (GO)",
      group: "Chart modes",
      hint: "Start following the route being edited",
      keywords: ["go", "follow", "activate", "start", "route"],
      enabled: () => editing(deps) && !model.planning(),
      run: (ctx) => {
        void model.saveAndFollow();
        ctx.close();
      },
    }),
  ];
}
