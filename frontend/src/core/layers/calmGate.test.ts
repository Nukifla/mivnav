// Which overlays wait for the shell, and that waiting loses nothing.
import { describe, expect, test } from "bun:test";
import { createRoot, createSignal } from "solid-js";
import { beginMotion } from "../shell/motion/busy";
import { wireOverlays, type Overlay, type OverlayCtx } from "./overlay";

const tick = () => new Promise((r) => setTimeout(r, 5));

function wire(id: string) {
  const seen: number[] = [];
  const [n, setN] = createSignal(0);
  const o: Overlay = { id, layerIds: [], z: 1, ensure() {}, update: () => void seen.push(n()) };
  const dispose = createRoot((d) => {
    wireOverlays({} as never, [o], {} as OverlayCtx, () => true);
    return d;
  });
  return { seen, setN, dispose };
}

describe("overlays during a shell movement", () => {
  test("background data waits, then runs once on the newest", async () => {
    const t = wire("track");
    const end = beginMotion();
    t.setN(1);
    t.setN(2);
    t.setN(3);
    expect(t.seen).toEqual([0]);
    end();
    await tick();
    expect(t.seen).toEqual([0, 3]);
    t.setN(4);
    expect(t.seen).toEqual([0, 3, 4]);
    t.dispose();
  });

  test("a long movement holds it at most half a second", async () => {
    const t = wire("track");
    const end = beginMotion();
    t.setN(1);
    await new Promise((r) => setTimeout(r, 560));
    expect(t.seen).toEqual([0, 1]);
    end();
    t.dispose();
  });

  for (const id of ["anchor", "mob", "signalk", "route", "measure"])
    test(`${id} never waits`, () => {
      const t = wire(id);
      const end = beginMotion();
      t.setN(1);
      expect(t.seen).toEqual([0, 1]);
      end();
      t.dispose();
    });
});
