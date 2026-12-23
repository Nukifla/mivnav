import Keyboard from "lucide-solid/icons/keyboard";
import X from "lucide-solid/icons/x";
import { createEffect, createMemo, createSignal, For, onCleanup, Show, type Accessor, type Component } from "solid-js";
import { commandKeybindings, filterCommands, groupCommands, type Command } from "../chrome/command";
import {
  addShortcut,
  keptByApp,
  keyFromEvent,
  keyText,
  removeShortcut,
  resetShortcut,
  sameKey,
  type Shortcuts,
} from "../chrome/shortcuts";
import { AccordionSection } from "../ui/Accordion";
import { Button } from "../ui/Button";
import { defineSettingsCategory, defineSettingsSection, type SettingsCategory, type SettingsSection } from "./registry";
import type { SettingsCtx } from "./ctx";

export interface ShortcutsDeps {
  /** The app's commands, the user's keys already on them. */
  commands: Accessor<readonly Command[]>;
  custom: Accessor<Shortcuts>;
  setCustom: (next: Shortcuts) => void;
}

const sameList = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

const ShortcutsSection: Component<ShortcutsDeps> = (props) => {
  const [query, setQuery] = createSignal("");
  const [recording, setRecording] = createSignal<string | null>(null);
  const [note, setNote] = createSignal<{ id: string; text: string } | null>(null);

  // Escape always closes; it is not up for change.
  const all = createMemo(() => props.commands().filter((c) => c.id !== "exit-mode"));
  const byId = createMemo(() => new Map(all().map((c) => [c.id, c] as const)));
  const groups = createMemo(() => groupCommands(filterCommands(all(), query())));
  // Rows are keyed by id: the commands are rebuilt whenever live data ticks.
  const groupNames = createMemo(() => groups().map((g) => g.group), [], { equals: sameList });

  const start = (id: string): void => {
    setNote(null);
    setRecording((now) => (now === id ? null : id));
  };

  createEffect(() => {
    const id = recording();
    if (!id) return;
    // Ahead of everything else that listens, so the press only names a key.
    const onKey = (e: KeyboardEvent): void => {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (e.repeat) return;
      if (e.key === "Escape") return void setRecording(null);
      const key = keyFromEvent(e);
      if (!key) return;
      if (keptByApp(key)) return void setNote({ id, text: `${keyText(key)} is used by the app itself. Press another key.` });
      const from = all().find((c) => c.id !== id && commandKeybindings(c).some((k) => sameKey(k, key)));
      const cmd = byId().get(id);
      if (cmd) props.setCustom(addShortcut(props.custom(), id, commandKeybindings(cmd), key));
      setNote(from ? { id, text: `${keyText(key)} was “${from.label}” before.` } : null);
      setRecording(null);
    };
    window.addEventListener("keydown", onKey, true);
    onCleanup(() => window.removeEventListener("keydown", onKey, true));
  });

  const Row: Component<{ id: string }> = (row) => {
    const cmd = () => byId().get(row.id);
    const keys = () => {
      const c = cmd();
      return c ? commandKeybindings(c) : [];
    };
    return (
      <li class="py-1.5">
        <div class="flex flex-wrap items-center gap-2">
          <span class="min-w-0 flex-1 text-sm">{cmd()?.label}</span>
          <For each={keys()}>
            {(key) => (
              <span class="flex items-center rounded border border-line bg-chrome-2 pl-2 font-mono text-xs">
                {keyText(key)}
                <button
                  type="button"
                  class="focus-ring rounded p-1 text-fg-3 hover:text-fg pointer-coarse:p-2.5"
                  aria-label={`Remove ${keyText(key)} from ${cmd()?.label}`}
                  onClick={() => {
                    setNote(null);
                    props.setCustom(removeShortcut(props.custom(), row.id, keys(), key));
                  }}
                >
                  <X size={12} aria-hidden="true" />
                </button>
              </span>
            )}
          </For>
          <Show when={Object.hasOwn(props.custom(), row.id)}>
            <Button
              aria-label={`Reset ${cmd()?.label}`}
              onClick={() => {
                setNote(null);
                props.setCustom(resetShortcut(props.custom(), row.id));
              }}
            >
              Reset
            </Button>
          </Show>
          <Button
            variant={recording() === row.id ? "primary" : "secondary"}
            aria-label={recording() === row.id ? "Press the keys, or Escape to cancel" : `Add a shortcut to ${cmd()?.label}`}
            onClick={() => start(row.id)}
          >
            {recording() === row.id ? "Press keys…" : "Add"}
          </Button>
        </div>
        <Show when={note()?.id === row.id}>
          <p class="text-xs text-notice" role="status">
            {note()?.text}
          </p>
        </Show>
      </li>
    );
  };

  return (
    <AccordionSection value="shortcuts" title="Shortcuts" icon={Keyboard}>
      <div class="flex items-center gap-2">
        <input
          type="search"
          class="focus-ring min-w-0 flex-1 rounded border border-line bg-chrome px-2 py-1 text-sm pointer-coarse:py-2"
          placeholder="Find an action"
          aria-label="Find an action"
          value={query()}
          onInput={(e) => setQuery(e.currentTarget.value)}
        />
        <Show when={Object.keys(props.custom()).length > 0}>
          <Button
            onClick={() => {
              setNote(null);
              props.setCustom({});
            }}
          >
            Reset all
          </Button>
        </Show>
      </div>
      <For each={groupNames()} fallback={<p class="text-xs text-fg-3">No action by that name.</p>}>
        {(name) => {
          const ids = createMemo(() => groups().find((g) => g.group === name)?.commands.map((c) => c.id) ?? [], [], { equals: sameList });
          return (
            <div>
              <h4 class="text-xs font-medium text-fg-3">{name}</h4>
              <ul class="divide-y divide-line-2">
                <For each={ids()}>{(id) => <Row id={id} />}</For>
              </ul>
            </div>
          );
        }}
      </For>
      <p class="text-xs text-fg-3">The browser keeps some keys for itself, such as Ctrl T and Ctrl W.</p>
    </AccordionSection>
  );
};

/** The pane, for App to put beside the other settings: it needs the commands,
 * which only App has. */
export function shortcutsSettings(deps: ShortcutsDeps): { category: SettingsCategory; section: SettingsSection<SettingsCtx> } {
  return {
    category: defineSettingsCategory({
      id: "shortcuts",
      title: "Shortcuts",
      icon: Keyboard,
      group: "device",
      order: 40,
      blurb: "Keyboard keys for anything the app can do, on this screen.",
    }),
    section: defineSettingsSection<SettingsCtx>({
      id: "shortcuts",
      title: "Shortcuts",
      icon: Keyboard,
      group: "device",
      category: "shortcuts",
      order: 85,
      render: () => <ShortcutsSection {...deps} />,
    }),
  };
}
