// Moves elements from where they are to where they belong. Everything that
// starts at rest shares one spring; what is caught in flight gets its own, so
// it carries its speed into the new direction instead of stopping first.

import { createMotion, SPRING, type Motion } from "../motion";

export interface Point {
  x: number;
  y: number;
}
export interface Move extends Point {
  el: HTMLElement;
  /** px/s it is let go with; else what it has. */
  v?: Point;
  done?: () => void;
}

interface Flight {
  m: Motion;
  from: Point;
  off: () => void;
  done?: () => void;
}
interface Seat extends Point {
  flight?: Flight;
}

export interface Glider {
  /** Put it there now. */
  place(el: HTMLElement, x: number, y: number): void;
  /** Send them there. */
  to(moves: readonly Move[]): void;
  /** Where it is on the screen this moment. */
  at(el: HTMLElement): Point;
  /** Where it is, or is going. */
  goal(el: HTMLElement): Point | undefined;
  /** Stop it where it is, and say where that is. */
  hold(el: HTMLElement): Point;
  forget(el: HTMLElement): void;
  dispose(): void;
}

const css = (x: number, y: number): string => `translate3d(${+x.toFixed(2)}px, ${+y.toFixed(2)}px, 0)`;
const NEAR = 0.5;

export function createGlider(): Glider {
  const seats = new Map<HTMLElement, Seat>();
  const motions = new Set<Motion>();

  const now = (s: Seat): Point => {
    const f = s.flight;
    if (!f) return s;
    const v = f.m.value();
    return { x: f.from.x + (s.x - f.from.x) * v, y: f.from.y + (s.y - f.from.y) * v };
  };

  /** Lets go of the spring; the element keeps the place it has right now. */
  const detach = (s: Seat): Point => {
    const p = { ...now(s) };
    s.flight?.off();
    s.flight = undefined;
    s.x = p.x;
    s.y = p.y;
    return p;
  };

  const launch = (moves: readonly Move[], v0: number): void => {
    const m = createMotion(0, SPRING.card);
    motions.add(m);
    const flights = moves.map((mv) => {
      const seat = seats.get(mv.el)!;
      const from = { x: seat.x, y: seat.y };
      const dx = mv.x - from.x;
      const dy = mv.y - from.y;
      const f: Flight = {
        m,
        from,
        done: mv.done,
        off: m.track(mv.el, (v) => ({ transform: css(from.x + dx * v, from.y + dy * v) })),
      };
      seat.x = mv.x;
      seat.y = mv.y;
      seat.flight = f;
      return { seat, f };
    });
    void m.to(1, { velocity: v0 });
    m.onRest(() => {
      motions.delete(m);
      for (const { seat, f } of flights) {
        if (seat.flight !== f) continue;
        f.off();
        seat.flight = undefined;
        f.done?.();
      }
      m.dispose();
    });
  };

  return {
    place(el, x, y) {
      const s = seats.get(el);
      if (s) {
        detach(s);
        if (s.x === x && s.y === y) return;
        s.x = x;
        s.y = y;
      } else seats.set(el, { x, y });
      el.style.transform = css(x, y);
    },
    to(moves) {
      const calm: Move[] = [];
      const lone: [Move, number][] = [];
      for (const mv of moves) {
        let s = seats.get(mv.el);
        if (!s) seats.set(mv.el, (s = { x: mv.x, y: mv.y }));
        if (s.flight && !mv.v && Math.abs(s.x - mv.x) < NEAR && Math.abs(s.y - mv.y) < NEAR) continue;
        const f = s.flight;
        const speed = f?.m.velocity() ?? 0;
        const v = mv.v ?? (f ? { x: (s.x - f.from.x) * speed, y: (s.y - f.from.y) * speed } : undefined);
        detach(s);
        const dx = mv.x - s.x;
        const dy = mv.y - s.y;
        const d2 = dx * dx + dy * dy;
        if (d2 < NEAR * NEAR) {
          s.x = mv.x;
          s.y = mv.y;
          mv.el.style.transform = css(mv.x, mv.y);
          mv.done?.();
        } else if (v) lone.push([mv, (v.x * dx + v.y * dy) / d2]);
        else calm.push(mv);
      }
      if (calm.length) launch(calm, 0);
      // Thrown hard at something close by, it would overshoot far.
      for (const [mv, v0] of lone) launch([mv], Math.max(-8, Math.min(30, v0)));
    },
    at: (el) => {
      const s = seats.get(el);
      return s ? { ...now(s) } : { x: 0, y: 0 };
    },
    goal: (el) => {
      const s = seats.get(el);
      return s && { x: s.x, y: s.y };
    },
    hold(el) {
      const s = seats.get(el);
      return s ? detach(s) : { x: 0, y: 0 };
    },
    forget(el) {
      const s = seats.get(el);
      if (s) detach(s);
      seats.delete(el);
    },
    dispose() {
      for (const s of seats.values()) s.flight = undefined;
      seats.clear();
      for (const m of motions) m.dispose();
      motions.clear();
    },
  };
}
