import { describe, expect, it } from "bun:test";
import {
  capProblems,
  capWindVector,
  clampScreenSize,
  decodeFloatMerc,
  decodeSignedUnit,
  encodeFloatMerc,
  encodeSignedUnit,
  es3,
  lngLatToMercator,
  particleStateSize,
  precisionDefs,
  WIND_ENCODE_MAX,
  type WindGpuCaps,
} from "./windGpu";

const CAP = 15;

/** A capability set matching a healthy desktop/modern-Android WebGL2 stack. */
function goodCaps(over: Partial<WindGpuCaps> = {}): WindGpuCaps {
  return {
    webgl2: true,
    vendor: "Test",
    renderer: "Test GPU",
    maxTextureSize: 8192,
    maxVertexTextureUnits: 16,
    pointSizeRange: [1, 255],
    colorBufferFloat: true,
    fragmentHighFloatPrecision: 23,
    drawingBuffer: [1080, 2400],
    floatState: true,
    problems: [],
    ...over,
  };
}

describe("particleStateSize — count → square state-texture side", () => {
  it("is ceil(sqrt(count)) so side² covers the count", () => {
    expect(particleStateSize(600)).toBe(25); // 25² = 625 ≥ 600
    expect(particleStateSize(625)).toBe(25);
    expect(particleStateSize(626)).toBe(26);
    expect(particleStateSize(1)).toBe(1);
  });
});

describe("encodeFloatMerc/decodeFloatMerc — the FLOAT_STATE cell+frac position split", () => {
  it("round-trips through float32 storage far more precisely than raw [0,1] storage", () => {
    const x = 0.6234567891234;
    const y = 0.3123456789123;
    const { fracX, fracY, cell } = encodeFloatMerc(x, y);
    // Simulate the RGBA32F texture: every channel quantised to float32.
    const stored = new Float32Array([fracX, fracY, cell]);
    const { x: bx, y: by } = decodeFloatMerc(stored[0]!, stored[1]!, stored[2]!);
    // The naive whole-world float32 scheme (store x/y directly) only holds ~1.2e-7
    // absolute precision — coarser than a screen pixel past zoom ≈ 15. The cell+frac
    // split should clear that by orders of magnitude.
    expect(Math.abs(bx - x)).toBeLessThan(1e-9);
    expect(Math.abs(by - y)).toBeLessThan(1e-9);
  });

  it("keeps the combined cell index an exact integer (no float32 rounding)", () => {
    const { cell } = encodeFloatMerc(0.999999, 0.000001);
    expect(Number.isInteger(cell)).toBe(true);
    expect(new Float32Array([cell])[0]).toBe(cell); // exact in float32
  });
});

describe("u/v encode ↔ decode round-trip", () => {
  it("round-trips values across the range within 8-bit resolution", () => {
    const max = WIND_ENCODE_MAX;
    for (const v of [-40, -13.7, 0, 6, 21.3, 40]) {
      // Simulate the 8-bit texture quantisation the GPU stores.
      const byte = Math.round(encodeSignedUnit(v, max) * 255);
      const back = decodeSignedUnit(byte / 255, max);
      expect(back).toBeCloseTo(v, 0); // within ~1 unit of 8-bit precision
    }
  });

  it("maps 0 to mid-scale and saturates out-of-range instead of wrapping", () => {
    expect(encodeSignedUnit(0, 40)).toBeCloseTo(0.5, 6);
    expect(encodeSignedUnit(1000, 40)).toBe(1); // clamped, not wrapped
    expect(encodeSignedUnit(-1000, 40)).toBe(0);
  });
});

describe("capWindVector — the shader's speed cap, as a pure reference", () => {
  it("passes a sub-cap vector through unchanged", () => {
    const { u, v } = capWindVector(3, 0, CAP);
    expect(u).toBeCloseTo(3, 6);
    expect(v).toBeCloseTo(0, 6);
  });

  it("caps magnitude while preserving direction", () => {
    // A 3-4-5 vector at 5× the cap: magnitude caps to CAP, 3:4 kept.
    const k = CAP;
    const { u, v } = capWindVector(3 * k, 4 * k, CAP);
    expect(Math.hypot(u, v)).toBeCloseTo(CAP, 6);
    expect(u / v).toBeCloseTo(3 / 4, 6);
  });

  it("leaves a dead-calm vector at zero (no divide-by-zero)", () => {
    expect(capWindVector(0, 0, CAP)).toEqual({ u: 0, v: 0 });
  });
});

describe("lngLatToMercator — absolute web-mercator position math", () => {
  it("maps the antimeridian/equator origin to (0, 0.5)", () => {
    const p = lngLatToMercator(-180, 0);
    expect(p.x).toBeCloseTo(0, 6);
    expect(p.y).toBeCloseTo(0.5, 6);
  });

  it("maps lng 0 to x = 0.5 and puts north above south (smaller y)", () => {
    expect(lngLatToMercator(0, 0).x).toBeCloseTo(0.5, 6);
    const north = lngLatToMercator(10, 60).y;
    const south = lngLatToMercator(10, 50).y;
    expect(north).toBeLessThan(south); // y grows southward
  });

  it("agrees with the known web-mercator y for 55°N", () => {
    // y = (1 − asinh(tan(lat))/π)/2; at 55° ≈ 0.31630.
    expect(lngLatToMercator(0, 55).y).toBeCloseTo(0.31630, 4);
  });

  it("clamps beyond the mercator latitude limit instead of blowing up", () => {
    expect(Number.isFinite(lngLatToMercator(0, 89.9).y)).toBe(true);
    expect(Number.isFinite(lngLatToMercator(0, -89.9).y)).toBe(true);
  });
});

describe("capProblems", () => {
  it("reports nothing on a healthy WebGL2 stack", () => {
    expect(capProblems(goodCaps())).toEqual([]);
  });

  it("calls zero vertex texture units FATAL — the technique cannot work at all", () => {
    const problems = capProblems(goodCaps({ maxVertexTextureUnits: 0 }));
    expect(problems.some((p) => p.startsWith("FATAL:"))).toBe(true);
    expect(problems[0]).toContain("MAX_VERTEX_TEXTURE_IMAGE_UNITS");
  });

  it("flags a drawing buffer larger than MAX_TEXTURE_SIZE (high-DPR phone)", () => {
    const problems = capProblems(goodCaps({ maxTextureSize: 2048, drawingBuffer: [1080, 2400] }));
    expect(problems.some((p) => p.includes("MAX_TEXTURE_SIZE"))).toBe(true);
  });

  it("treats a missing float path as degraded, not fatal", () => {
    for (const caps of [
      goodCaps({ webgl2: false, colorBufferFloat: false }),
      goodCaps({ colorBufferFloat: false }),
    ]) {
      const problems = capProblems(caps);
      expect(problems.length).toBeGreaterThan(0);
      expect(problems.some((p) => p.startsWith("FATAL:"))).toBe(false);
      expect(problems.some((p) => p.startsWith("degraded:"))).toBe(true);
    }
  });

  it("flags a fragment stage without highp", () => {
    const problems = capProblems(goodCaps({ fragmentHighFloatPrecision: 0 }));
    expect(problems.some((p) => p.includes("highp"))).toBe(true);
  });
});

describe("clampScreenSize", () => {
  it("passes a buffer that fits through unchanged", () => {
    expect(clampScreenSize(1080, 2400, 8192)).toEqual([1080, 2400]);
  });

  it("clamps each axis to MAX_TEXTURE_SIZE", () => {
    expect(clampScreenSize(1080, 2400, 2048)).toEqual([1080, 2048]);
    expect(clampScreenSize(4000, 4000, 2048)).toEqual([2048, 2048]);
  });

  it("never returns a zero dimension, and tolerates an unknown max", () => {
    expect(clampScreenSize(0, 0, 4096)).toEqual([1, 1]);
    expect(clampScreenSize(1080, 2400, 0)).toEqual([1080, 2400]);
  });
});

it("no sampler is left at its lowp default", async () => {
  const src = await Bun.file(new URL("./windGpu.ts", import.meta.url)).text();
  expect(src.match(/uniform VPREC sampler2D/g)?.length).toBe(6);
  expect(src).not.toMatch(/uniform sampler2D/);
});

it("es3 gives the state a highp output", () => {
  const fs = es3("varying vec2 v;\nvoid main() { gl_FragColor = texture2D(s, v); }", "fragment");
  expect(fs.startsWith("#version 300 es\n")).toBe(true);
  expect(fs).toContain("out highp vec4 outState;");
  expect(fs).toContain("in vec2 v;\nvoid main() { outState = texture(s, v); }");
  expect(es3("attribute vec2 a; varying vec2 v;", "vertex")).toBe("#version 300 es\nin vec2 a; out vec2 v;");
});

describe("precisionDefs", () => {
  it("follows the fragment stage's highp verdict", () => {
    expect(precisionDefs(23)).toBe("#define VPREC highp\n");
    expect(precisionDefs(0)).toBe("#define VPREC mediump\n");
  });
});
