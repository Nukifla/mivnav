// Dragging a stop to another place in the timetable, and rows gliding to their
// new place after any change. Rows are laid out by the browser; everything here
// is a shift from there, so nothing is measured while something moves.

import { bindDrag } from "../../../../../frontend/src/core/shell/motion";
import { createGlider } from "../../../../../frontend/src/core/shell/pc/glide";
import { aside, rowAt, rowTop } from "./layout";

/** This close to an end of the list, a held row scrolls it. */
const EDGE_PX = 34;
const EDGE_SPEED = 420;

export interface ReorderDeps {
  list: HTMLElement;
  scroller: HTMLElement;
  /** Row elements by stop id, in the plan's order. */
  ids: () => readonly string[];
  move: (from: number, to: number) => void;
  /** Before it is measured: shut what is open in a row. */
  onLift: () => void;
}

export interface Reorder {
  bind(handle: HTMLElement, id: string, can: (e: PointerEvent) => boolean): () => void;
  add(id: string, el: HTMLElement): () => void;
  /** The order changed: glide from the old places. */
  changed(was: readonly string[], now: readonly string[], animate: boolean): void;
  dispose(): void;
}

export function createReorder(o: ReorderDeps): Reorder {
  const rows = new Map<string, HTMLElement>();
  const glider = createGlider();
  let first = 0;
  let row = 0;
  let dropped = false;

  const measure = (): void => {
    const all = o.ids();
    const head = rows.get(all[0] ?? "");
    const next = rows.get(all[1] ?? "");
    first = head?.offsetHeight ?? 0;
    row = next ? (next.querySelector<HTMLElement>(".ps-main")?.offsetHeight ?? next.offsetHeight) : 0;
  };

  return {
    add(id, el) {
      rows.set(id, el);
      return () => {
        rows.delete(id);
        glider.forget(el);
      };
    },
    bind(handle, id, can) {
      let from = 0;
      let to = 0;
      let grabbed = 0;
      let scrolled = 0;
      let start = 0;
      let most = 0;
      let box = { top: 0, bottom: 0 };
      let y = 0;
      let dy = 0;
      let frame = 0;
      let el!: HTMLElement;

      const place = (): void => {
        const n = o.ids().length;
        const home = rowTop(from, first, row);
        const top = Math.max(first - 6, Math.min(first + (n - 2) * row + 6, home + grabbed + dy + scrolled - start));
        glider.place(el, 0, top - home);
        const next = rowAt(top + row / 2, first, row, n);
        if (next === to) return;
        to = next;
        glider.to(o.ids().flatMap((q, i) => (i === from || i === 0 ? [] : [{ el: rows.get(q)!, x: 0, y: aside(i, from, to, row) }])));
      };
      const edge = (last: number) => (now: number): void => {
        const way = y < box.top + EDGE_PX ? -1 : y > box.bottom - EDGE_PX ? 1 : 0;
        const next = Math.max(0, Math.min(most, scrolled + (way * EDGE_SPEED * Math.min(50, now - last)) / 1000));
        if (way && next !== scrolled) {
          scrolled = next;
          o.scroller.scrollTop = next;
          place();
        }
        frame = requestAnimationFrame(edge(now));
      };
      const settle = (): void => el.classList.remove("lift");
      const stop = (): void => {
        cancelAnimationFrame(frame);
        o.list.classList.remove("moving");
      };

      return bindDrag(handle, {
        axis: "y",
        slop: 4,
        filter: can,
        onStart() {
          o.onLift();
          measure();
          el = rows.get(id)!;
          from = to = o.ids().indexOf(id);
          grabbed = glider.hold(el).y;
          const r = o.scroller.getBoundingClientRect();
          box = { top: r.top, bottom: r.bottom };
          start = scrolled = o.scroller.scrollTop;
          most = o.scroller.scrollHeight - o.scroller.clientHeight;
          el.classList.add("lift");
          o.list.classList.add("moving");
          frame = requestAnimationFrame((t) => edge(t)(t));
        },
        onMove(d) {
          y = d.y;
          dy = d.dy;
          place();
        },
        onEnd(d) {
          stop();
          if (from === to) {
            glider.to([{ el, x: 0, y: 0, v: { x: 0, y: d.vy }, done: settle }]);
            return;
          }
          const ids = o.ids().slice();
          const seen = ids.map((q, i) => rowTop(i, first, row) + glider.at(rows.get(q)!).y);
          dropped = true;
          o.move(from, to);
          dropped = false;
          const now = o.ids();
          ids.forEach((q, i) => {
            const it = rows.get(q);
            if (it) glider.place(it, 0, seen[i]! - rowTop(now.indexOf(q), first, row));
          });
          glider.to(
            ids.flatMap((q) => {
              const it = rows.get(q);
              return !it ? [] : it === el ? [{ el: it, x: 0, y: 0, v: { x: 0, y: d.vy }, done: settle }] : [{ el: it, x: 0, y: 0 }];
            }),
          );
        },
        onCancel() {
          stop();
          glider.to(o.ids().map((q) => ({ el: rows.get(q)!, x: 0, y: 0, done: q === id ? settle : undefined })));
        },
      });
    },
    changed(was, now, animate) {
      if (dropped) return;
      if (!animate) {
        for (const el of rows.values()) glider.place(el, 0, 0);
        return;
      }
      measure();
      const moves: { el: HTMLElement; x: number; y: number }[] = [];
      for (const [i, id] of now.entries()) {
        const el = rows.get(id);
        const old = was.indexOf(id);
        if (!el) continue;
        if (old < 0) {
          el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 180 });
          continue;
        }
        const by = rowTop(old, first, row) - rowTop(i, first, row);
        if (by === 0) continue;
        glider.place(el, 0, by + glider.at(el).y);
        moves.push({ el, x: 0, y: 0 });
      }
      if (moves.length) glider.to(moves);
    },
    dispose: () => glider.dispose(),
  };
}
