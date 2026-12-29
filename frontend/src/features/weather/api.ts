// The server calls behind the weather view: the areas and what is on disk for
// them (/weather/areas), and declaring, downloading and deleting one, which
// are plain dataset calls (/datasets).

import { decodeForecast, type Forecast, type ForecastGrid } from "./packed";

const API = `${typeof location !== "undefined" ? location.origin : ""}/api`;

/** What can be downloaded besides wind and gusts. */
export type Extra = "waves" | "rain" | "visibility" | "temperature" | "pressure" | "currents";
export type Detail = "9km" | "25km";
/** west, south, east, north; west > east crosses the date line. */
export type Box = [number, number, number, number];

export interface Area {
  id: string;
  name: string;
  bbox: Box;
  detail: Detail;
  extras: Extra[];
  schedule: string;
  ttl_s: number | null;
  /** What is downloaded, or `null` before the first download. */
  forecast: {
    model: string;
    run: string;
    wave_run: string | null;
    times: number[];
    grid: ForecastGrid;
    attribution: string;
    bytes: number;
  } | null;
}

/** A download's state, from `GET /datasets`. */
export interface AreaJob {
  baking: boolean;
  error: string;
  /** 0–1. */
  progress: number;
}

export interface Estimate {
  bytes: number | null;
  error: string | null;
}

export interface NewArea {
  name: string;
  bbox: Box;
  detail: Detail;
  extras: Extra[];
  /** Fetch each new forecast by itself. */
  auto: boolean;
}

/** An automatic area looks this often; without a new run that costs one tiny
 * request, and it catches a new one within the hour. */
const CHECK_EVERY_S = 3600;

async function call(path: string, init?: RequestInit): Promise<Response> {
  const res = await fetch(`${API}${path}`, init);
  if (res.ok) return res;
  const body = (await res.json().catch(() => null)) as { detail?: unknown } | null;
  throw new Error(typeof body?.detail === "string" ? body.detail : `the server answered ${res.status}`);
}

export async function fetchAreas(): Promise<Area[]> {
  return ((await (await call("/weather/areas", { cache: "no-store" })).json()) as { areas: Area[] }).areas;
}

export async function fetchJobs(): Promise<Map<string, AreaJob>> {
  const body = (await (await call("/datasets", { cache: "no-store" })).json()) as {
    datasets: {
      id: string;
      provider: string;
      status: string;
      progress: { current: number; total: number; error: string } | null;
    }[];
  };
  return new Map(
    body.datasets
      .filter((d) => d.provider === "weather")
      .map((d) => [
        d.id,
        {
          baking: d.status === "baking",
          error: d.status === "error" ? (d.progress?.error ?? "") : "",
          progress: d.progress && d.progress.total > 0 ? d.progress.current / d.progress.total : 0,
        },
      ]),
  );
}

export async function fetchEstimate(box: Box, extras: readonly Extra[]): Promise<Record<Detail, Estimate>> {
  const [west, south, east, north] = box.map((v) => v.toFixed(3));
  const q = new URLSearchParams({ west: west!, south: south!, east: east!, north: north!, extras: extras.join() });
  return (await call(`/weather/areas/estimate?${q}`)).json() as Promise<Record<Detail, Estimate>>;
}

/** The packed forecast; the browser asks with the last ETag, so an unchanged
 * one is not sent again. */
export async function fetchForecast(id: string): Promise<Forecast> {
  return decodeForecast(await (await call(`/weather/areas/${encodeURIComponent(id)}/forecast`)).arrayBuffer());
}

export async function saveArea(id: string, area: NewArea): Promise<void> {
  await call(`/datasets/${encodeURIComponent(id)}`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      provider: "weather",
      implementation: "area",
      name: area.name,
      mode: "bake",
      schedule: area.auto ? "ttl" : "manual",
      ttl_s: area.auto ? CHECK_EVERY_S : null,
      params: { bbox: area.bbox, detail: area.detail, extras: area.extras },
    }),
  });
}

export const startDownload = (id: string): Promise<Response> =>
  call(`/datasets/${encodeURIComponent(id)}/ingest`, { method: "POST" });

export const deleteArea = (id: string): Promise<Response> =>
  call(`/datasets/${encodeURIComponent(id)}`, { method: "DELETE" });
