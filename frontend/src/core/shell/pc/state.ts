// What the PC dashboard remembers, and the commands that work on it. The
// commands go into the app's one command list; nothing here listens for keys.

import { createSignal, type Accessor } from "solid-js";
import { defineCommand, type Command } from "../../chrome/command";
import { storedJson } from "../../persist";
import type { ShellCtx } from "../ctx";
import { WIDTH_DEFAULT } from "./layout";

const WIDTH_KEY = "pcPanelWidth";

const [width, setWidth] = createSignal(
  ((v) => (typeof v === "number" && Number.isFinite(v) ? v : WIDTH_DEFAULT))(storedJson(WIDTH_KEY)),
);
/** The panel width the user chose, on this device. Changes when a drag of its
 * edge ends, never during one. Fit it to the window with `pcLayout`. */
export const pcPanelWidth: Accessor<number> = width;
export function setPcPanelWidth(w: number): void {
  setWidth(Math.round(w));
  try {
    localStorage.setItem(`mivnav.${WIDTH_KEY}`, String(width()));
  } catch {
    // Storage full or off: it still holds until the page closes.
  }
}

export interface PcState {
  editing: Accessor<boolean>;
  /** Editing opens the dashboard; closing it ends the editing. */
  setEditing: (on: boolean) => void;
  /** The page being shown; always one that exists. */
  page: Accessor<string | undefined>;
  setPage: (id: string) => void;
  help: Accessor<boolean>;
  setHelp: (on: boolean) => void;
  /** Asked for by a command: open the add menu over the row. */
  adding: Accessor<number>;
  askAdd: () => void;
}

const states = new WeakMap<ShellCtx, PcState>();

export function pcState(ctx: ShellCtx): PcState {
  const known = states.get(ctx);
  if (known) return known;
  const [editing, setEditingNow] = createSignal(false);
  const [wanted, setWanted] = createSignal<string>();
  const [help, setHelp] = createSignal(false);
  const [adding, setAdding] = createSignal(0);
  const s: PcState = {
    editing: () => editing() && ctx.isOpen(),
    setEditing(on) {
      setEditingNow(on);
      if (on && !ctx.isOpen()) ctx.setOpen(true);
    },
    page() {
      const tabs = ctx.chrome().dashboard.tabs;
      return (tabs.find((t) => t.id === wanted()) ?? tabs[0])?.id;
    },
    setPage: setWanted,
    help,
    setHelp,
    adding,
    askAdd: () => void setAdding((n) => n + 1),
  };
  states.set(ctx, s);
  return s;
}

const PAGE_KEYS = 9;
export const isPageCommand = (id: string): boolean => id.startsWith("pc-page-");

/** For the app's command registry. `when`: the PC dashboard is in use. */
export function pcCommands(ctx: ShellCtx, when: () => boolean): Command[] {
  const s = pcState(ctx);
  const group = "Dashboard";
  const tabs = ctx.chrome().dashboard.tabs;
  return [
    defineCommand({
      id: "pc-dashboard",
      label: ctx.isOpen() ? "Close the dashboard" : "Open the dashboard",
      group,
      keywords: ["instruments", "board", "panel"],
      keybinding: { key: "d" },
      enabled: when,
      run: (c) => {
        c.close();
        ctx.setOpen(!ctx.isOpen());
      },
    }),
    defineCommand({
      id: "pc-edit",
      label: s.editing() ? "Stop editing the dashboard" : "Edit the dashboard",
      group,
      keywords: ["resize", "move", "layout"],
      keybinding: { key: "e" },
      enabled: when,
      run: (c) => {
        c.close();
        s.setEditing(!s.editing());
      },
    }),
    defineCommand({
      id: "pc-add",
      label: "Add a value to the row",
      group,
      keywords: ["instrument", "strip", "signalk"],
      enabled: when,
      run: (c) => {
        c.close();
        s.askAdd();
      },
    }),
    defineCommand({
      id: "pc-help",
      label: "Keyboard shortcuts",
      group,
      keywords: ["keys", "help"],
      keybinding: { key: "?" },
      enabled: when,
      run: (c) => {
        c.close();
        s.setHelp(!s.help());
      },
    }),
    ...tabs.slice(0, PAGE_KEYS).map((t, i) =>
      defineCommand({
        id: `pc-page-${i + 1}`,
        label: `Dashboard page: ${t.label || i + 1}`,
        group,
        keybinding: { key: String(i + 1) },
        enabled: when,
        run: (c) => {
          c.close();
          s.setPage(t.id);
          if (!ctx.isOpen()) ctx.setOpen(true);
        },
      }),
    ),
  ];
}
