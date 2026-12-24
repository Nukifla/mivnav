// How another boat goes by, seen from ours. No DOM.

const NM_PER_DEG = 60;
const RAD = Math.PI / 180;

export interface Moving {
  lat: number;
  lng: number;
  cogDeg: number;
  sogMs: number;
}
export interface Passing {
  /** Where it is when closest, and which way it goes past us: nautical miles
   * and any length, `x` to starboard, `y` ahead. */
  at: readonly [number, number];
  way: readonly [number, number];
  says: string;
}

/** Null when neither moves against the other. `bowDeg`: which way is ahead. */
export function passing(own: Moving, it: Moving, bowDeg: number): Passing | null {
  const dLng = ((((it.lng - own.lng + 180) % 360) + 360) % 360) - 180;
  const east = dLng * NM_PER_DEG * Math.cos(((own.lat + it.lat) / 2) * RAD);
  const north = (it.lat - own.lat) * NM_PER_DEG;
  const ve = it.sogMs * Math.sin(it.cogDeg * RAD) - own.sogMs * Math.sin(own.cogDeg * RAD);
  const vn = it.sogMs * Math.cos(it.cogDeg * RAD) - own.sogMs * Math.cos(own.cogDeg * RAD);
  const v2 = ve * ve + vn * vn;
  if (v2 < 0.01) return null;
  const turn = (e: number, n: number): [number, number] => {
    const [s, c] = [Math.sin(bowDeg * RAD), Math.cos(bowDeg * RAD)];
    return [e * c - n * s, e * s + n * c];
  };
  const p = turn(east, north);
  const v = turn(ve, vn);
  const t = -(p[0] * v[0] + p[1] * v[1]) / v2;
  const at: [number, number] = [p[0] + v[0] * t, p[1] + v[1] * t];
  // It passes ahead or behind where it crosses the line of our keel, still to
  // come. One that never does, or far off, goes along a side.
  const cross = Math.abs(v[0]) > 1e-9 ? -p[0] / v[0] : -1;
  const y = p[1] + v[1] * cross;
  const beam = Math.abs(at[0]) > Math.abs(at[1]) * 2;
  const says = cross > 0 && !beam ? (y > 0 ? "Passes ahead of you" : "Passes behind you") : `Passes on your ${at[0] < 0 ? "port" : "starboard"} side`;
  return { at, way: v, says };
}
