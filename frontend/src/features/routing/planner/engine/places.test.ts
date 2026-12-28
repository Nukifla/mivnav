import { describe, expect, test } from "bun:test";
import type { SearchResult } from "../../../../core/search/client";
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
    const has = { marks: [] as object[], waterside: [] as SearchResult[], chart: { close: null, around: null, sea: null } as Record<string, string | null> };
    const places = createPlaces({
      fetch: async (url) => {
        asked.push(url);
        if (down) throw new TypeError("Failed to fetch");
        const p = new URL(url, "http://x").searchParams;
        if (url.startsWith("/api/marks")) return new Response(JSON.stringify({ marks: has.marks }));
        if (url.startsWith("/api/cells/names")) return new Response(JSON.stringify(has.chart));
        if (p.get("source") === "poi") return new Response(JSON.stringify({ results: has.waterside }));
        const results = p.get("q") ? [found("Rostock", 54.9)] : p.get("category") === "marina" ? [found("Orth", 54.1), found("Rødby", 54.4)] : [];
        return new Response(JSON.stringify({ results }));
      },
    });
    return { places, asked, has, setDown: (v: boolean) => void (down = v) };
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

  test("away from a harbour, what is right there says more than the harbour it is off, and that more than the sea", async () => {
    const nameAt = (lat: number, set: (has: ReturnType<typeof server>["has"]) => void) => {
      const s = server();
      set(s.has);
      return s.places.nameAt({ lng: 11, lat });
    };
    const chart = { close: "Østerrev", around: "Off Langeøre", sea: "Kattegat" };
    const cafe = found("Café", 54.1101, "cafe");
    const mooring = found("Paradis øst", 54.1105, "mooring");
    expect(await nameAt(54.101, (h) => (h.chart = chart))).toBe("Orth");
    expect(await nameAt(54.11, (h) => (h.chart = chart))).toBe("Østerrev");
    expect(await nameAt(54.11, (h) => (h.waterside = [cafe, mooring, found("Shop", 54.11, "bank")]))).toBe("Paradis øst");
    expect(await nameAt(54.11, (h) => (h.chart = { ...chart, close: null }))).toBe("Off Orth");
    expect(await nameAt(54.2, (h) => (h.chart = { ...chart, close: null }))).toBe("Off Langeøre");
    expect(await nameAt(54.2, (h) => (h.chart = { ...chart, close: null, around: null }))).toBe("Kattegat");
    expect(await nameAt(54.101, (h) => (h.marks = [{ name: "Our spot", lat: 54.1012, lon: 11 }]))).toBe("Our spot");
  });

  test("a name that could not be asked for is asked for again", async () => {
    const s = server();
    s.setDown(true);
    expect(await s.places.nameAt({ lng: 11, lat: 54.2 })).toBe("");
    s.setDown(false);
    s.has.chart = { close: null, around: null, sea: "Kattegat" };
    expect(await s.places.nameAt({ lng: 11, lat: 54.2 })).toBe("Kattegat");
  });

  test("without a server: nothing, and it is asked again later", async () => {
    const s = server();
    s.setDown(true);
    expect(await s.places.search("ro", here, 5)).toEqual([]);
    s.setDown(false);
    expect(await s.places.search("ro", here, 5)).toHaveLength(2);
  });
});
