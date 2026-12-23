import { describe, expect, test } from "bun:test";
import { createPress } from "./press";

const P = { x: 100, y: 100 };
const by = (dx: number, dy = 0) => ({ x: P.x + dx, y: P.y + dy });
const finger = (grab: boolean, time = 0) => ({ grab, touch: true, time });
const mouse = (grab: boolean, time = 0) => ({ grab, touch: false, time });

describe("press", () => {
  test("on a stop: the chart's pan is off at once, small tremble is still a tap", () => {
    const p = createPress();
    expect(p.down(P, finger(true))).toEqual(["capture"]);
    expect(p.move(by(5))).toEqual([]);
    expect(p.up(by(5), 80)).toEqual(["tap", "release"]);
  });
  test("on a stop: past the slop it drags, from that very move", () => {
    const p = createPress();
    p.down(P, finger(true));
    expect(p.move(by(9))).toEqual(["dragStart", "dragMove"]);
    expect(p.move(by(30))).toEqual(["dragMove"]);
    expect(p.up(by(30), 300)).toEqual(["dragEnd", "release"]);
  });
  test("elsewhere: moving is the chart's own pan and no tap", () => {
    const p = createPress();
    expect(p.down(P, mouse(false))).toEqual([]);
    expect(p.move(by(20))).toEqual([]);
    expect(p.up(by(20), 100)).toEqual([]);
    // Also when no move was heard of.
    p.down(P, mouse(false));
    expect(p.up(by(20), 100)).toEqual([]);
  });
  test("a second finger ends a drag, and what is left of the pinch is nothing", () => {
    const p = createPress();
    p.down(P, finger(true));
    p.move(by(20));
    expect(p.cancel()).toEqual(["cancel", "release"]);
    expect(p.move(by(60))).toEqual([]);
    expect(p.up(by(60), 400)).toEqual([]);
  });
  test("a second finger before any movement: nothing happened, pan is back", () => {
    const p = createPress();
    p.down(P, finger(true));
    expect(p.cancel()).toEqual(["release"]);
    expect(p.up(P, 50)).toEqual([]);
  });
  test("held still on the water: a hold, which then follows the finger", () => {
    const p = createPress();
    p.down(P, finger(false));
    expect(p.held()).toEqual(["capture", "hold"]);
    expect(p.move(by(2))).toEqual(["holdMove"]);
    expect(p.up(by(50), 900)).toEqual(["holdEnd", "release"]);
  });
  test("no hold on a stop, nor once the chart pans", () => {
    const p = createPress();
    p.down(P, finger(true));
    expect(p.held()).toEqual([]);
    p.cancel();
    p.down(P, finger(false));
    p.move(by(20));
    expect(p.held()).toEqual([]);
  });
  test("MapLibre's tap-then-drag zoom keeps its second press, even over a stop", () => {
    const p = createPress();
    p.down(P, finger(false, 0));
    p.up(P, 60);
    expect(p.down(by(4), finger(true, 200))).toEqual([]);
    expect(p.move(by(4, 40))).toEqual([]);
    p.up(by(4, 40), 500);
    // Not after a drag: grabbing the same stop twice in a row must work.
    p.down(P, finger(true, 2000));
    p.move(by(20));
    p.up(by(20), 2100);
    expect(p.down(by(20), finger(true, 2200))).toEqual(["capture"]);
  });
});
