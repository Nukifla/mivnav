import { expect, test } from "bun:test";
import { arrival, howLong, shares } from "./graphics";

test("how long, in words short enough for a card", () => {
  expect(howLong(12 * 60)).toEqual({ value: "12", unit: "min" });
  expect(howLong(59.6 * 60)).toEqual({ value: "1:00", unit: "h" });
  expect(howLong(77 * 60)).toEqual({ value: "1:17", unit: "h" });
  expect(howLong(18 * 86_400)).toEqual({ value: "18", unit: "days" });
  for (const s of [Infinity, NaN, -1]) expect(howLong(s)).toBeNull();
});

test("arrival names the day only when it is another day", () => {
  const noon = new Date(2026, 5, 10, 12).getTime();
  expect(arrival(3600, noon)).toEqual({ value: "13:00" });
  const later = arrival(3 * 86_400, noon);
  expect(later?.value).toBe("12:00");
  expect(later?.unit).toBeTruthy();
  expect(arrival(Infinity, noon)).toBeNull();
});

test("marks as shares of the route", () => {
  const s = shares([{ lat: 0, lon: 0 }, { lat: 0.5, lon: 0 }, { lat: 2, lon: 0 }]);
  expect(s.at[0]).toBeCloseTo(0.25, 3);
  expect(s.at[1]).toBeCloseTo(1, 6);
  expect(s.totalNm).toBeGreaterThan(119);
  expect(shares([]).at).toEqual([]);
  expect(shares([{ lat: 1, lon: 1 }, { lat: 1, lon: 1 }]).at).toEqual([]);
});
