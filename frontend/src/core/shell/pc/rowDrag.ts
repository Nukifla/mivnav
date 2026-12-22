// Dragging one item along a row (the values, the page tabs). The row itself is
// laid out by the browser; while dragging, items are only shifted from there.

import type { Glider } from "./glide";
import { bindGesture, type Gesture } from "./gesture";
import { rowIndex } from "./layout";

export interface RowDrag {
  el: HTMLElement;
  id: string;
  /** What can change places with it, in order, itself included. */
  row: () => { id: string; el: HTMLElement }[];
  glider: Glider;
  can: (e: PointerEvent) => boolean;
  /** `before`: what it now stands in front of, null = last. */
  onDrop: (before: string | null) => void;
  onLift?: () => void;
  /** Let go or taken back. */
  onDone?: () => void;
}

export function bindRowDrag(o: RowDrag): Gesture {
  let row: { id: string; el: HTMLElement }[] = [];
  let boxes: { x: number; w: number }[] = [];
  let from = 0;
  let to = 0;
  let start = 0;

  /** Where item `i` starts when `from` stands at `to`. */
  const placeOf = (i: number): number => {
    if (from === to) return boxes[i]!.x;
    const gap = row.length > 1 ? boxes[1]!.x - boxes[0]!.x - boxes[0]!.w : 0;
    const order = row.map((_, k) => k).filter((k) => k !== from);
    order.splice(to, 0, from);
    let x = boxes[0]!.x;
    for (const k of order) {
      if (k === i) return x;
      x += boxes[k]!.w + gap;
    }
    return x;
  };
  const makeRoom = (): void =>
    o.glider.to(row.flatMap((r, i) => (i === from ? [] : [{ el: r.el, x: placeOf(i) - boxes[i]!.x, y: 0 }])));
  const settle = (): void => o.el.classList.remove("pc-lift");

  return bindGesture(o.el, {
    axis: "x",
    filter: o.can,
    onStart() {
      start = o.glider.hold(o.el).x;
      row = o.row();
      boxes = row.map((r) => ({ x: r.el.offsetLeft, w: r.el.offsetWidth }));
      from = to = Math.max(0, row.findIndex((r) => r.id === o.id));
      o.el.classList.add("pc-lift");
      o.onLift?.();
    },
    onMove(d) {
      const me = boxes[from]!;
      const last = boxes[boxes.length - 1]!;
      const x = Math.max(boxes[0]!.x - 6, Math.min(last.x + last.w - me.w + 6, me.x + start + d.dx));
      o.glider.place(o.el, x - me.x, 0);
      const next = rowIndex(boxes, from, x + me.w / 2);
      if (next === to) return;
      to = next;
      makeRoom();
    },
    onEnd(d) {
      o.onDone?.();
      if (from === to) {
        o.glider.to([{ el: o.el, x: 0, y: 0, v: { x: d.vx, y: 0 }, done: settle }]);
        return;
      }
      // The new order moves everything's own place; keep what is on the screen
      // where it is, then let it run home.
      const was = row.map((r, i) => boxes[i]!.x + o.glider.at(r.el).x);
      const home = row.map((_, i) => placeOf(i));
      const ids = row.map((r) => r.id).filter((id) => id !== o.id);
      o.onDrop(ids[to] ?? null);
      row.forEach((r, i) => o.glider.place(r.el, was[i]! - home[i]!, 0));
      o.glider.to(
        row.map((r, i) => (i === from ? { el: r.el, x: 0, y: 0, v: { x: d.vx, y: 0 }, done: settle } : { el: r.el, x: 0, y: 0 })),
      );
    },
    onCancel() {
      o.onDone?.();
      to = from;
      makeRoom();
      o.glider.to([{ el: o.el, x: 0, y: 0, done: settle }]);
    },
  });
}
