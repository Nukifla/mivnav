import { expect, test } from "bun:test";
import { coordinateResult, prettyCategory } from "./createSearch";

test("a typed position is a result, a name is not", () => {
  const r = coordinateResult("55.95, 12.66")!;
  expect(r.source).toBe("coordinate");
  expect(r.lat).toBeCloseTo(55.95, 6);
  expect(r.lon).toBeCloseTo(12.66, 6);
  expect(coordinateResult("Marstal")).toBeNull();
  expect(prettyCategory("fuel_station")).toBe("Fuel station");
});
