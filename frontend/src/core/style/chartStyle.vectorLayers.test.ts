import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ADVERTISED_AS_NOTHING, styledSourceLayers } from "./chartStyle";

// Cross-language drift guard for the advertised source-layer list.
// The backend advertises a fixed set of MVT source-layers for its on-demand
// (o-charts) sets: STATIC_VECTOR_LAYERS in
// backend/mivnav/features/ocharts/service.py. `add()` silently drops any layer
// the set does not advertise, so a class the frontend styles but the backend
// omits would never render on o-charts sets, with no error.
// `styledSourceLayers()` recovers the frontend's list by running the generator
// with a collector. That plus the ADVERTISED_AS_NOTHING layers (tiled but not
// painted) must equal the backend list.

const SERVICE_PY = join(
  import.meta.dir,
  "../../../../backend/mivnav/features/ocharts/service.py",
);

/**
 * The backend's advertised names, read from its Python list. Throws if the
 * list's shape changes, so a broken parse can't pass.
 */
function backendAdvertisedLayers(): string[] {
  const src = readFileSync(SERVICE_PY, "utf8");
  // STATIC_VECTOR_LAYERS = [ {"id": name, ...} for name in [ "_nodata", ... ]
  // ]: capture the inner `for name in [...]` list, whose only string literals
  // are the layer names.
  const block = src.match(/STATIC_VECTOR_LAYERS[\s\S]*?for name in \[([\s\S]*?)\]/);
  if (!block) {
    throw new Error(
      `could not locate the STATIC_VECTOR_LAYERS name list in ${SERVICE_PY}; ` +
        "its shape changed — update this parser or the layout it expects",
    );
  }
  const names = [...block[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  if (names.length === 0) throw new Error("STATIC_VECTOR_LAYERS name list parsed as empty");
  return names;
}

describe("advertised vs. styled source-layers stay in lockstep across languages", () => {
  const styled = styledSourceLayers();
  const advertised = new Set(backendAdvertisedLayers());

  test("the ground-truth set is non-trivial and the exceptions really are exceptions", () => {
    // Guards against the collector returning nothing, and against an exception
    // that is in fact styled.
    expect(styled.size).toBeGreaterThan(10);
    for (const cls of ADVERTISED_AS_NOTHING) expect(styled.has(cls)).toBe(false);
  });

  test("the backend advertises no duplicates", () => {
    const list = backendAdvertisedLayers();
    expect(list.length).toBe(new Set(list).size);
  });

  /**
   * Fails if a styled layer is not advertised (it would never render on
   * o-charts sets), or if the backend advertises a layer the frontend neither
   * styles nor lists as a no-op. Then add the class to STATIC_VECTOR_LAYERS,
   * stop styling it, or add it to ADVERTISED_AS_NOTHING.
   */
  test("advertised == styled ∪ ADVERTISED_AS_NOTHING", () => {
    const frontend = new Set([...styled, ...ADVERTISED_AS_NOTHING]);
    expect([...frontend].sort()).toEqual([...advertised].sort());
  });
});
