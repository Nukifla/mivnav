import { describe, expect, test } from "bun:test";
import { createRoot, createSignal } from "solid-js";
import { DEFAULT_SETTINGS } from "../../core/style/settings";
import { createWeatherView, type WeatherDeps } from ".";
import type { Area } from "./api";
import { windTexture } from "./field";
import { fieldById, FIELDS, fieldsOf, onScale, rampOf } from "./fields";
import { ageLabel, megabytes } from "./ForecastSheet";
import { contour, linesAt } from "./lines";
import { frameRect } from "./map";
import { coverage, createForecastModel, pickArea, timeRange } from "./model";
import { decodeForecast, forecastBounds, pointForecast, sample, stepAt, type Forecast, type PointForecast } from "./packed";
import { readingOf } from "./reading";
import { midnights } from "./TimeSlider";

const HOUR = 3600;
const T0 = 1_800_000_000;

/** A file as the server writes it: 3×2 points, 3 hours, 0.5 m/s a step. */
function file(over: { west?: number; planes?: Record<string, number[][]>; magic?: string; cut?: number } = {}): ArrayBuffer {
  const planes = over.planes ?? {
    wind_u: [[100, 100, 100, 100, 100, 100], [110, 110, 110, 110, 110, 110], [90, 90, 90, 90, 90, 255]],
    wind_v: [[100, 100, 100, 100, 100, 100], [100, 100, 100, 100, 100, 100], [100, 100, 100, 100, 100, 255]],
  };
  let at = 0;
  const variables = Object.entries(planes).map(([name]) => {
    const v = { name, at, scale: name === "wave_direction" ? 2 : 0.5, offset: name === "wave_direction" ? 0 : -50 };
    at += 18;
    return v;
  });
  const header = new TextEncoder().encode(
    JSON.stringify({
      model: "m", run: "2027-01-15T06:00:00Z", attribution: "a",
      times: [T0, T0 + HOUR, T0 + 2 * HOUR],
      grid: { west: over.west ?? 10, south: 55, dlon: 0.5, dlat: 0.25, nx: 3, ny: 2 },
      nodata: 255, variables,
    }),
  );
  const out = new Uint8Array(12 + header.length + at);
  out.set(new TextEncoder().encode(over.magic ?? "MVWX"));
  const dv = new DataView(out.buffer);
  dv.setUint16(4, 1, true);
  dv.setUint32(8, header.length, true);
  out.set(header, 12);
  Object.values(planes).forEach((steps, p) => {
    steps.forEach((row, t) =>
      row.forEach((v, i) => {
        out[12 + header.length + p * 18 + t * 6 + i] = (v - (t ? steps[t - 1]![i]! : 0)) & 255;
      }),
    );
  });
  return out.buffer.slice(0, out.length - (over.cut ?? 0));
}

describe("the packed file", () => {
  test("decodes hour differences back to values", () => {
    const fc = decodeForecast(file());
    expect(sample(fc, "wind_u", 10.5, 55.1, T0)).toBeCloseTo(0);
    expect(sample(fc, "wind_u", 10.2, 55.1, T0 + HOUR)).toBeCloseTo(5);
    expect(sample(fc, "wind_u", 10.2, 55.1, T0 + HOUR / 2)).toBeCloseTo(2.5);
  });
  test("refuses anything else, and a cut-off file", () => {
    expect(() => decodeForecast(file({ magic: "NOPE" }))).toThrow("not a forecast file");
    expect(() => decodeForecast(new ArrayBuffer(3))).toThrow("not a forecast file");
    expect(() => decodeForecast(file({ cut: 1 }))).toThrow("cut short");
  });
  test("steps: ends included, outside is null", () => {
    expect(stepAt([0, 10, 30], 30)).toEqual({ i: 1, j: 2, f: 1 });
    expect(stepAt([0, 10, 30], 20)).toEqual({ i: 1, j: 2, f: 0.5 });
    expect(stepAt([0, 10, 30], 31)).toBeNull();
    expect(stepAt([], 0)).toBeNull();
  });
  test("reads a point: from-direction, no gusts, null outside", () => {
    const fc = decodeForecast(file());
    const p = pointForecast(fc, 10.2, 55.1, T0 + HOUR)!;
    expect(p.wind).toBeCloseTo(5);
    expect(p.from).toBeCloseTo(270);
    expect(p.gust).toBeNull();
    expect(pointForecast(fc, 11.01, 55.1, T0)).toBeNull();
    expect(pointForecast(fc, 11, 55.25, T0 + 2 * HOUR)).toBeNull();
  });
  test("crosses the date line, and blends bearings through north", () => {
    const wd = [[175, 175, 175, 5, 5, 5], [175, 175, 175, 5, 5, 5], [175, 175, 175, 5, 5, 5]];
    const fc = decodeForecast(file({ west: 179.5, planes: { wave_direction: wd } }));
    const north = sample(fc, "wave_direction", -179.7, 55.125, T0, true)!;
    expect(Math.min(north, 360 - north)).toBeLessThan(0.01);
    expect(forecastBounds(fc.grid)).toEqual([179.5, 55, 180.5, 55.25]);
  });
});

describe("the wind texture", () => {
  test("blends in time and stops at the area's edge", () => {
    const tex = windTexture(decodeForecast(file()), T0 + HOUR / 2, fieldById("wind"))!;
    expect([tex.cols, tex.rows]).toEqual([5, 4]);
    const px = (row: number, col: number) => [...tex.data.slice((row * 5 + col) * 4, (row * 5 + col) * 4 + 4)];
    const u = (px(1, 1)[0]! / 255 - 0.5) * 2 * tex.encodeMax;
    expect(Math.abs(u - 2.5)).toBeLessThan(tex.encodeMax / 255 + 1e-9);
    expect(px(1, 1)[3]).toBe(255);
    expect(px(0, 1)[3]).toBe(0);
    expect(px(1, 4)[3]).toBe(0);
    expect(tex.bounds).toEqual([9.25, 54.625, 11.75, 55.625]);
  });
  test("a missing point is not drawn; nothing past the end", () => {
    const fc = decodeForecast(file());
    const tex = windTexture(fc, T0 + 1.6 * HOUR, fieldById("wind"))!;
    expect(tex.data[(2 * 5 + 3) * 4 + 3]).toBe(0);
    expect(windTexture(fc, T0 + 3 * HOUR, fieldById("wind"))).toBeNull();
  });
});

const area = (id: string, bbox: [number, number, number, number], step: number, ready = true): Area => ({
  id, name: id, bbox, detail: "9km", extras: [], schedule: "ttl", ttl_s: 3600,
  forecast: ready
    ? {
        model: "m", run: "r", wave_run: null, times: [], attribution: "", bytes: 1,
        grid: {
          west: bbox[0], south: bbox[1], dlon: step, dlat: step,
          nx: Math.round((bbox[2] - bbox[0]) / step) + 1, ny: Math.round((bbox[3] - bbox[1]) / step) + 1,
        },
      }
    : null,
});

describe("which area is shown", () => {
  const sea = area("sea", [0, 50, 20, 60], 0.25);
  const fine = area("fine", [9, 54, 13, 58], 0.1);
  test("the finest that fills the view; the wider one when zoomed out", () => {
    expect(pickArea([sea, fine], [10, 55, 11, 56])?.id).toBe("fine");
    expect(pickArea([sea, fine], [0, 50, 20, 60])?.id).toBe("sea");
  });
  test("nothing elsewhere, nor before the download", () => {
    expect(pickArea([sea], [100, 0, 110, 10])).toBeNull();
    expect(pickArea([area("new", [0, 50, 20, 60], 0.25, false)], [1, 51, 2, 52])).toBeNull();
  });
  test("a view across the date line", () => {
    expect(coverage(area("fiji", [175, -20, 185, -10], 0.25), [178, -18, -178, -12])).toBeCloseTo(1);
  });
});

test("time runs from this hour to the end, and not at all once it is past", () => {
  expect(timeRange([0, 10 * HOUR], 2.5 * HOUR)).toEqual([2 * HOUR, 10 * HOUR]);
  expect(timeRange([5 * HOUR, 10 * HOUR], HOUR)).toEqual([5 * HOUR, 10 * HOUR]);
  expect(timeRange([0, 10 * HOUR], 11 * HOUR)).toBeNull();
});

test("local midnights split the slider", () => {
  const d = new Date(2027, 0, 15, 18).getTime() / 1000;
  expect(midnights(d, d + 31 * HOUR).map((t) => new Date(t * 1000).getHours())).toEqual([0, 0]);
});

test("every field has the ramp size the shader is built for, rising 0 to 1", () => {
  for (const f of FIELDS) {
    const at = rampOf(f, false).map((s) => s.at);
    expect(at.length).toBe(8);
    expect([at[0], at[7]]).toEqual([0, 1]);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  }
  expect(onScale(fieldById("pressure"), 1005)).toBeCloseTo(0.5);
  expect(fieldById("nonsense").id).toBe("wind");
});

test("waves: streaks go where the waves go, land gets its neighbours' colour but nothing drawn", () => {
  const flat = (row: number[]) => [row, row, row];
  const fc = decodeForecast(
    file({ planes: { wave_height: flat([104, 104, 255, 104, 104, 255]), wave_direction: flat([45, 45, 255, 45, 45, 255]) } }),
  );
  expect(fieldsOf(fc).map((f) => f.id)).toEqual(["waves"]);
  const tex = windTexture(fc, T0, fieldById("waves"))!;
  const px = (col: number) => [...tex.data.slice((5 + col) * 4, (5 + col) * 4 + 4)];
  expect(px(1)[0]).toBeLessThan(127); // from the east (90°): going west
  expect(Math.abs(px(1)[1]! - 127.5)).toBeLessThan(1);
  expect(px(1)[2]).toBe(Math.round((2 / 6) * 255));
  expect(px(3)).toEqual([...px(1).slice(0, 3), 0]);
  expect(windTexture(fc, T0, fieldById("rain"))).toBeNull();
});

test("the picked value comes first, the wind or the waves beside it", () => {
  const p: PointForecast = {
    wind: 14, from: 270, gust: 18, waveHeight: 1.7, wavePeriod: 4, waveFrom: 280,
    rain: 0.4, visibility: null, temperature: 7, pressure: 997,
  };
  const say = (id: string, over = {}) => readingOf({ ...p, ...over }, fieldById(id), "ms");
  expect(say("wind")).toEqual({
    value: "14 m/s", toward: 450, note: "Wind W, gusts 18 m/s", side: { value: "1.7 m", note: "Waves W, 4 s" },
  });
  expect(say("gust").value).toBe("18 m/s");
  expect(say("gust", { gust: null }).value).toBeNull();
  expect(say("waves")).toMatchObject({ value: "1.7 m", toward: 460, side: { value: "14 m/s", note: "Wind W" } });
  expect(say("rain")).toMatchObject({ value: "0.4 mm/h", toward: null, note: "Rain" });
  expect(say("visibility").value).toBeNull();
  expect(say("wind", { waveHeight: null }).side).toBeNull();
});

test("contours: a straight one, a ring, and the value along them", () => {
  const cols = 9;
  const slope = Float32Array.from({ length: 81 }, (_, k) => k % cols);
  const [line, ...rest] = contour(slope, cols, 9, 2.5);
  expect(rest).toEqual([]);
  expect(line!.length).toBe(9);
  expect(line!.every(([x]) => x === 2.5)).toBe(true);
  const hill = Float32Array.from({ length: 81 }, (_, k) => -Math.hypot((k % cols) - 4, Math.floor(k / cols) - 4));
  const [ring] = contour(hill, cols, 9, -2.5);
  expect(ring![0]).toEqual(ring!.at(-1)!);
  for (const [x, y] of ring!) expect(Math.abs(Math.hypot(x - 4, y - 4) - 2.5)).toBeLessThan(0.15);
});

test("isobars and the low in the middle of them", () => {
  const nx = 41;
  const data = Uint8Array.from({ length: nx * nx }, (_, k) =>
    Math.round(Math.hypot((k % nx) - 20, Math.floor(k / nx) - 20) * 8),
  );
  const fc: Forecast = {
    model: "m", run: "r", attribution: "", times: [T0], nodata: 255,
    grid: { west: 0, south: 50, dlon: 0.25, dlat: 0.25, nx, ny: nx },
    planes: new Map([["pressure", { data, scale: 0.1, offset: 980 }]]),
  };
  const got = linesAt(fc, "pressure", T0, { every: 2, main: 4, extremes: true }).features;
  expect(got.filter((f) => f.geometry.type === "Point").map((f) => f.properties!.extreme)).toEqual(["L"]);
  const values = new Set(got.filter((f) => f.geometry.type === "LineString").map((f) => f.properties!.value));
  expect([...values].slice(0, 3)).toEqual([982, 984, 986]);
  expect(got.find((f) => f.properties!.value === 984)!.properties!.main).toBe(true);
  expect(got.find((f) => f.properties!.value === 986)!.properties!.main).toBe(false);
  const shallow = data.map((v) => Math.round(v / 20));
  fc.planes.set("pressure", { data: shallow, scale: 0.1, offset: 980 });
  const bump = linesAt(fc, "pressure", T0, { every: 2, main: 4, extremes: true }).features;
  expect(bump.filter((f) => f.geometry.type === "Point")).toEqual([]);
});

test("setting up reads no mode yet: the app has none at that point", () => {
  createRoot((dispose) => {
    const deps = {
      settings: () => DEFAULT_SETTINGS,
      setSettings: () => {},
      modes: {
        active: () => {
          throw new Error("read too early");
        },
      },
    } as unknown as WeatherDeps;
    try {
      expect(createWeatherView(deps).features).toHaveLength(1);
    } finally {
      dispose();
    }
  });
});

test("labels", () => {
  expect(megabytes(40_000)).toBe("under 0.1 MB");
  expect(megabytes(930_000)).toBe("0.9 MB");
  expect(megabytes(14_200_000)).toBe("14 MB");
  expect(ageLabel("2027-01-15T00:00:00Z", Date.parse("2027-01-15T07:10:00Z"))).toBe("7 h ago");
  expect(ageLabel("2027-01-12T00:00:00Z", Date.parse("2027-01-15T07:10:00Z"))).toBe("3 days ago");
});

test("the frame keeps clear of the sheet", () => {
  const r = frameRect({ width: 400, height: 800 }, { top: 0, right: 0, bottom: 300, left: 0 });
  expect(r.top + r.height).toBeLessThanOrEqual(500);
  expect(r.left + r.width).toBeLessThanOrEqual(400);
});

test("a tap reads the chart, except while an area is being added", () => {
  createRoot((dispose) => {
    const { model, mode } = createForecastModel({ wanted: () => false, picked: () => "wind", setPicked: () => {} });
    const tap = { lngLat: { lng: 1, lat: 2 } } as Parameters<NonNullable<typeof mode.onClick>>[0];
    mode.onClick!(tap);
    expect(model.at()).toEqual({ lng: 1, lat: 2 });
    model.startAdding();
    mode.onClick!(tap);
    expect(model.at()).toBeNull();
    mode.leave!();
    expect(model.draft()).toBeNull();
    dispose();
  });
});

test("asked for from outside: that moment, and nothing beyond the forecast or not in it", async () => {
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: string) =>
    url.endsWith("/forecast")
      ? new Response(file())
      : Response.json(url.endsWith("/areas") ? { areas: [area("a", [0, 0, 2, 2], 1)] } : { datasets: [] })) as unknown as typeof fetch;
  try {
    await createRoot(async (dispose) => {
      const [asked, setAsked] = createSignal<number | null>(null);
      const [picked, setPicked] = createSignal<"wind" | "gust">("wind");
      const { model } = createForecastModel({ wanted: () => true, picked, setPicked: () => {}, asked });
      while (!model.forecast()) await new Promise((r) => setTimeout(r, 5));
      const end = model.forecast()!.times.at(-1)!;
      expect(model.missing()).toBe(false);
      setAsked(end);
      expect([model.time(), model.missing()]).toEqual([end, false]);
      setAsked(end + HOUR);
      expect(model.missing()).toBe(true);
      setAsked(end);
      setPicked("gust");
      expect(model.missing()).toBe(!model.forecast()!.planes.has("gust"));
      dispose();
    });
  } finally {
    globalThis.fetch = real;
  }
});
