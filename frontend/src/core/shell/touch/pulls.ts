// The cards pulled off the shelf: which are out, where they stand, and how
// they come and go. One transform per card for the pull, one for its place.

import { createSignal, onCleanup, untrack, type Accessor, type Setter } from "solid-js";
import { deviceSetting, coerceStringArray } from "../../persist";
import { setCover } from "../geometry";
import { createMotion, type Motion } from "../motion";
import { clearTop, PULL_W, pullH, pullLandsOpen, pullLimit, rubber, stackAbove, stackBeside } from "./layout";
import type { Touch } from "./touch";

const GAP = 20;
/** How small a card is while still behind the shelf. */
const TUCKED = 0.55;

export interface Pull {
  id: string;
  w: number;
  h: number;
  /** Left edge when out. */
  x: number;
  /** 0 behind the shelf, 1 out. */
  t: Motion;
  /** Top edge; the others making room. */
  y: Motion;
  want: Accessor<boolean>;
  setWant: Setter<boolean>;
  pin: Accessor<boolean>;
  setPin: Setter<boolean>;
  /** Offset from its place to behind its own value. */
  dx: number;
  dy: number;
  goalY: number;
  fresh: boolean;
  at: number;
}

export function createPulls(t: Touch) {
  const [list, setList] = createSignal<Pull[]>([]);
  const [pins, setPins] = deviceSetting<string[]>("shellPins", { coerce: coerceStringArray });
  /** Bumped when widths and left edges changed (they are not signals). */
  const [rev, setRev] = createSignal(0);
  const find = (id: string): Pull | undefined => untrack(list).find((o) => o.id === id);
  const anyOut = (): boolean => list().some((o) => o.want());

  const savePins = (): void => {
    const now = untrack(list).filter((o) => untrack(o.pin) && untrack(o.want)).map((o) => o.id);
    setPins(now);
  };

  /** Room it takes, and where its value sits. */
  const measure = (o: Pull): void => {
    const l = untrack(t.L);
    const W = untrack(t.ctx.size).w;
    const H = untrack(t.ctx.size).h;
    const s = l.slots[untrack(t.shelf).indexOf(o.id)];
    if (l.phone) {
      o.w = l.panel.w;
      o.x = l.panel.x;
      o.dx = s?.x ?? 0;
    } else {
      o.w = Math.min(PULL_W, W - l.shelf - GAP - 10);
      o.x = W - l.shelf - GAP - o.w;
      o.dx = W - l.shelf - o.x;
    }
    if (o.t.value() < 0.02 || o.t.value() > 0.98) {
      const top = l.phone ? H - l.shelf + (s?.y ?? 8) : (s?.y ?? 0) + (l.slot.h - o.h * TUCKED) / 2;
      o.dy = top - o.goalY;
    }
  };
  /** Finger px from tucked to out. */
  const reach = (o: Pull): number => (untrack(t.L).phone ? Math.max(120, o.dy) : o.dx);

  const stack = (): void => {
    const l = untrack(t.L);
    const H = untrack(t.ctx.size).h;
    const order = untrack(t.shelf);
    const out = untrack(list)
      .filter((o) => untrack(o.want) || o.fresh)
      .sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
    const ys = l.phone
      ? stackAbove(out.map((o) => o.h), H - l.shelf - 10)
      : stackBeside(out.map((o) => ({ mid: (l.slots[order.indexOf(o.id)]?.y ?? 0) + l.slot.h / 2, h: o.h })), clearTop(untrack(t.ctx.topUsed)), H - 10);
    out.forEach((o, i) => {
      const y = ys[i]!;
      o.goalY = y;
      if (o.t.value() < 0.02 && !o.t.moving()) o.y.set(y);
      else if (o.y.target() !== y) void o.y.to(y);
      measure(o);
    });
    // The buttons on the chart make way, the chart itself stays where it is.
    const up = out.filter((o) => untrack(o.want));
    setCover(
      "pulls",
      !up.length ? null : l.phone ? { bottom: H - Math.min(...up.map((o) => o.goalY)) } : { right: l.shelf + GAP + Math.max(...up.map((o) => o.w)) },
      {},
    );
  };
  onCleanup(() => setCover("pulls", null));

  const drop = (o: Pull): void => {
    setList((l) => l.filter((x) => x !== o));
    o.t.dispose();
    o.y.dispose();
  };

  /** Made on the press already, so the first move only has to move it. */
  const ensure = (id: string): Pull => {
    const had = find(id);
    if (had) return had;
    const inst = untrack(() => t.ctx.reg.byId(id));
    const [want, setWant] = createSignal(false);
    const [pin, setPin] = createSignal(false);
    const o: Pull = {
      id, w: 0, h: pullH(!!inst?.graphics?.body), x: 0, dx: 0, dy: 0, goalY: 0,
      t: createMotion(0, { stiffness: 340, damping: 35 }),
      y: createMotion(0, { stiffness: 300, damping: 34 }),
      want, setWant, pin, setPin, fresh: true, at: performance.now(),
    };
    o.t.onRest((v) => {
      if (v === 0 && !untrack(o.want)) drop(o);
    });
    // Its size is needed before it is drawn, its place before it moves.
    measure(o);
    setList((l) => [...l, o]);
    stack();
    return o;
  };

  const settle = (o: Pull, out: boolean, velocity?: number): void => {
    o.fresh = false;
    o.setWant(out);
    if (out) {
      o.at = performance.now();
      const up = untrack(list).filter((q) => untrack(q.want));
      for (const q of up) if (q !== o && !untrack(q.pin)) settle(q, false);
      const left = up.filter((q) => untrack(q.want)).sort((a, b) => a.at - b.at);
      const room = pullLimit(untrack(t.L), untrack(t.ctx.size).h - clearTop(untrack(t.ctx.topUsed)) + 10);
      while (left.length > room) settle(left.shift()!, false);
    } else measure(o);
    stack();
    void o.t.to(out ? 1 : 0, velocity === undefined ? undefined : { velocity });
    savePins();
  };

  return {
    list,
    rev,
    anyOut,
    /** Something that Back should close: a pinned card was asked to stay. */
    loose: (): boolean => list().some((o) => o.want() && !o.pin()),
    isOut: (id: string): boolean => list().some((o) => o.id === id && o.want()),
    toggle(id: string): void {
      const o = ensure(id);
      settle(o, !untrack(o.want));
    },
    settle,
    ensure,
    /** The bar at the top took more or less room. */
    restack: stack,
    /** The press went nowhere: put away what `ensure` made for it. */
    discard(id: string): void {
      const o = find(id);
      if (o && !untrack(o.want) && !o.t.moving() && o.t.value() < 0.02) drop(o);
    },
    togglePin(o: Pull): void {
      o.setPin((v) => !v);
      savePins();
    },
    closeAll(alsoPinned: boolean): void {
      const keep = untrack(pins);
      for (const o of untrack(list)) if (untrack(o.want) && (alsoPinned || !untrack(o.pin))) settle(o, false);
      // Put away for the dashboard only: they come back when it closes.
      if (alsoPinned) setPins(keep);
    },
    restorePins(): void {
      const keep = untrack(pins).filter((id) => untrack(t.shelf).includes(id));
      for (const id of keep) {
        const o = ensure(id);
        o.setPin(true);
        if (!untrack(o.want)) settle(o, true);
      }
    },
    /** The screen or the shelf changed: no movement, just the right place. */
    relay(): void {
      const order = untrack(t.shelf);
      for (const o of untrack(list)) {
        if (!order.includes(o.id)) {
          drop(o);
          continue;
        }
        o.t.set(untrack(o.want) ? 1 : 0);
        measure(o);
      }
      savePins();
      stack();
      for (const o of untrack(list)) {
        o.y.set(o.goalY);
        o.t.set(o.t.value());
      }
      setRev((n) => n + 1);
    },
    /** Finger on the card. */
    drag: {
      start(o: Pull): number {
        const at = o.t.grab();
        stack();
        return at;
      },
      move(o: Pull, from: number, dx: number, dy: number): void {
        o.t.set(rubber(from - (untrack(t.L).phone ? dy : dx) / reach(o)));
      },
      end(o: Pull, vx: number, vy: number): void {
        const v = -(untrack(t.L).phone ? vy : vx) / reach(o);
        settle(o, pullLandsOpen(o.t.value(), v, untrack(o.want)), v);
      },
    },
    /** The card's own transform at `v`. */
    style(o: Pull, v: number): { transform: string } {
      const c = Math.max(0, v);
      const s = TUCKED + (1 - TUCKED) * Math.min(1, c);
      return { transform: `translate(${((1 - c) * o.dx).toFixed(2)}px, ${((1 - c) * o.dy).toFixed(2)}px) scale(${s.toFixed(4)})` };
    },
  };
}
export type Pulls = ReturnType<typeof createPulls>;
