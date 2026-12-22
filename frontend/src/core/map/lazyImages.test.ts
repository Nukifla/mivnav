import { expect, test } from "bun:test";
import type { Map as MLMap } from "maplibre-gl";
import { installAtonIconLoader, type AtonIconTarget } from "../style/atonIcons";
import { installLazyImages, lazyImage } from "./lazyImages";

function fakeMap() {
  const images = new Map<string, unknown>();
  const listeners: ((e: { id: string }) => void)[] = [];
  const map = {
    on: (_t: string, l: (e: { id: string }) => void) => listeners.push(l),
    hasImage: (id: string) => images.has(id),
    addImage: (id: string, image: unknown) => images.set(id, image),
    updateImage: () => {},
    removeImage: (id: string) => images.delete(id),
  };
  return { map: map as unknown as MLMap, images, miss: (id: string) => listeners.forEach((l) => l({ id })) };
}
const pixels = { width: 1 } as ImageData;

test("draws an image when it is first missed, once", () => {
  const { map, images, miss } = fakeMap();
  let drawn = 0;
  installLazyImages(map);
  lazyImage(map, "poi-marina-day", () => (drawn++, pixels), 2);
  expect(drawn).toBe(0);
  miss("poi-marina-day");
  miss("poi-marina-day");
  expect(drawn).toBe(1);
  expect(images.get("poi-marina-day")).toBe(pixels);
});

test("the ATON loader leaves a lazy image alone, and still answers for its own", () => {
  const { map, images, miss } = fakeMap();
  const fetched: string[] = [];
  installLazyImages(map);
  installAtonIconLoader(map as unknown as AtonIconTarget, {
    fetchImpl: ((url: string) => (fetched.push(url), Promise.resolve(new Response(null, { status: 404 })))) as unknown as typeof fetch,
  });
  lazyImage(map, "poi-marina-day", () => pixels, 2);
  miss("poi-marina-day");
  expect(fetched).toEqual([]);
  expect(images.get("poi-marina-day")).toBe(pixels);
  miss("BOYLAT13");
  expect(fetched.length).toBe(1);
});

test("draws at once on a map that has no lazy registry", () => {
  const { map, images } = fakeMap();
  lazyImage(map, "x", () => pixels, 2);
  expect(images.get("x")).toBe(pixels);
});
