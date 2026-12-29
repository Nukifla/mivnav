import { expect, test } from "bun:test";
import { coerceWeatherSettings, DEFAULT_WEATHER } from "./weatherSettings";

test("nothing or nonsense stored is the defaults", () => {
  for (const blob of [undefined, null, "garbage", [], { show: "nope", keepWind: 1 }]) {
    expect(coerceWeatherSettings(blob)).toEqual(DEFAULT_WEATHER);
  }
});

test("a stored block round-trips, without the old view's keys", () => {
  const stored = { keepWind: true, motion: true, show: "rain" };
  expect(coerceWeatherSettings({ ...stored, model: "om:x", field: "gusts", keepVisible: true })).toEqual(stored as never);
});
