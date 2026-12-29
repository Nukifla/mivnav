// The texture the particle layer reads (./windGpu.ts), straight from a packed
// forecast blended to one moment: which way the streaks move (red, green), the
// shown value on its colour scale (blue), and where there is a forecast at all
// (alpha). It covers the whole area, so a pan needs nothing new and a time step
// is one small upload.

import { WIND_ENCODE_MAX, type WindTexture } from "./windGpu";
import { onScale, type FieldDef } from "./fields";
import { stepAt, type Forecast, type Plane } from "./packed";

/** A one-texel rim marked "no data" (it repeats the edge, so blending into it
 * bends nothing): the texture clamps at its edge, and without the rim the wind
 * would run on past the area. */
const RIM = 1;

const encode = (v: number): number =>
  Math.max(0, Math.min(255, Math.round((v / (2 * WIND_ENCODE_MAX) + 0.5) * 255)));

/** How fast the streaks run for waves, in the wind's m/s. */
const waveSpeed = (height: number): number => 3 + 2.5 * Math.min(height, 4);

export function windTexture(fc: Forecast, time: number, field: FieldDef): WindTexture | null {
  const step = stepAt(fc.times, time);
  if (!step) return null;
  const { nx, ny, west, south, dlon, dlat } = fc.grid;
  const n = nx * ny;
  const a = step.i * n;
  const b = step.j * n;
  const f = step.f;
  const plane = (name: string): Plane | null => fc.planes.get(name) ?? null;
  /** NaN where most of the weight is missing, as `sample` in ./packed.ts. */
  const at = (p: Plane, k: number, table?: Float32Array): number => {
    const qa = p.data[a + k]!;
    const qb = p.data[b + k]!;
    const value = (q: number) => (table ? table[q]! : q * p.scale + p.offset);
    if (qa === fc.nodata) return qb === fc.nodata || f < 0.5 ? NaN : value(qb);
    if (qb === fc.nodata) return f > 0.5 ? NaN : value(qa);
    return value(qa) * (1 - f) + value(qb) * f;
  };

  const u = plane("wind_u");
  const v = plane("wind_v");
  const shown = plane(field.plane);
  const from = plane("wave_direction");
  if (!shown || (field.motion === "waves" ? !from : field.motion === "wind" && (!u || !v))) return null;
  // Bearings blend as vectors, and point where the waves go, not come from.
  const table = (fn: (rad: number) => number) =>
    Float32Array.from({ length: 256 }, (_, q) => -fn(((q * from!.scale + from!.offset) * Math.PI) / 180));
  const east = field.motion === "waves" ? table(Math.sin) : undefined;
  const north = field.motion === "waves" ? table(Math.cos) : undefined;

  const cells = new Uint8Array(n * 4);
  let gaps = false;
  for (let k = 0; k < n; k++) {
    let x: number;
    let y: number;
    let value: number;
    if (field.motion === "waves") {
      value = at(shown, k);
      x = at(from!, k, east) * waveSpeed(value);
      y = at(from!, k, north) * waveSpeed(value);
    } else if (field.motion === "none") {
      x = y = 0;
      value = at(shown, k);
    } else {
      x = at(u!, k);
      y = at(v!, k);
      value = field.id === "wind" ? Math.hypot(x, y) : at(shown, k);
    }
    if (Number.isNaN(x + y + value)) {
      gaps = true;
      continue;
    }
    cells[k * 4] = encode(x);
    cells[k * 4 + 1] = encode(y);
    cells[k * 4 + 2] = Math.round(onScale(field, value) * 255);
    cells[k * 4 + 3] = 255;
  }
  if (gaps) bleed(cells, nx, ny);

  const cols = nx + 2 * RIM;
  const rows = ny + 2 * RIM;
  const data = new Uint8Array(cols * rows * 4);
  for (let row = 0; row < rows; row++) {
    const y = Math.max(0, Math.min(ny - 1, row - RIM));
    for (let col = 0; col < cols; col++) {
      const k = (y * nx + Math.max(0, Math.min(nx - 1, col - RIM))) * 4;
      const to = (row * cols + col) * 4;
      const rim = row < RIM || col < RIM || row >= rows - RIM || col >= cols - RIM;
      data[to] = cells[k]!;
      data[to + 1] = cells[k + 1]!;
      data[to + 2] = cells[k + 2]!;
      data[to + 3] = rim ? 0 : cells[k + 3]!;
    }
  }
  // A texel's value sits at its centre: the texture's edges lie half a texel out.
  const pad = RIM + 0.5;
  return {
    data,
    cols,
    rows,
    bounds: [
      west - pad * dlon,
      south - pad * dlat,
      west + (nx - 1 + pad) * dlon,
      south + (ny - 1 + pad) * dlat,
    ],
    encodeMax: WIND_ENCODE_MAX,
  };
}

/** Give points without data (land, for waves) their neighbours' values but not
 * their alpha: the screen blends between points, and the coast would otherwise
 * fade towards calm. */
function bleed(cells: Uint8Array, nx: number, ny: number): void {
  for (let y = 0; y < ny; y++) {
    for (let x = 0; x < nx; x++) {
      const k = (y * nx + x) * 4;
      if (cells[k + 3] !== 0) continue;
      let count = 0;
      const sum = [0, 0, 0];
      for (let j = Math.max(0, y - 1); j <= Math.min(ny - 1, y + 1); j++) {
        for (let i = Math.max(0, x - 1); i <= Math.min(nx - 1, x + 1); i++) {
          const m = (j * nx + i) * 4;
          if (cells[m + 3] === 0) continue;
          count++;
          for (let c = 0; c < 3; c++) sum[c]! += cells[m + c]!;
        }
      }
      for (let c = 0; c < 3; c++) cells[k + c] = count ? Math.round(sum[c]! / count) : c < 2 ? 128 : 0;
    }
  }
}
