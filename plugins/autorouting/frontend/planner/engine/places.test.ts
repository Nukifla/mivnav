import { describe, expect, test } from "bun:test";
import type { SearchResult } from "../../../../../frontend/src/core/search/client";
import { createPlaces, distinct, fold, matching } from "./places";

const found = (title: string, lat: number, category = "marina", kind_detail?: string): SearchResult =>
  ({ source: "poi", id: title, title, category, lat, lon: 11, data: kind_detail ? { kind_detail } : {} }) as unknown as SearchResult;
const here = { lng: 11, lat: 54 };

test("one row per harbour, whatever sources know it; nothing one cannot sail to", () => {
  const rows = distinct([
    found("Yachthafen Orth", 54.1), found("Orth", 54.1005, "harbour"), found("Harbour office", 54.2, "marina", "harbour_office"),
    found("Shop", 54.3, "shop"), found("Gold", 54.4, "anchorage"),
  ]);
  expect(rows.map((r) => [r.name, r.kind])).toEqual([["Gold", "place"], ["Orth", "harbour"]]);
});

test("a name that begins so first, then harbours, then the nearest; accents do not matter", () => {
  const all = distinct([found("Hårbølle", 54.5), found("Neu Harb", 54.01), found("Harbour bay", 54.2, "bay"), found("Harburg", 54.3)]);
  expect(matching(all, "harb", here, 9).map((r) => r.name)).toEqual(["Harburg", "Hårbølle", "Harbour bay", "Neu Harb"]);
  expect(fold("Großenbrode")).toBe("grossenbrode");
});

describe("asking", () => {
  const server = () => {
    const asked: string[] = [];
    let down = false;
    const places = createPlaces({
      fetch: async (url) => {
        asked.push(url);
        if (down) throw new TypeError("Failed to fetch");
        const p = new URL(url, "http://x").searchParams;
        const results = p.get("q") ? [found("Rostock", 54.9)] : p.get("category") === "marina" ? [found("Orth", 54.1), found("Rødby", 54.4)] : [];
        return new Response(JSON.stringify({ results }));
      },
    });
    return { places, asked, setDown: (v: boolean) => void (down = v) };
  };

  test("the harbours around are fetched once and then there at once", async () => {
    const s = server();
    expect(s.places.known("", here, 5)).toEqual([]);
    expect((await s.places.nearest(here, 5)).map((r) => r.name)).toEqual(["Orth", "Rødby"]);
    await s.places.nearest({ lng: 11.1, lat: 54.1 }, 5);
    expect(s.asked).toHaveLength(3);
    expect(s.places.known("rod", here, 5).map((r) => r.name)).toEqual(["Rødby"]);
    expect((await s.places.search("ro", here, 5)).map((r) => r.name)).toEqual(["Rødby", "Rostock"]);
  });

  test("a point is named after the harbour it is in, or off", async () => {
    const s = server();
    expect(await s.places.nameAt({ lng: 11, lat: 54.101 })).toBe("Orth");
    expect(await s.places.nameAt({ lng: 11, lat: 54.11 })).toBe("Off Orth");
    expect(await s.places.nameAt({ lng: 11, lat: 54.2 })).toBe("");
  });

  test("without a server: nothing, and it is asked again later", async () => {
    const s = server();
    s.setDown(true);
    expect(await s.places.search("ro", here, 5)).toEqual([]);
    s.setDown(false);
    expect(await s.places.search("ro", here, 5)).toHaveLength(2);
  });
});
