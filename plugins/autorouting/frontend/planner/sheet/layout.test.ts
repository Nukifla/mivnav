import { describe, expect, test } from "bun:test";
import { aside, landing, leavesSearch, openSize, pulledPast, restSize, rowAt, rowTop, share, type SheetSizes } from "./layout";

const phone: SheetSizes = { device: "phone", view: "route", open: true, typing: false, h: 780, head: 108, body: 200, search: 430, safeRight: 0, safeBottom: 0 };

describe("sizes", () => {
  test("an open phone sheet is as tall as its content, at most half the screen", () => {
    expect(openSize(phone)).toBe(317);
    expect(openSize({ ...phone, body: 900 })).toBe(390);
  });
  test("shut, only the head and the home bar show", () => {
    expect(restSize({ ...phone, open: false, safeBottom: 34 })).toBe(150);
  });
  test("the search takes half, and nearly all while typing", () => {
    expect(restSize({ ...phone, view: "search" })).toBe(390);
    expect(restSize({ ...phone, view: "search", typing: true })).toBe(724);
  });
  test("tablet: the dashboard's bar, or the panel, with the notch added", () => {
    expect(restSize({ ...phone, device: "tablet", open: false, safeRight: 20 })).toBe(108);
    expect(restSize({ ...phone, device: "tablet", safeRight: 20 })).toBe(372);
  });
  test("a PC panel never reaches the dashboard's strip", () => {
    expect(restSize({ ...phone, device: "pc", h: 860, body: 2000 })).toBe(796);
    expect(restSize({ ...phone, device: "pc", h: 860, open: false })).toBe(108);
  });
});

describe("letting go", () => {
  const at = { open: 390, closed: 116 };
  test("a small pull goes back, a longer one does it", () => {
    expect(landing({ ...at, was: "open", v: 350, speed: 0 })).toBe("open");
    expect(landing({ ...at, was: "open", v: 320, speed: 0 })).toBe("closed");
    expect(landing({ ...at, was: "closed", v: 150, speed: 0 })).toBe("closed");
    expect(landing({ ...at, was: "closed", v: 170, speed: 0 })).toBe("open");
  });
  test("a throw counts as distance", () => {
    expect(landing({ ...at, was: "open", v: 385, speed: -900 })).toBe("closed");
    expect(landing({ ...at, was: "closed", v: 120, speed: 900 })).toBe("open");
  });
  test("the search leaves when pulled most of the way down", () => {
    expect(leavesSearch(300, 0, 390)).toBe(false);
    expect(leavesSearch(300, -800, 390)).toBe(true);
  });
  test("past the end it resists", () => {
    expect(pulledPast(400, 390)).toBe(392);
    expect(pulledPast(-5, 390)).toBe(0);
  });
});

describe("one finger on the list and the sheet", () => {
  const on = { most: 100, top: 390 };
  test("the list scrolls to its top first, the sheet gets the rest", () => {
    expect(share({ ...on, d: 30, scroll: 50, v: 390 })).toEqual({ scroll: 20, v: 390 });
    expect(share({ ...on, d: 30, scroll: 10, v: 390 })).toEqual({ scroll: 0, v: 370 });
  });
  test("back up: first the sheet, then the list", () => {
    expect(share({ ...on, d: -30, scroll: 0, v: 370 })).toEqual({ scroll: 10, v: 390 });
  });
  test("what neither can take is left over", () => {
    expect(share({ ...on, d: -30, scroll: 90, v: 390 })).toEqual({ scroll: 100, v: 410 });
  });
});

describe("rows", () => {
  test("a held row takes the place its middle is over, never the start's", () => {
    expect(rowTop(2, 76, 44)).toBe(120);
    expect(rowAt(80, 76, 44, 4)).toBe(1);
    expect(rowAt(140, 76, 44, 4)).toBe(2);
    expect(rowAt(-50, 76, 44, 4)).toBe(1);
    expect(rowAt(9999, 76, 44, 4)).toBe(3);
  });
  test("those between make room", () => {
    expect([1, 2, 3].map((i) => aside(i, 1, 3, 44))).toEqual([0, -44, -44]);
    expect([1, 2, 3].map((i) => aside(i, 3, 1, 44))).toEqual([44, 44, 0]);
  });
});
