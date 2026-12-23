// The shortcuts, read from the app's own command list so this cannot go stale.

import { For, type JSX } from "solid-js";
import X from "lucide-solid/icons/x";
import { commandAvailable, commandKeybindings, type Command } from "../../chrome/command";
import { keyText } from "../../chrome/shortcuts";
import { isPageCommand } from "./state";

export function shortcutRows(commands: readonly Command[]): [string, string][] {
  const rows: [string, string][] = [];
  const pages = commands.filter((c) => isPageCommand(c.id) && commandAvailable(c)).length;
  for (const c of commands) {
    const kb = commandKeybindings(c)[0];
    if (!kb || isPageCommand(c.id) || c.id === "exit-mode" || !commandAvailable(c)) continue;
    rows.push([c.label, keyText(kb)]);
  }
  if (pages) rows.push(["Dashboard pages", pages > 1 ? `1 to ${pages}` : "1"]);
  rows.push(["Close what is on top", "Esc"]);
  return rows;
}

const EDITING: [string, string][] = [
  ["Move the selected card", "Arrows"],
  ["Bigger, smaller", "+ and −"],
  ["Remove it", "Delete"],
];

export function Help(p: { commands: readonly Command[]; close: () => void }): JSX.Element {
  const row = ([what, key]: [string, string]): JSX.Element => (
    <div>
      <span>{what}</span>
      <kbd>{key}</kbd>
    </div>
  );
  return (
    <div class="pc-help">
      <button type="button" class="pc-i" title="Close (Esc)" aria-label="Close" onClick={() => p.close()}>
        <X size={16} aria-hidden="true" />
      </button>
      <h4>Shortcuts</h4>
      <For each={shortcutRows(p.commands)}>{row}</For>
      <h5>While editing the dashboard</h5>
      <For each={EDITING}>{row}</For>
      <p class="pc-note">Add or change them in Settings, under Shortcuts.</p>
    </div>
  );
}
