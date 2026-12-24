import { expect, test } from "bun:test";
import { fitBoth } from "./fitBoth";
import { roundScale, scaleLine } from "./scaleLine";

test("round distances, and the line as long as they are", () => {
  expect([1.2, 2.9, 4.9, 9.9, 73].map(roundScale)).toEqual([1, 2, 3, 5, 50]);
  const s = scaleLine(1852 * 4, 100);
  expect(s.text).toBe("3 nm");
  expect(s.px).toBeCloseTo(75, 6);
  expect(scaleLine(800, 100)).toEqual({ px: 62.5, text: "500 m" });
});

test("two points: out as far as needed, never in", () => {
  const map = (fit: { center: [number, number]; zoom: number } | undefined, zoom = 14) => ({
    getZoom: () => zoom,
    cameraForBounds: () => fit as never,
  });
  const [a, b] = [{ lng: 12, lat: 55 }, { lng: 13, lat: 56 }];
  expect(fitBoth(map({ center: [12.5, 55.6], zoom: 9 }), a, b, 0)).toEqual({ center: [12.5, 55.6], zoom: 9 });
  expect(fitBoth(map({ center: [12.5, 55.6], zoom: 18 }), a, b, 0).zoom).toBe(14);
  expect(fitBoth(map(undefined), a, b, 0)).toEqual({ center: [12.5, 55.5] });
});
