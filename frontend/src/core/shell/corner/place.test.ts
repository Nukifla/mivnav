import { describe, expect, test } from "bun:test";
import type { ModeAction } from "../../chrome/modes";
import { besideMenu, deviceOf, followStep, menuMax, mergeFound, mobLift, scalePlace, toolButtons, zoomFits } from "./place";

const act = (id: string, kind: ModeAction["kind"] = "action"): ModeAction => ({ id, label: id, kind, run: () => {} });

test("devices", () => {
  expect(deviceOf(400, 860, true)).toBe("phone");
  // A phone on its side has the shelf at the side, as a tablet does.
  expect(deviceOf(844, 390, true)).toBe("tablet");
  expect(deviceOf(1180, 820, true)).toBe("tablet");
  expect(deviceOf(1280, 800, false)).toBe("pc");
});

describe("beside the open menu", () => {
  test("phone: Follow and MOB stand on the sheet, whatever the shelf covers", () => {
    // Follow's foot is 12 + 46 + 10 over the shelf (80), the sheet's top at 500.
    expect(besideMenu("phone", { panelH: 500, bottom: 80, right: 0 })).toEqual({ x: 0, y: 56 - 420 });
    expect(mobLift("phone", 500, 80)).toBe(-420);
  });
  test("a sheet lower than what is covered moves nothing up", () => {
    expect(mobLift("phone", 200, 500)).toBe(-0);
  });
  test("tablet and PC: to its left, MOB stays", () => {
    expect(besideMenu("tablet", { panelH: 500, bottom: 0, right: 90 })).toEqual({ x: -396, y: 56 });
    expect(besideMenu("pc", { panelH: 500, bottom: 40, right: 0 })).toEqual({ x: -478, y: 0 });
    // Left of an open dashboard wider than the menu already.
    expect(besideMenu("pc", { panelH: 500, bottom: 40, right: 600 }).x).toBe(-0);
    expect(mobLift("tablet", 500, 0)).toBe(0);
  });
});

test("Follow's step: onto Menu's place without room, over a tool's second row", () => {
  const o = { free: 600, menuOpen: false, tool: false, toolRow: false };
  expect(followStep("phone", o)).toBe(0);
  expect(followStep("phone", { ...o, free: 90 })).toBe(56);
  // Under an alarm over an open dashboard: down onto the dashboard.
  expect(followStep("phone", { ...o, free: -40 })).toBe(166);
  expect(followStep("phone", { ...o, tool: true, toolRow: true })).toBe(-52);
  expect(followStep("phone", { ...o, tool: true, toolRow: true, menuOpen: true })).toBe(0);
  expect(followStep("pc", { ...o, free: 90 })).toBe(0);
});

test("zoom goes first when the column does not fit", () => {
  expect(zoomFits("tablet", 230)).toBe(true);
  expect(zoomFits("tablet", 160)).toBe(false);
  expect(zoomFits("phone", 700)).toBe(false);
  expect(zoomFits("pc", 160)).toBe(true);
});

test("the menu leaves room for what stands on it", () => {
  expect(menuMax("phone", { h: 860, top: 100, bottom: 0, leftH: 90 })).toBe(646);
  expect(menuMax("pc", { h: 800, top: 40, bottom: 40, leftH: 90 })).toBe(708);
  expect(menuMax("phone", { h: 390, top: 100, bottom: 0, leftH: 150 })).toBe(200);
});

test("the scale: beside MOB, over it when that row is full", () => {
  expect(scalePlace({ free: 400, left: { w: 50, h: 50 }, right: 46, mob: 50 })).toEqual({ x: 76, y: 16 });
  expect(scalePlace({ free: 400, left: { w: 50, h: 50 }, right: 260, mob: 50 })).toEqual({ x: 16, y: 70 });
});

test("a tool's buttons: its own finish is Done, leaving is then an X", () => {
  const [undo, draw, done, cancel] = [act("undo"), act("draw", "primary"), act("done"), act("cancel")];
  expect(toolButtons([undo, draw, done, cancel])).toEqual({ rest: [undo, draw], done, leave: true });
  expect(toolButtons([undo, draw])).toEqual({ rest: [undo], done: draw, leave: true });
  expect(toolButtons([undo])).toEqual({ rest: [undo], done: null, leave: false });
});

test("found: good commands, places, and weak commands only without places", () => {
  const c = [90, 80, 50, 10].map((score) => ({ item: `c${score}`, score }));
  const o = { good: 40, most: 2 };
  expect(mergeFound(c, ["p"], o)).toEqual({ commands: ["c90", "c80"], places: ["p"], more: ["c50"] });
  expect(mergeFound(c, [], o).more).toEqual(["c50", "c10"]);
});
