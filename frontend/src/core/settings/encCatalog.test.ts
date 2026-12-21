import { describe, expect, test } from "bun:test";
import {
  bandOf,
  chartBadge,
  encSize,
  encUpdatesSummary,
  filterCharts,
  groupBySection,
  selectable,
  selectionSummary,
  type EncCatalog,
  type EncChart,
  type EncFilter,
} from "./encCatalog";

const chart = (id: string, over: Partial<EncChart> = {}): EncChart => ({
  id,
  title: `Chart ${id}`,
  url: `https://example.invalid/${id}.zip`,
  version: "1.0",
  edition: "1",
  update: "0",
  date: "2026-12-01",
  scale: 20000,
  status: "Active",
  size: 100_000,
  bbox: [-123, 47, -122, 48],
  withdrawn: false,
  installed: null,
  update_available: false,
  ...over,
});

const ALL: EncFilter = { query: "", boxes: null, band: "", show: "all" };

describe("bandOf", () => {
  test("the usage band is the third character of an IHO cell name", () => {
    expect(bandOf({ id: "US5WA17M" })).toBe("5");
    expect(bandOf({ id: "US1GLBDC" })).toBe("1");
  });
  test("chartcatalogs numbers and USACE names have none", () => {
    expect(bandOf({ id: "410899898" })).toBeNull();
    expect(bandOf({ id: "U37AG001" })).toBeNull();
  });
});

describe("filterCharts", () => {
  const charts = [
    chart("US5WA17M", { title: "Seattle harbour" }),
    chart("US3WA01M", { bbox: [-130, 40, -124, 49] }),
    chart("410899898", { bbox: null, title: "Dunav - Mohács" }),
    chart("US5WA99M", { installed: { version: "1.0", date: "" }, update_available: true }),
  ];

  test("search matches number or title, case-insensitively", () => {
    expect(filterCharts(charts, { ...ALL, query: "seattle" }).map((c) => c.id)).toEqual(["US5WA17M"]);
    expect(filterCharts(charts, { ...ALL, query: "mohács" }).map((c) => c.id)).toEqual(["410899898"]);
  });

  test("a region keeps charts whose box touches it, and never hides charts with no box", () => {
    const boxes = [{ min_lon: -122.5, min_lat: 47.5, max_lon: -122.2, max_lat: 47.7 }];
    expect(filterCharts(charts, { ...ALL, boxes }).map((c) => c.id)).toEqual([
      "US5WA17M",
      "410899898",
      "US5WA99M",
    ]);
  });

  test("band, installed and updates filters", () => {
    expect(filterCharts(charts, { ...ALL, band: "3" }).map((c) => c.id)).toEqual(["US3WA01M"]);
    expect(filterCharts(charts, { ...ALL, show: "installed" }).map((c) => c.id)).toEqual(["US5WA99M"]);
    expect(filterCharts(charts, { ...ALL, show: "updates" }).map((c) => c.id)).toEqual(["US5WA99M"]);
  });
});

describe("selectionSummary", () => {
  test("counts what would be downloaded and its size", () => {
    const charts = [chart("A", { size: 300_000 }), chart("B", { size: 200_000 })];
    const s = selectionSummary(charts, new Set(["A", "B"]));
    expect(s.download).toBe(2);
    expect(s.bytes).toBe(500_000);
    expect(s.label).toBe("2 charts to download, 500 kB");
    expect(s.needsConfirm).toBe(false);
  });

  test("installed current charts are not downloaded again, but can be removed", () => {
    const charts = [chart("A", { installed: { version: "1.0", date: "" } })];
    const s = selectionSummary(charts, new Set(["A"]));
    expect(s.download).toBe(0);
    expect(s.removable).toBe(1);
    expect(s.label).toMatch(/up to date/);
  });

  test("updates are downloaded; withdrawn charts never", () => {
    const charts = [
      chart("A", { installed: { version: "1.0", date: "" }, update_available: true }),
      chart("W", { withdrawn: true }),
    ];
    expect(selectionSummary(charts, new Set(["A", "W"])).download).toBe(1);
  });

  test("unknown sizes are said, not counted as zero silently", () => {
    const charts = [chart("A", { size: null }), chart("B", { size: 1000 })];
    expect(selectionSummary(charts, new Set(["A", "B"])).label).toMatch(/1 of unknown size/);
    expect(selectionSummary(charts, new Set(["A"])).label).toMatch(/size not stated/);
  });

  test("over a gigabyte asks first; nothing is capped", () => {
    const many = ["A", "B", "C", "D"].map((id) => chart(id, { size: 10 }));
    expect(selectionSummary(many, new Set(["A", "B", "C", "D"])).download).toBe(4);
    const big = [chart("A", { size: 2_000_000_000 })];
    expect(selectionSummary(big, new Set(["A"])).needsConfirm).toBe(true);
  });

  test("a chart installed from another provider is not downloaded again", () => {
    const charts = [chart("A", { installed_from: "NOAA" })];
    expect(selectionSummary(charts, new Set(["A"])).download).toBe(0);
  });
});

describe("selectable", () => {
  test("not withdrawn, not installed from another provider", () => {
    expect(selectable(chart("A"))).toBe(true);
    expect(selectable(chart("A", { withdrawn: true }))).toBe(false);
    expect(selectable(chart("A", { installed_from: "NOAA" }))).toBe(false);
  });
});

describe("chartBadge", () => {
  test("withdrawn beats update beats installed", () => {
    expect(chartBadge(chart("A", { withdrawn: true })).tone).toBe("alarm");
    expect(chartBadge(chart("A", { installed: { version: "1", date: "" }, update_available: true })).text).toBe(
      "Update",
    );
    expect(chartBadge(chart("A", { installed: { version: "1", date: "" } })).text).toBe("Installed");
    expect(chartBadge(chart("A")).text).toBe("");
    expect(chartBadge(chart("A", { installed_from: "NOAA" })).text).toBe("Installed (from NOAA)");
  });
});

describe("encUpdatesSummary", () => {
  test("nothing before any check — no 'up to date' that was never checked", () => {
    expect(encUpdatesSummary(undefined, "now")).toBe("");
    expect(encUpdatesSummary({ checked_at: null, error: "", available: [], withdrawn: [] }, "now")).toBe("");
  });
  test("an error is never called current", () => {
    expect(
      encUpdatesSummary({ checked_at: 1, error: "cannot fetch", available: [], withdrawn: [] }, "checked now"),
    ).toMatch(/could not check/);
  });
  test("names what is available and what was withdrawn", () => {
    const line = encUpdatesSummary(
      { checked_at: 1, error: "", available: ["NOAA (3 charts)"], withdrawn: ["US5XX01M"] },
      "checked now",
    );
    expect(line).toContain("NOAA (3 charts)");
    expect(line).toContain("1 withdrawn");
  });
});

describe("groupBySection / encSize", () => {
  test("sections keep catalogue order", () => {
    const cat = (id: string, section: string) => ({ id, section }) as EncCatalog;
    const groups = groupBySection([cat("a", "S1"), cat("b", "S2"), cat("c", "S1")]);
    expect(groups.map(([s, cs]) => [s, cs.map((c) => c.id)])).toEqual([
      ["S1", ["a", "c"]],
      ["S2", ["b"]],
    ]);
  });
  test("sizes", () => {
    expect(encSize(0)).toBe("");
    expect(encSize(7912)).toBe("8 kB");
    expect(encSize(63_000_000)).toBe("63 MB");
    expect(encSize(1_500_000_000)).toBe("1.5 GB");
  });
});
