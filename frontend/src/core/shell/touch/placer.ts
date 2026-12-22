// Moves things that have a place: cards on a page, values on the shelf. A new
// order slides everything that got a new place there (transform only). One of
// them may be in the finger, and is thrown to its place when let go.

import { createMotion, SPRING, type Motion } from "../motion";

export interface XY {
  x: number;
  y: number;
}

interface Item {
  /** Holds the place. */
  el: HTMLElement;
  /** Inside `el`; carries the second axis of a throw, nothing at rest. */
  inner: HTMLElement;
  from: XY;
  to: XY;
  /** The shared slide it takes part in. */
  slide: Motion | null;
  leave: (() => void) | null;
  /** Thrown: each axis has its own speed, so each its own spring. */
  thrown: { x: Motion; y: Motion } | null;
  held: boolean;
}

const css = (x: number, y: number): string => `translate(${Math.round(x * 100) / 100}px, ${Math.round(y * 100) / 100}px)`;

export function createPlacer() {
  const items = new Map<string, Item>();
  /** The last places given, for what is only drawn after that. */
  let wanted: ReadonlyMap<string, XY> = new Map();

  const now = (it: Item): XY => {
    if (it.thrown) return { x: it.thrown.x.value(), y: it.thrown.y.value() };
    if (it.slide) {
      const k = it.slide.value();
      return { x: it.from.x + (it.to.x - it.from.x) * k, y: it.from.y + (it.to.y - it.from.y) * k };
    }
    return it.to;
  };
  const rest = (it: Item, at: XY): void => {
    it.el.style.transform = css(at.x, at.y);
    it.inner.style.transform = "";
  };
  /** Takes it out of whatever moves it, leaving it where it is. */
  const free = (it: Item): XY => {
    const at = now(it);
    it.leave?.();
    it.leave = null;
    it.slide = null;
    it.thrown?.x.dispose();
    it.thrown?.y.dispose();
    it.thrown = null;
    return at;
  };

  return {
    add(id: string, el: HTMLElement, inner: HTMLElement): void {
      const to = wanted.get(id) ?? { x: NaN, y: NaN };
      const it: Item = { el, inner, from: to, to, slide: null, leave: null, thrown: null, held: false };
      items.set(id, it);
      if (wanted.has(id)) rest(it, to);
    },
    remove(id: string): void {
      const it = items.get(id);
      if (it) free(it);
      items.delete(id);
    },
    has: (id: string): boolean => items.has(id),
    at: (id: string): XY => now(items.get(id)!),
    /** Under way by itself (not in the finger). */
    moving: (id: string): boolean => {
      const it = items.get(id);
      return !!it && !it.held && (!!it.slide || !!it.thrown);
    },
    /** Gives everything its place. Whatever already heads there is left alone,
     * so a quick series of new orders does not make the rest hesitate. */
    place(goals: ReadonlyMap<string, XY>, slideThere: boolean): void {
      wanted = goals;
      let m: Motion | null = null;
      for (const [id, goal] of goals) {
        const it = items.get(id);
        if (!it || it.held) continue;
        if (it.to.x === goal.x && it.to.y === goal.y && (slideThere || !(it.slide || it.thrown))) continue;
        const fresh = Number.isNaN(it.to.x);
        const at = free(it);
        it.to = { ...goal };
        if (!slideThere || fresh) {
          rest(it, goal);
          continue;
        }
        it.from = at;
        it.inner.style.transform = "";
        m ??= createMotion(0, SPRING.card);
        it.slide = m;
        const { from } = it;
        it.leave = m.track(it.el, (k) => ({ transform: css(from.x + (goal.x - from.x) * k, from.y + (goal.y - from.y) * k) }));
      }
      if (!m) return;
      const mine = m;
      void mine.to(1).then(() => {
        for (const it of items.values())
          if (it.slide === mine) {
            free(it);
            rest(it, it.to);
          }
        mine.dispose();
      });
    },
    /** Into the finger, from wherever it is. */
    lift(id: string): XY {
      const it = items.get(id)!;
      const at = free(it);
      it.held = true;
      it.to = at;
      it.el.style.willChange = "transform";
      rest(it, at);
      return at;
    },
    drag(id: string, x: number, y: number): void {
      const it = items.get(id);
      if (!it?.held) return;
      it.to = { x, y };
      it.el.style.transform = css(x, y);
    },
    /** Out of the finger, to its place, with the finger's speed. */
    drop(id: string, goal: XY, vx: number, vy: number): Promise<void> {
      const it = items.get(id);
      if (!it?.held) return Promise.resolve();
      const at = it.to;
      it.held = false;
      it.to = { ...goal };
      it.el.style.willChange = "";
      const t = { x: createMotion(at.x, SPRING.card), y: createMotion(at.y, SPRING.card) };
      it.thrown = t;
      t.x.track(it.el, (v) => ({ transform: css(v, 0) }));
      t.y.track(it.inner, (v) => ({ transform: css(0, v) }));
      return Promise.all([t.x.to(goal.x, { velocity: vx }), t.y.to(goal.y, { velocity: vy })]).then(() => {
        if (it.thrown !== t) return;
        free(it);
        rest(it, it.to);
      });
    },
    dispose(): void {
      for (const it of items.values()) free(it);
      items.clear();
    },
  };
}
export type Placer = ReturnType<typeof createPlacer>;
