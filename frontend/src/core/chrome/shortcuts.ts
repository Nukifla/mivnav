// The user's own keyboard shortcuts, laid over the commands' built-in ones.
// Stored per device as `command id → its full list of keys`; a command with no
// entry keeps its built-in keys, an empty list means none.

import { commandKeybindings, type Command, type Keybinding } from "./command";

export type Shortcuts = Readonly<Record<string, readonly Keybinding[]>>;

const NAMES: Record<string, string> = { Escape: "Esc", " ": "Space", ArrowUp: "↑", ArrowDown: "↓" };
const mac = typeof navigator !== "undefined" && /Mac/.test(navigator.platform);

export function keyText(kb: Keybinding): string {
  const key = NAMES[kb.key] ?? (kb.key.length === 1 ? kb.key.toUpperCase() : kb.key);
  return [kb.mod && (mac ? "⌘" : "Ctrl"), kb.alt && "Alt", kb.shift && "Shift", key].filter(Boolean).join(" ");
}

/** Could one key press mean both? An undefined `shift` matches either way. */
export function sameKey(a: Keybinding, b: Keybinding): boolean {
  return (
    a.key.toLowerCase() === b.key.toLowerCase() &&
    !!a.mod === !!b.mod &&
    !!a.alt === !!b.alt &&
    (a.shift === undefined || b.shift === undefined || a.shift === b.shift)
  );
}

const without = (list: readonly Keybinding[], taken: readonly Keybinding[]): Keybinding[] =>
  list.filter((k) => !taken.some((t) => sameKey(t, k)));

/** The commands with the user's keys on them. A key the user gave to one
 * command is taken off every other, so no key ever means two things. */
export function applyShortcuts(commands: readonly Command[], custom: Shortcuts): readonly Command[] {
  const taken: Keybinding[] = [];
  const own = new Map<string, Keybinding[]>();
  for (const c of commands) {
    if (!Object.hasOwn(custom, c.id)) continue;
    const keys: Keybinding[] = [];
    for (const k of without(custom[c.id]!, taken)) if (!keys.some((o) => sameKey(o, k))) keys.push(k);
    taken.push(...keys);
    own.set(c.id, keys);
  }
  if (own.size === 0) return commands;
  return commands.map((c) => {
    const builtIn = commandKeybindings(c);
    const keys = own.get(c.id) ?? without(builtIn, taken);
    return !own.has(c.id) && keys.length === builtIn.length ? c : { ...c, keybinding: keys };
  });
}

/** `current`: the keys the command has now, built in or not. */
export function addShortcut(custom: Shortcuts, id: string, current: readonly Keybinding[], key: Keybinding): Shortcuts {
  const next: Record<string, readonly Keybinding[]> = {};
  for (const [other, keys] of Object.entries(custom)) next[other] = without(keys, [key]);
  next[id] = [...without(current, [key]), key];
  return next;
}

export function removeShortcut(custom: Shortcuts, id: string, current: readonly Keybinding[], key: Keybinding): Shortcuts {
  return { ...custom, [id]: without(current, [key]) };
}

/** Back to the built-in keys. */
export function resetShortcut(custom: Shortcuts, id: string): Shortcuts {
  const { [id]: _, ...rest } = custom;
  return rest;
}

const MODIFIERS = new Set(["Control", "Shift", "Alt", "Meta", "AltGraph", "CapsLock", "NumLock", "Fn", "Dead", "Process", "Unidentified"]);
/** Keys the app itself needs: closing, confirming, moving the chart. */
const KEPT = new Set(["Escape", "Enter", "Tab", "Delete", "Backspace", " ", "+", "-", "=", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"]);

/** What a key press says as a shortcut; null while only modifiers are down. */
export function keyFromEvent(e: KeyboardEvent): Keybinding | null {
  if (MODIFIERS.has(e.key)) return null;
  const mod = e.ctrlKey || e.metaKey;
  const single = e.key.length === 1;
  return {
    key: single ? e.key.toLowerCase() : e.key,
    ...(mod && { mod: true }),
    ...(e.altKey && { alt: true }),
    // A bare "?" already needs Shift to type; elsewhere Shift tells two apart.
    ...((mod || e.altKey || !single) && { shift: e.shiftKey }),
  };
}

export const keptByApp = (kb: Keybinding): boolean => KEPT.has(kb.key);

/** Stored JSON → shortcuts; anything malformed is dropped. */
export function coerceShortcuts(raw: unknown): Shortcuts {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, Keybinding[]> = {};
  for (const [id, list] of Object.entries(raw)) {
    if (!Array.isArray(list)) continue;
    out[id] = list.flatMap((k: unknown): Keybinding[] => {
      if (k === null || typeof k !== "object") return [];
      const { key, mod, alt, shift } = k as Record<string, unknown>;
      if (typeof key !== "string" || key === "" || KEPT.has(key)) return [];
      return [{ key, ...(mod === true && { mod }), ...(alt === true && { alt }), ...(typeof shift === "boolean" && { shift }) }];
    });
  }
  return out;
}
