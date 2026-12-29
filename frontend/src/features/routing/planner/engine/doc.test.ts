import { describe, expect, test } from "bun:test";
import type { Place } from "../types";
import * as d from "./doc";
import { straightWay, wayOf } from "./line";

const at = (lng: number, lat = 0, name = `${lng}`): Place => ({ lng, lat, name });
const boat: Place = { lng: 0, lat: 0, name: "Boat", boat: true };
const route = (...ps: Place[]): d.Doc =>
  d.setRoute(d.emptyDoc(5), ps.map((p, i) => d.stopFrom(p, `s${i}`)));
const names = (x: d.Doc): string => x.stops.map((s) => s.name).join(" ");
const modes = (x: d.Doc): string => x.legs.map((l) => l.mode[0]).join("");

describe("editing the plan", () => {
  const three = d.setMode(route(boat, at(1), at(2)), 1, "straight");

  test("there is always one leg less than stops", () => {
    expect(d.emptyDoc(5).legs).toEqual([]);
    expect(route(boat).legs).toHaveLength(0);
    expect(three.legs).toHaveLength(2);
    expect(d.removeStop(d.removeStop(d.removeStop(three, "s1"), "s0"), "s2").legs).toEqual([]);
  });

  test("a new stop splits its leg into two of the same kind and leaves the others alone", () => {
    const x = d.addStop(three, d.stopFrom(at(1.5), "n"), 2);
    expect(names(x)).toBe("Boat 1 1.5 2");
    expect(modes(x)).toBe("ass");
    expect(x.legs[0]).toBe(three.legs[0]!);
    expect(modes(d.addStop(three, d.stopFrom(at(3), "n")))).toBe("asa");
    expect(modes(d.addStop(three, d.stopFrom(at(3), "n"), undefined, "straight"))).toBe("ass");
  });

  test("by hand from nothing: the first tap is the start", () => {
    const one = d.addStop(d.emptyDoc(5), d.stopFrom(at(1), "a", true), undefined, "straight");
    expect(modes(one)).toBe("");
    expect(modes(d.addStop(one, d.stopFrom(at(2), "b", true), undefined, "straight"))).toBe("s");
  });

  test("moving a stop to another place makes only its own legs new", () => {
    const given = { ...three, legs: three.legs.map((l) => ({ ...l, given: straightWay(at(0), at(1)) })) };
    const x = d.updateStop(given, "s2", at(5));
    expect(x.legs[0]!.given).toBeDefined();
    expect(x.legs[1]!.given).toBeUndefined();
    expect(modes(x)).toBe("as");
  });

  test("a new name in the same place keeps the legs", () => {
    const x = d.updateStop(three, "s1", at(1, 0, "Orth"));
    expect(x.legs).toEqual(three.legs);
    expect(x.legs[0]).toBe(three.legs[0]!);
  });

  test("the kind of leg goes with the stop it arrives at", () => {
    const x = d.moveStop(three, 2, 1);
    expect(names(x)).toBe("Boat 2 1");
    expect(modes(x)).toBe("sa");
    expect(d.moveStop(three, 1, 1)).toBe(three);
    expect(d.moveStop(three, 1, 9)).toBe(three);
  });

  test("the boat is only ever the start", () => {
    const x = d.moveStop(three, 0, 2);
    expect(x.stops.map((s) => s.boat)).toEqual([false, false, false]);
    expect(x.stops[2]!.name).toBe(""); // to be looked up: it is a place now
    expect(d.reverse(three).stops.some((s) => s.boat)).toBe(false);
  });

  test("reversed, a line that came with the route is sailed the other way", () => {
    const given = wayOf([at(0), at(0.5, 1), at(1)], [true, false]);
    const x = d.reverse({ ...three, legs: [{ mode: "auto", chosen: 0, given }, three.legs[1]!] });
    expect(modes(x)).toBe("sa");
    expect(x.legs[1]!.given!.points.map((p) => p.lng)).toEqual([1, 0.5, 0]);
    expect(x.legs[1]!.given!.approximate).toEqual([false, true]);
  });

  test("a stay makes a bend a stop; another boat makes every planned leg new", () => {
    const x = d.addStop(three, d.stopFrom(at(0.5), "q", true), 1);
    expect(d.setStay(x, "q", 90).stops[1]).toMatchObject({ quiet: false, stayMin: 90 });
    expect(d.setStay(x, "q", 0)).toBe(x);
    const given = { ...x, legs: x.legs.map((l) => ({ ...l, given: straightWay(at(0), at(1)) })) };
    const y = d.otherBoat(given);
    expect(y.legs.map((l) => !!l.given)).toEqual([false, false, true]);
  });

  test("a stop goes where the line passes nearest, not past either end", () => {
    const stops = [at(0), at(1), at(1, 1)];
    // The first leg bends far south: the point lies on it, though off the straight line.
    const lines = [[at(0), at(0.5, -1), at(1)], [at(1), at(1, 1)]];
    expect(d.bestIndex(stops, lines, at(0.5, -1))).toBe(1);
    expect(d.bestIndex(stops, lines, at(1.1, 0.5))).toBe(2);
    expect(d.bestIndex(stops, lines, at(1, 5))).toBe(2);
  });
});

describe("undo", () => {
  test("back and forth, and a new edit forgets what was undone", () => {
    const [a, b, c] = [route(boat, at(1)), route(boat, at(2)), route(boat, at(3))];
    let h = d.startHistory(a);
    h = d.commit(h, b, 0);
    h = d.commit(h, c, 0);
    h = d.undo(h);
    expect(h.now).toBe(b);
    h = d.undo(d.undo(h));
    expect(h.now).toBe(a);
    h = d.redo(h);
    expect(h.now).toBe(b);
    h = d.commit(h, a, 0);
    expect(h.future).toEqual([]);
    expect(d.commit(h, a, 0)).toBe(h);
  });

  test("the same thing shortly after is the same step; a slider is one until let go", () => {
    let h = d.startHistory(route(boat, at(1)));
    const speed = (kn: number, ms: number): void => void (h = d.commit(h, d.setSpeed(h.now, kn), ms, "speed"));
    speed(6, 0);
    speed(7, 1000);
    speed(8, 2000);
    expect(h.past).toHaveLength(1);
    speed(9, 9000);
    expect(h.past).toHaveLength(2);
    const slide = (to: number, ms: number): void => void (h = d.commit(h, d.setDepart(h.now, to), ms, d.SLIDE));
    slide(1, 10_000);
    slide(2, 60_000);
    expect(h.past).toHaveLength(3);
    h = d.endStep(h);
    slide(3, 60_001);
    expect(h.past).toHaveLength(4);
    expect(d.undo(h).now.departMs).toBe(2);
  });
});

test("a route becomes points of one's own, and one for the router again", () => {
  const auto = route(at(0), at(1), at(2));
  const line = [at(0), at(0.5, 0.3), at(1)].map(({ lng, lat }) => ({ lng, lat }));
  let n = 0;
  const own = d.asManual(auto, [line, [line[2]!, { lng: 2, lat: 0 }]], () => `m${n++}`);
  expect(modes(own)).toBe("sss");
  expect(own.stops.map((s) => [s.lng, s.lat, s.quiet])).toEqual([[0, 0, false], [0.5, 0.3, true], [1, 0, false], [2, 0, false]]);
  const back = d.asRouted(own);
  expect(names(back)).toBe("0 1 2");
  expect(modes(back)).toBe("aa");
});
