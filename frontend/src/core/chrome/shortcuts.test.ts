import { expect, test } from "bun:test";
import { commandKeybindings, createCommandRegistry, defineCommand, type Keybinding } from "./command";
import { addShortcut, applyShortcuts, coerceShortcuts, keyFromEvent, keyText, removeShortcut, resetShortcut, type Shortcuts } from "./shortcuts";

const cmd = (id: string, ...keybinding: Keybinding[]) => defineCommand({ id, label: id, group: "g", keybinding, run: () => {} });
const cmds = [cmd("measure", { key: "m" }), cmd("search", { key: "f", mod: true }, { key: "/" }), cmd("day")];
const keys = (custom: Shortcuts) => {
  const reg = createCommandRegistry(applyShortcuts(cmds, custom));
  return reg.commands.map((c) => commandKeybindings(c).map(keyText));
};
const press = (key: string, mods: Partial<KeyboardEvent> = {}) =>
  keyFromEvent({ key, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...mods } as KeyboardEvent);

test("no shortcuts of one's own: the built-in ones, untouched", () => {
  expect(applyShortcuts(cmds, {})).toBe(cmds);
});

test("a key given to one command leaves the one that had it", () => {
  const a = addShortcut({}, "day", [], { key: "m" });
  expect(keys(a)).toEqual([[], ["Ctrl F", "/"], ["M"]]);
  // …also when that one was the user's own.
  const b = addShortcut(a, "search", [{ key: "/" }], { key: "m" });
  expect(keys(b)).toEqual([[], ["/", "M"], []]);
  // Reset hands it back.
  expect(keys(resetShortcut(a, "day"))).toEqual([["M"], ["Ctrl F", "/"], []]);
});

test("adding keeps the keys a command has; the last one can go", () => {
  expect(keys(addShortcut({}, "measure", [{ key: "m" }], { key: "F2", shift: false }))[0]).toEqual(["M", "F2"]);
  expect(keys(removeShortcut({}, "measure", [{ key: "m" }], { key: "m" }))[0]).toEqual([]);
});

test("a press reads as a shortcut; a modifier alone does not", () => {
  expect(press("Control", { ctrlKey: true })).toBeNull();
  expect(press("M", { shiftKey: true })).toEqual({ key: "m" });
  expect(press("Z", { ctrlKey: true, shiftKey: true })).toEqual({ key: "z", mod: true, shift: true });
  expect(press("F2")).toEqual({ key: "F2", shift: false });
});

test("a damaged store never breaks the registry", () => {
  expect(coerceShortcuts(null)).toEqual({});
  expect(coerceShortcuts({ a: 1, b: [{ key: "" }, { key: "Escape" }, null, { key: "x", mod: true }] })).toEqual({ b: [{ key: "x", mod: true }] });
  const both = coerceShortcuts({ day: [{ key: "x" }, { key: "X" }], measure: [{ key: "x" }] });
  expect(keys(both)).toEqual([["X"], ["Ctrl F", "/"], []]);
});
