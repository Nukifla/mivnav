import { describe, expect, test } from "bun:test";
import type { PlanLeg } from "../types";
import { arrivalWord, daysAhead, leastOf, lineKind, nmFigure, noWayText, reasonText, stayFigure, stopLine, timeFigure, worstReasons } from "./text";

const leg = (x: Partial<PlanLeg> = {}): PlanLeg => ({ mode: "auto", state: "ok", ways: [], chosen: 0, points: [], nm: 9.9, approximate: [], checkManually: [], ...x });
const at = { lat: 54, lng: 11 };

describe("figures", () => {
  test("time", () => {
    expect(timeFigure(45 * 60)).toEqual([["45", "min"]]);
    expect(timeFigure(5 * 3600 + 4 * 60)).toEqual([["5", "h"], ["04", ""]]);
    expect(timeFigure(59.6 * 60)).toEqual([["1", "h"], ["00", ""]]);
    expect(timeFigure(Infinity)).toEqual([["–", ""]]);
  });
  test("distance drops the tenth from 100 nm", () => {
    expect(nmFigure(99.96)).toEqual([["100", "nm"]]);
    expect(nmFigure(32.14)).toEqual([["32.1", "nm"]]);
  });
  test("stay", () => {
    expect(stayFigure(45)).toEqual(["45", "min"]);
    expect(stayFigure(75)).toEqual(["1:15", "h"]);
  });
});

describe("arrival", () => {
  test("calendar days, not 24 hours", () => {
    const now = new Date(2026, 5, 1, 23, 50).getTime();
    expect(daysAhead(now + 20 * 60_000, now)).toBe(1);
    expect(daysAhead(now - 60_000, now)).toBe(0);
  });
  test("another day says more than the dark", () => {
    expect([arrivalWord(0, false), arrivalWord(0, true), arrivalWord(1, true), arrivalWord(3, false)]).toEqual(["Arrival", "After dark", "Tomorrow", "In 3 days"]);
  });
});

describe("under a stop's name", () => {
  test("distance and time", () => expect(stopLine(leg(), 6480, 0)).toEqual({ text: "9.9 nm, 1h 48", warn: "" }));
  test("the harbour's depth takes the time's room", () => {
    expect(stopLine(leg({ mode: "straight", shallowEndM: 2.1 }), 6480, 0)).toEqual({ text: "9.9 nm, straight", warn: "harbour 2.1 m" });
    // The words, then the number in their place: the rest does not move.
    for (const stay of [0, 60]) {
      const words = stopLine(leg({ checkManually: [false, true] }), 6480, stay);
      const number = stopLine(leg({ checkManually: [false, true], shallowEndM: 2.1 }), 6480, stay);
      expect([words.warn, number.warn]).toEqual(["check the chart", "harbour 2.1 m"]);
      expect(words.text).toBe(number.text);
    }
    expect(stopLine(leg({ shallowEndM: 2.1 }), 6480, 0, false).warn).toBe("only 2.1 m");
  });
  test("a last piece nobody checked", () => {
    expect(stopLine(leg({ approximate: [false, true] }), 6480, 0).warn).toBe("check the chart");
    expect(stopLine(leg({ mode: "straight", approximate: [true] }), 6480, 0).warn).toBe("");
  });
  test("no way, and nobody asked", () => {
    expect(stopLine(leg({ state: "none", noWay: { title: "Orth is too shallow" } }), 0, 0).warn).toBe("Orth is too shallow");
    expect(stopLine(leg({ mode: "straight", blockedAt: at }), 60, 0).warn).toBe("straight over land or a danger");
    expect(stopLine(leg({ state: "offline" }), 60, 0).warn).toBe("Not checked: no answer from the router");
  });
  test("the numbers of a refusal", () => {
    expect(noWayText({ title: "", depthM: 1.7, needM: 4 }, 2.4)).toBe("1.7 m, your boat needs 4.0 m");
    expect(noWayText({ title: "" }, 2.4)).toBe("Your boat needs 2.4 m");
  });
});

test("least depth: only legs somebody checked", () => {
  expect(leastOf([leg({ least: { m: 6, at } }), leg({ least: { m: 4, at } }), leg({ state: "none", least: { m: 1, at } })])?.m).toBe(4);
  expect(leastOf([leg()])).toBeUndefined();
});
test("the line beside a leg", () => {
  expect([undefined, leg(), leg({ mode: "straight" }), leg({ state: "offline" }), leg({ state: "none" })].map(lineKind)).toEqual([undefined, undefined, "dash", "dash", "none"]);
});

describe("why a leg is one to check", () => {
  const at = { lng: 11, lat: 54 };
  const boat = { needM: 3, mastM: 16 };
  const depth = { leg: 1, what: "depth", leastM: 2, mostM: 5, at } as const;
  const reasons = [
    { leg: 0, what: "unsurveyed", at },
    { leg: 0, what: "bridge", leastM: 4.5, at },
    { leg: 0, what: "depth", leastM: 2.5, mostM: 5, at },
    depth,
  ] as const;

  test("one of each kind, the shallowest, depths first", () => {
    expect(worstReasons({ reasons }).map((r) => r.what)).toEqual(["depth", "bridge", "unsurveyed"]);
    expect(worstReasons({ reasons })[0]).toBe(depth);
    expect(worstReasons(undefined)).toEqual([]);
  });

  test("in full", () => {
    expect(worstReasons({ reasons }).map((r) => reasonText(r, boat))).toEqual([
      "Charted 2.0 to 5.0 m, your boat needs 3.0 m",
      "The bridge must open for you: 4.5 m when closed, your mast is 16 m",
      "Unsurveyed water: charted depths may be wrong",
    ]);
    expect(reasonText({ leg: 0, what: "rock", leastM: 2.1, at }, boat)).toBe("Rock at 2.1 m, your boat needs 3.0 m");
    expect(reasonText({ leg: 0, what: "sounding", leastM: 2.1, at }, boat)).toBe("Charted 2.1 m, your boat needs 3.0 m");
  });
});
