import { expect, test } from "bun:test";
import { createTicks } from "./ticks";

const rig = () => {
  let t = 0;
  let next: (() => void) | undefined;
  const s = { busy: false, drawn: [] as number[] };
  const ticks = createTicks({ now: () => t, frame: (cb) => (next = cb), busy: () => s.busy });
  const frame = (ms = 16) => {
    t += ms;
    const f = next;
    next = undefined;
    f?.();
  };
  const cards = Array.from({ length: 12 }, (_, i) => ticks(() => s.drawn.push(i)));
  return { s, frame, cards, idle: () => next === undefined };
};

test("a few per frame, each once however often it asked, then sleeps", () => {
  const r = rig();
  for (const c of r.cards) c.ask(), c.ask();
  r.frame();
  expect(r.s.drawn).toEqual([0, 1, 2]);
  for (let i = 0; i < 3; i++) r.frame();
  expect(r.s.drawn.length).toBe(12);
  expect(r.idle()).toBe(true);
});

test("waits while something moves, but no more than half a second", () => {
  const r = rig();
  r.s.busy = true;
  r.cards[0]!.ask();
  for (let i = 0; i < 30; i++) r.frame();
  expect(r.s.drawn).toEqual([]);
  r.frame(40);
  expect(r.s.drawn).toEqual([0]);
});

test("a card that went away is not drawn", () => {
  const r = rig();
  r.cards[0]!.ask(), r.cards[1]!.ask();
  r.cards[0]!.dispose();
  r.frame();
  expect(r.s.drawn).toEqual([1]);
});
