import { expect, test } from "bun:test";
import { findsAll } from "./find";

test("every word counts, in any order and any of the texts", () => {
  const path = ["electrical.batteries.house.temperature"];
  expect(findsAll("house temp", path)).toBe(true);
  expect(findsAll("Temp HOUSE ", path)).toBe(true);
  expect(findsAll("house wind", path)).toBe(false);
  expect(findsAll("depth dpt", ["Depth", undefined, "DPT"])).toBe(true);
  expect(findsAll("", path)).toBe(true);
});
