// The packed forecast file (docs/weather/weather-areas.md): decoding, and reading it
// at any place and time. Pure — no map, no DOM.

export interface ForecastGrid {
  west: number;
  south: number;
  dlon: number;
  dlat: number;
  nx: number;
  ny: number;
}

export interface Plane {
  /** `[time][row][column]`, row 0 = south. */
  data: Uint8Array;
  scale: number;
  offset: number;
}

export interface Forecast {
  model: string;
  /** Start of the model run, ISO UTC. */
  run: string;
  attribution: string;
  /** Valid times, unix seconds, ascending. */
  times: number[];
  grid: ForecastGrid;
  nodata: number;
  planes: Map<string, Plane>;
}

const PREFIX = 12;

export function decodeForecast(buffer: ArrayBuffer): Forecast {
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);
  const magic = buffer.byteLength >= PREFIX ? String.fromCharCode(...bytes.subarray(0, 4)) : "";
  if (magic !== "MVWX" || view.getUint16(4, true) !== 1) throw new Error("not a forecast file");
  const headerLength = view.getUint32(8, true);
  const header = JSON.parse(new TextDecoder().decode(bytes.subarray(PREFIX, PREFIX + headerLength)));
  const { nx, ny } = header.grid as ForecastGrid;
  const layer = nx * ny;
  const size = layer * header.times.length;
  const planes = new Map<string, Plane>();
  for (const v of header.variables as { name: string; at: number; scale: number; offset: number }[]) {
    const at = PREFIX + headerLength + v.at;
    if (at + size > bytes.length) throw new Error("the forecast file is cut short");
    // Stored as differences from the hour before; a Uint8Array wraps by itself.
    const data = bytes.slice(at, at + size);
    for (let i = layer; i < size; i++) data[i] = data[i]! + data[i - layer]!;
    planes.set(v.name, { data, scale: v.scale, offset: v.offset });
  }
  return {
    model: header.model,
    run: header.run,
    attribution: header.attribution,
    times: header.times,
    grid: header.grid,
    nodata: header.nodata,
    planes,
  };
}

/** The two steps around `time` and how far between them it is, 0–1. `null`
 * outside the forecast. */
export function stepAt(times: readonly number[], time: number): { i: number; j: number; f: number } | null {
  const last = times.length - 1;
  if (last < 0 || time < times[0]! || time > times[last]!) return null;
  let lo = 0;
  let hi = last;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (times[mid]! <= time) lo = mid;
    else hi = mid;
  }
  if (lo === hi) return { i: lo, j: lo, f: 0 };
  return { i: lo, j: hi, f: (time - times[lo]!) / (times[hi]! - times[lo]!) };
}

/** Longitude moved into the grid's own range (it may cross the date line). */
function gridLng(grid: ForecastGrid, lng: number): number {
  return grid.west + ((((lng - grid.west) % 360) + 360) % 360);
}

/** Bilinear in space, linear in time. Missing corners drop out; `null` when
 * most of the weight is missing. `angle` blends bearings as vectors. */
export function sample(
  fc: Forecast,
  name: string,
  lng: number,
  lat: number,
  time: number,
  angle = false,
): number | null {
  const plane = fc.planes.get(name);
  const step = stepAt(fc.times, time);
  if (!plane || !step) return null;
  const g = fc.grid;
  const x = (gridLng(g, lng) - g.west) / g.dlon;
  const y = (lat - g.south) / g.dlat;
  if (x < 0 || y < 0 || x > g.nx - 1 || y > g.ny - 1) return null;
  const x0 = Math.min(Math.floor(x), g.nx - 2);
  const y0 = Math.min(Math.floor(y), g.ny - 2);
  const fx = x - x0;
  const fy = y - y0;
  let a = 0;
  let b = 0;
  let weight = 0;
  for (const [t, wt] of [[step.i, 1 - step.f], [step.j, step.f]] as const) {
    if (wt === 0) continue;
    for (let k = 0; k < 4; k++) {
      const w = wt * (k & 1 ? fx : 1 - fx) * (k & 2 ? fy : 1 - fy);
      if (w === 0) continue;
      const q = plane.data[(t * g.ny + y0 + (k >> 1)) * g.nx + x0 + (k & 1)]!;
      if (q === fc.nodata) continue;
      const v = q * plane.scale + plane.offset;
      if (angle) {
        a += w * Math.sin((v * Math.PI) / 180);
        b += w * Math.cos((v * Math.PI) / 180);
      } else a += w * v;
      weight += w;
    }
  }
  if (weight < 0.5) return null;
  return angle ? ((Math.atan2(a, b) * 180) / Math.PI + 360) % 360 : a / weight;
}

export interface PointForecast {
  /** m/s. */
  wind: number;
  /** Degrees the wind comes FROM. */
  from: number;
  gust: number | null;
  /** Metres, seconds, degrees FROM. */
  waveHeight: number | null;
  wavePeriod: number | null;
  waveFrom: number | null;
  /** mm/h, km, °C, hPa. */
  rain: number | null;
  visibility: number | null;
  temperature: number | null;
  pressure: number | null;
}

/** Everything known at a place and time, or `null` off the forecast. */
export function pointForecast(fc: Forecast, lng: number, lat: number, time: number): PointForecast | null {
  const u = sample(fc, "wind_u", lng, lat, time);
  const v = sample(fc, "wind_v", lng, lat, time);
  if (u === null || v === null) return null;
  const wind = Math.hypot(u, v);
  const gust = sample(fc, "gust", lng, lat, time);
  return {
    wind,
    from: ((Math.atan2(-u, -v) * 180) / Math.PI + 360) % 360,
    gust: gust === null ? null : Math.max(gust, wind),
    waveHeight: sample(fc, "wave_height", lng, lat, time),
    wavePeriod: sample(fc, "wave_period", lng, lat, time),
    waveFrom: sample(fc, "wave_direction", lng, lat, time, true),
    rain: sample(fc, "rain", lng, lat, time),
    visibility: sample(fc, "visibility", lng, lat, time),
    temperature: sample(fc, "temperature", lng, lat, time),
    pressure: sample(fc, "pressure", lng, lat, time),
  };
}

/** `[west, south, east, north]`; east may pass 180. */
export function forecastBounds(g: ForecastGrid): [number, number, number, number] {
  return [g.west, g.south, g.west + (g.nx - 1) * g.dlon, g.south + (g.ny - 1) * g.dlat];
}
