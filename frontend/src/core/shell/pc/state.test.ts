import { expect, test } from "bun:test";
import { createRoot, createSignal } from "solid-js";
import { createCommandRegistry, dispatchKey } from "../../chrome/command";
import { DEFAULT_CHROME, type ChromeConfig } from "../../chrome/config";
import type { ShellCtx } from "../ctx";
import { cleanSpec } from "./AddMenu";
import { shortcutRows } from "./Help";
import { copyName } from "./Layouts";
import { moveTabBefore } from "./Panel";
import { pcCommands, pcState } from "./state";

const tab = (id: string) => ({ id, label: id.toUpperCase(), order: [] });
const cfg: ChromeConfig = { ...DEFAULT_CHROME, dashboard: { tabs: ["a", "b", "c"].map(tab), widgets: {} } };

function fakeCtx() {
  const [isOpen, setOpen] = createSignal(false);
  const [chrome, setChrome] = createSignal(cfg);
  return { chrome, setChrome, isOpen, setOpen: (o: boolean) => void setOpen(o) } as unknown as ShellCtx;
}
const press = (ctx: ShellCtx, key: string, typing = false) =>
  dispatchKey(
    createCommandRegistry(pcCommands(ctx, () => true)).commands,
    { key, ctrlKey: false, metaKey: false, altKey: false, shiftKey: key === "?", preventDefault() {} } as KeyboardEvent,
    { typing, paletteOpen: false },
    { close() {}, prompt() {} },
  );

test("keys: D opens and closes, E edits, a number turns to its page", () =>
  createRoot((done) => {
    const ctx = fakeCtx();
    const s = pcState(ctx);
    press(ctx, "e");
    expect([ctx.isOpen(), s.editing()]).toEqual([true, true]);
    press(ctx, "3");
    expect(s.page()).toBe("c");
    press(ctx, "d");
    expect([ctx.isOpen(), s.editing()]).toEqual([false, false]);
    press(ctx, "?");
    expect(s.help()).toBe(true);
    expect(press(ctx, "d", true)).toBeNull();
    done();
  }));

test("a removed page falls back to the first", () =>
  createRoot((done) => {
    const ctx = fakeCtx();
    const s = pcState(ctx);
    s.setPage("b");
    ctx.setChrome((c) => ({ ...c, dashboard: { ...c.dashboard, tabs: c.dashboard.tabs.filter((t) => t.id !== "b") } }));
    expect(s.page()).toBe("a");
    done();
  }));

test("the list of shortcuts has one line for all pages", () => {
  const rows = shortcutRows(pcCommands(fakeCtx(), () => true));
  expect(rows).toContainEqual(["Dashboard pages", "1 to 3"]);
  expect(rows).toContainEqual(["Open the dashboard", "D"]);
  expect(rows.filter(([what]) => what.includes("page")).length).toBe(1);
  expect(shortcutRows(pcCommands(fakeCtx(), () => false)).length).toBe(1);
});

test("pages move to any place", () => {
  const order = (c: ChromeConfig): string => c.dashboard.tabs.map((t) => t.id).join("");
  expect(order(moveTabBefore(cfg, "a", null))).toBe("bca");
  expect(order(moveTabBefore(cfg, "c", "a"))).toBe("cab");
  expect(order(moveTabBefore(cfg, "a", "c"))).toBe("bac");
  expect(moveTabBefore(cfg, "x", "a")).toBe(cfg);
});

test("names and fields", () => {
  expect(copyName("Sea", ["Sea", "Sea copy"])).toBe("Sea copy 2");
  const fields = [{ key: "label", type: "text" }, { key: "decimals", type: "number" }] as never;
  expect(cleanSpec(fields, { path: "a", label: "old" }, { label: " ", decimals: "2.7" })).toEqual({ path: "a", decimals: 2 });
});
