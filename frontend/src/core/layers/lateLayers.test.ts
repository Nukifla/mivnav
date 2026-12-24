/** A layer added while the app runs (a catalog answered late, Satellite was
 * picked) is added on top of the map; the stack has to be put right again. */

import { describe, expect, test } from "bun:test";
import { createRoot, createSignal } from "solid-js";
import type { Map as MLMap } from "maplibre-gl";
import { wireOverlays, type Overlay, type OverlayCtx } from "./overlay";

class StackMap {
  stack: { id: string }[];
  constructor(ids: string[]) {
    this.stack = ids.map((id) => ({ id }));
  }
  getLayer(id: string) {
    return this.stack.find((l) => l.id === id);
  }
  add(id: string) {
    this.stack = [...this.stack.filter((l) => l.id !== id), { id }];
  }
  moveLayer(id: string) {
    const layer = this.getLayer(id)!;
    this.stack = [...this.stack.filter((l) => l !== layer), layer];
  }
  ids = () => this.stack.map((l) => l.id);
}

const overlay = (id: string, z: number, update: (map: StackMap) => void = () => {}): Overlay => ({
  id,
  layerIds: [id],
  z,
  ensure: () => {},
  update: (map) => update(map as unknown as StackMap),
});

describe("a layer that turns up late", () => {
  const setup = () => {
    const map = new StackMap(["chart", "ships", "own-ship"]);
    const [version, setVersion] = createSignal(0);
    let seated = 0;
    const overlays = [
      overlay("own-ship", 50),
      overlay("ships", 30),
      overlay("late", 5, (m) => {
        if (version() > 0 && version() < 3) m.add("late");
      }),
    ];
    const dispose = createRoot((d) => {
      wireOverlays(map as unknown as MLMap, overlays, {} as OverlayCtx, () => true, () => seated++);
      return d;
    });
    return { map, setVersion, seated: () => seated, dispose };
  };

  test("goes under the ships, and the band is seated again", () => {
    const h = setup();
    expect(h.seated()).toBe(0);
    h.setVersion(1);
    expect(h.map.ids()).toEqual(["chart", "late", "ships", "own-ship"]);
    expect(h.seated()).toBe(1);
    h.dispose();
  });

  test("so does one replaced in the same step; plain updates move nothing", () => {
    const h = setup();
    h.setVersion(1);
    h.setVersion(2);
    expect(h.map.ids()).toEqual(["chart", "late", "ships", "own-ship"]);
    expect(h.seated()).toBe(2);
    h.setVersion(3);
    expect(h.seated()).toBe(2);
    h.dispose();
  });
});
