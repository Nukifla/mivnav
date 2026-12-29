// The boat's speeds under sail as the server keeps them, and their drawing.

import type { components } from "../../api.generated";

type Wire = components["schemas"];
export type Polar = Wire["Polar"];
export type PolarInUse = Wire["PolarResponse"];

const URL_ = "/api/routing/polar";

async function ask(init?: RequestInit): Promise<PolarInUse> {
  const res = await fetch(URL_, init);
  if (res.ok) return (await res.json()) as PolarInUse;
  const body = (await res.json().catch(() => null)) as { detail?: unknown } | null;
  throw new Error(typeof body?.detail === "string" ? body.detail : `the server answered ${res.status}`);
}

export const polarInUse = (): Promise<PolarInUse> => ask();
export const forgetPolar = (): Promise<PolarInUse> => ask({ method: "DELETE" });
export const usePolarFile = async (file: File): Promise<PolarInUse> =>
  ask({
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: nameOf(file.name), text: await file.text() }),
  });

/** A file's name as the polar's: `my-boat.pol` → `my-boat`. */
export const nameOf = (file: string): string => file.replace(/\.[a-z0-9]{1,4}$/i, "").trim().slice(0, 80) || "Polar";

/** Winds worth drawing: a few well apart, of those the polar has. */
export function windsToDraw(winds: readonly number[]): number[] {
  const near = [6, 10, 15, 20].map((w) => winds.reduce((a, b) => (Math.abs(b - w) < Math.abs(a - w) ? b : a)));
  return [...new Set(near)];
}

/** One wind's curve on a half circle about (0, 0), the bow up, `pxPerKn`. Close
 * to the wind, where the boat does not sail, it is left out. */
export function curve(p: Polar, wind: number, pxPerKn: number): { x: number; y: number }[] {
  const speeds = p.speeds_kn[p.winds_kn.indexOf(wind)]!;
  const out: { x: number; y: number }[] = [];
  p.angles.forEach((a, i) => {
    if (speeds[i]! < 0.5) return;
    const r = (a * Math.PI) / 180;
    out.push({ x: speeds[i]! * pxPerKn * Math.sin(r), y: -speeds[i]! * pxPerKn * Math.cos(r) });
  });
  return out;
}

export const fastest = (p: Polar): number => Math.max(...p.speeds_kn.flat());
