/** The difference between two live pictures, and applying it: the result is
 * always the new picture, and whatever did not change is the same object. */

import { describe, expect, test } from "bun:test";
import { advance, applyPatch, changeOf, changed, diff, EMPTY, same, type LiveState, type Snapshot } from "./state";

const ship = (n: number, over: object = {}) => ({ id: `urn:${n}`, mmsi: String(219000000 + n), lng: 12 + n / 100, lat: 56, name: `S${n}`, ...over });
const snap = (over: Snapshot = {}): Snapshot => ({ status: "connected", self: { lng: 12.6, lat: 55.9, sogMs: 3 }, targets: [], ...over });
/** What the worker does, with the copy postMessage makes. */
const across = (main: LiveState, from: LiveState, to: LiveState) => {
  const patch = diff(from, to);
  return patch ? applyPatch(main, structuredClone(patch)) : main;
};

describe("same / change", () => {
  test("compares by value, whatever the key order", () => {
    expect(same({ a: 1, b: [1, { c: 2 }] }, { b: [1, { c: 2 }], a: 1 })).toBe(true);
    expect(same({ a: 1 }, { a: 1, b: undefined })).toBe(false);
    expect(same([1, 2], [1])).toBe(false);
    expect(same([], {})).toBe(false);
    expect(same(null, {})).toBe(false);
  });

  test("an object's change is its changed keys only", () => {
    const a = { name: "Kraka", sog: 3, stale: { x: 10 } };
    const b = { name: "Kraka", sog: 4 };
    const c = changeOf(a, b);
    expect(c).toEqual({ set: { sog: 4 }, drop: ["stale"] });
    expect(changed(a, c)).toEqual(b);
    expect(changeOf(null, b)).toEqual({ to: b });
    expect(changeOf(a, null)).toEqual({ to: null });
  });
});

describe("advance", () => {
  test("the same message again is the same picture", () => {
    const a = advance(EMPTY, snap({ targets: [ship(1), ship(2)] }), 1000);
    const b = advance(a, snap({ targets: [ship(1), ship(2)] }), 2000);
    expect(b.rows).toBe(a.rows);
    expect(b.parts.self).toBe(a.parts.self);
    expect(b.selfAt).toBe(1000);
    expect(diff(a, b)).toBeNull();
  });

  test("only a ship whose data changed gets a new receive time", () => {
    const a = advance(EMPTY, snap({ targets: [ship(1), ship(2)] }), 1000);
    const b = advance(a, snap({ targets: [ship(1), ship(2, { lat: 56.1 })] }), 2000);
    expect(b.rows.map((r) => r.at)).toEqual([1000, 2000]);
    expect(b.rows[0]).toBe(a.rows[0]);
  });

  test("settings are kept when a message lacks them; the rest is not", () => {
    const shallowSettings = { mode: "tell", sound: true, publish: true, depth_m: 4, hysteresis_m: 0.5 } as const;
    const a = advance(EMPTY, snap({ shallowSettings, fixLost: true, fixAge: 10 }), 1);
    const b = advance(a, snap(), 2);
    expect(b.parts.shallowSettings).toEqual(shallowSettings);
    expect(b.parts.fixLost).toBe(false);
    expect(b.parts.fixAge).toBeNull();
  });

  test("two nameless ships on one spot stay two", () => {
    const at = { lng: 12, lat: 56 };
    const a = advance(EMPTY, snap({ targets: [at, at] }), 1);
    expect(a.rows).toHaveLength(2);
    expect(across(EMPTY, EMPTY, a)).toEqual(a);
  });
});

describe("diff + applyPatch", () => {
  test("a moving ship costs its changed numbers; the others keep their objects", () => {
    const a = advance(EMPTY, snap({ targets: [ship(1), ship(2), ship(3)] }), 1000);
    const b = advance(a, snap({ targets: [ship(1), ship(2, { lat: 56.1 }), ship(3)] }), 2000);
    expect(diff(a, b)).toEqual({ rows: { set: [], moves: [{ keys: ["lat"], data: Float64Array.of(1, 2000, 56.1) }] } });
    const main = across(EMPTY, EMPTY, a);
    const next = across(main, a, b);
    expect(next).toEqual(b);
    expect(next.rows[0]).toBe(main.rows[0]);
    expect(next.rows[2]).toBe(main.rows[2]);
    expect(next.parts).toBe(main.parts);
  });

  test("a new name, or a value gone, travels with the numbers", () => {
    const a = advance(EMPTY, snap({ targets: [ship(1), ship(2, { sogMs: 3 }), ship(3)] }), 1000);
    const b = advance(a, snap({ targets: [ship(1, { name: "New", lat: 57 }), ship(2), ship(3, { lat: 58, lng: 9 })] }), 2000);
    expect(across(across(EMPTY, EMPTY, a), a, b)).toEqual(b);
  });

  test("ships coming, going and changing places keep the others' objects", () => {
    const a = advance(EMPTY, snap({ targets: [ship(1), ship(2), ship(3)] }), 1000);
    const b = advance(a, snap({ targets: [ship(3), ship(4), ship(1)] }), 2000);
    const main = across(EMPTY, EMPTY, a);
    const next = across(main, a, b);
    expect(next).toEqual(b);
    expect(next.rows[0]).toBe(main.rows[2]);
    expect(next.rows[2]).toBe(main.rows[0]);
  });

  test("unchanged paths keep their objects when another one changes", () => {
    const paths = (v: number) => ({ "a.volt": { value: v }, "b.level": { value: 0.5 } });
    const a = advance(EMPTY, snap({ paths: paths(12) }), 1);
    const b = advance(a, snap({ paths: paths(13) }), 2);
    const main = across(EMPTY, EMPTY, a);
    const next = across(main, a, b);
    expect(next.parts.paths["b.level"]).toBe(main.parts.paths["b.level"]);
    expect(next.parts.paths["a.volt"]).toEqual({ value: 13 });
  });

  test("any run of pictures, with some skipped, ends at the right one", () => {
    let seed = 7;
    const rnd = () => ((seed = (seed * 48271) % 2147483647) / 2147483647);
    const maybe = <T>(v: T, p = 0.5): T | undefined => (rnd() < p ? v : undefined);
    const clean = <T>(o: T): T => JSON.parse(JSON.stringify(o)) as T; // as the wire: no undefined
    let server = EMPTY;
    let sent = EMPTY;
    let main = EMPTY;
    for (let i = 0; i < 400; i++) {
      const targets = [1, 2, 3, 4, 5, 6]
        .filter(() => rnd() < 0.8)
        .sort(() => rnd() - 0.5)
        .map((n) => ship(n, { lat: Math.floor(rnd() * 3), stale: maybe({ x: Math.floor(rnd() * 2) }) }));
      server = advance(
        server,
        clean({
          status: rnd() < 0.9 ? "connected" : "connecting",
          self: maybe({ lng: 1, lat: Math.floor(rnd() * 3), sogMs: maybe(3) }, 0.8),
          targets,
          anchor: maybe({ lat: 1, alarm: maybe({ state: "normal", sound: rnd() < 0.5 }) }),
          autopilot: maybe({ engaged: rnd() < 0.5 }),
          collisionNotices: maybe({ a: { state: "alarm", sound: true } }),
          fixAge: maybe(10),
        }) as Snapshot,
        i,
      );
      if (rnd() < 0.3) continue; // the screen was busy
      main = across(main, sent, server);
      sent = server;
      expect(main).toEqual(server);
    }
  });
});
