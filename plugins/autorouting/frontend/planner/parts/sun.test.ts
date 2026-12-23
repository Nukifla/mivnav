import { describe, expect, test } from "bun:test";
import { isDark, shadeGradient, shades, sunEvents } from "./sun";

// Rise and set in UTC from the US Naval Observatory (aa.usno.navy.mil).
const KNOWN: [string, number, number, string, string][] = [
  ["2026-06-21", 51.48, 0, "03:43", "20:21"],
  ["2026-12-21", 51.48, 0, "08:03", "15:53"],
  ["2026-03-20", 0, -78.5, "11:18", "23:25"],
  ["2026-12-21", -33.87, 151.21, "18:41", "09:05"],
  ["2026-12-23", 54.37, 10.98, "07:36", "14:54"],
  ["2026-06-21", -17.8, 179, "18:34", "05:38"],
  ["2026-06-21", -17.8, -179, "18:26", "05:30"],
  ["2026-02-18", 69.65, 18.96, "07:01", "14:57"],
  ["2026-05-15", 65.5, -24, "04:05", "23:03"],
  ["2026-10-05", 40, -74, "10:56", "22:32"],
];
const DAY = 86_400_000;
const at = (day: string, time = "00:00"): number => Date.parse(`${day}T${time}:00Z`);

describe("sunrise and sunset", () => {
  for (const [day, lat, lng, rise, set] of KNOWN)
    test(`${day} at ${lat}, ${lng}`, () => {
      const list = sunEvents(at(day), at(day) + DAY, { lat, lng });
      expect(list.length).toBe(2);
      const off = (up: boolean, want: string): number =>
        Math.abs(list.find((e) => e.up === up)!.ms - at(day, want)) / 60_000;
      expect(off(true, rise)).toBeLessThan(2);
      expect(off(false, set)).toBeLessThan(2);
    });

  test("a longitude past the date line is the same place", () => {
    const a = sunEvents(at("2026-06-21"), at("2026-06-22"), { lat: -17.8, lng: 181 });
    const b = sunEvents(at("2026-06-21"), at("2026-06-22"), { lat: -17.8, lng: -179 });
    expect(a.map((e) => Math.round(e.ms / 1000))).toEqual(b.map((e) => Math.round(e.ms / 1000)));
  });

  test("polar day and night have no events and stay as they are", () => {
    const p = { lat: 78.22, lng: 15.65 };
    for (const [day, dark] of [["2026-06-21", false], ["2026-12-21", true]] as const) {
      expect(sunEvents(at(day), at(day) + DAY, p)).toEqual([]);
      for (let h = 0; h < 24; h++) expect(isDark(at(day) + h * 3_600_000, p)).toBe(dark);
      expect(shades(at(day), at(day) + DAY, p)).toEqual([{ at: 0, dark }]);
    }
  });

  test("dark agrees with the events, all round the year and the globe", () => {
    for (let lat = -70; lat <= 70; lat += 35)
      for (let lng = -180; lng < 180; lng += 45)
        for (let d = 0; d < 365; d += 40) {
          const t = at("2026-01-01") + d * DAY;
          for (const e of sunEvents(t, t + DAY, { lat, lng })) {
            expect(isDark(e.ms - 180_000, { lat, lng })).toBe(e.up);
            expect(isDark(e.ms + 180_000, { lat, lng })).toBe(!e.up);
          }
        }
  });

  test("a moving boat meets the sun where it is then", () => {
    const t = at("2026-06-21", "12:00");
    const west = (ms: number) => ({ lat: 45, lng: -10 - ((ms - t) / DAY) * 15 });
    const still = sunEvents(t, t + DAY, { lat: 45, lng: -10 })[0]!;
    const moved = sunEvents(t, t + DAY, west)[0]!;
    // About 8 hours of sailing west: 5 degrees, 20 minutes later.
    expect((moved.ms - still.ms) / 60_000).toBeGreaterThan(15);
    expect((moved.ms - still.ms) / 60_000).toBeLessThan(30);
  });
});

test("the gradient starts with what it is now and ends with what it is then", () => {
  const g = shadeGradient([{ at: 0, dark: false }, { at: 0.5, dark: true }], 0.01);
  expect(g).toBe(
    "linear-gradient(90deg, var(--rp-lt) 0%, var(--rp-lt) 49.00%, var(--rp-dk) 51.00%, var(--rp-dk) 100%)",
  );
});
