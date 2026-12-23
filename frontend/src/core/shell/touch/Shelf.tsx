// The shelf: up to seven values (five on a phone) that are always on screen, and the way in to
// everything else. It lies on the panel, so it moves with it for free; its
// values travel to their own cards as the dashboard opens.

import Check from "lucide-solid/icons/check";
import MapPin from "lucide-solid/icons/map-pin";
import Menu from "lucide-solid/icons/menu";
import Minus from "lucide-solid/icons/minus";
import Plus from "lucide-solid/icons/plus";
import Wifi from "lucide-solid/icons/wifi";
import { batch, createEffect, createMemo, createSignal, For, on, onCleanup, onMount, Show, untrack, type Component } from "solid-js";
import { prefersReducedMotion } from "../../media";
import { addToRow, moveInRow, removeFromRow } from "../config";
import { bindDrag, longPress } from "../motion";
import { ValueCard } from "../values";
import { before, placed, slotAt } from "./layout";
import { createPlacer } from "./placer";
import type { Pulls } from "./pulls";
import { BarValue, createHealth, type Bar } from "./shelfBar";
import { buzz, LONG_PRESS_MS, ramp, same, type NumberSpot, type Touch } from "./touch";

/** Reads a number's place from the styles the card wrote itself: no layout. */
export function numberSpot(root: HTMLElement | undefined): NumberSpot | null {
  const n = root?.querySelector<HTMLElement>(".vc-nm");
  const fs = n ? parseFloat(n.style.fontSize) : NaN;
  if (!n || !(fs > 0)) return null;
  return { x: parseFloat(n.style.left) || 0, y: parseFloat(n.style.top) || 0, fs };
}

interface Aim {
  dx: number;
  dy: number;
  k: number;
}

export const Shelf: Component<{ t: Touch; pulls: Pulls; bar: Bar; ref: (el: HTMLElement) => void }> = (p) => {
  const { t, pulls, bar } = p;
  const placer = createPlacer();
  onCleanup(placer.dispose);
  const roots = new Map<string, HTMLElement>();
  const aims = new Map<string, Aim>();
  const [held, setHeld] = createSignal<string | null>(null);

  // A change from elsewhere waits while a value is in the finger.
  const ids = createMemo<string[]>((prev) => (held() !== null ? prev : t.shelf()), [], { equals: same });
  const goals = (order: readonly string[]) => new Map(order.map((id, i) => [id, untrack(t.L).slots[i] ?? { x: 0, y: 0 }] as const));

  // Where each value's own card shows the same number.
  const takeAim = (): void => {
    aims.clear();
    const page = t.pages.get(untrack(t.page));
    if (!page) return;
    for (const id of untrack(ids)) {
      const to = page.spot(id, t.nameOf(id));
      const from = numberSpot(roots.get(id));
      if (!to || !from || !placer.has(id)) continue;
      const at = placer.at(id);
      const k = to.fs / from.fs;
      aims.set(id, { k, dx: to.x - from.x * k - at.x, dy: to.y - from.y * k - at.y });
    }
  };
  t.onBegin(takeAim);
  createEffect(on(bar.places, () => untrack(t.bent) && t.redo(), { defer: true }));

  let first = true;
  createEffect(
    on([ids, t.L], ([order]) => {
      const calm = first || prefersReducedMotion() || untrack(t.edit) !== "shelf";
      first = false;
      placer.place(goals(order), !calm);
    }),
  );

  const ShelfValue: Component<{ id: string }> = (q) => {
    const id = q.id;
    const inst = t.inst(id);
    let outer!: HTMLDivElement;
    let inner!: HTMLDivElement;
    let go!: HTMLDivElement;
    let key!: HTMLButtonElement;
    // On a phone each place has its own size; in the finger it keeps the last.
    // A badge reaches over the next value, so while editing the first is on top.
    const box = createMemo<{ w: number; h: number; badge?: number }>((prev) => {
      if (!t.L().phone) return t.L().slot;
      return held() === id && prev ? prev : { ...bar.slot(id), badge: badgeX(id) };
    });
    onMount(() => {
      placer.add(id, outer, inner);
      roots.set(id, key);
      onCleanup(() => {
        placer.remove(id);
        roots.delete(id);
      });
      onCleanup(
        t.ctx.open.track(go, (v) => {
          const q = Math.min(1, Math.max(0, v));
          const a = aims.get(id);
          if (!a) return { transform: "translate(0px, 0px) scale(1)", opacity: 1 - ramp(0, 0.4, q) };
          const e = ramp(0, 0.76, q);
          return {
            transform: `translate(${(a.dx * e).toFixed(2)}px, ${(a.dy * e).toFixed(2)}px) scale(${(1 + (a.k - 1) * e).toFixed(4)})`,
            opacity: 1 - ramp(0.72, 0.96, q),
          };
        }),
      );
      // A swipe opens the dashboard, as anywhere on the shelf; a tap brings out
      // the value's own card. Bound here and not on the panel, so this element
      // keeps the pointer and hears it go up.
      createEffect(() => {
        void t.L().phone;
        onCleanup(
          t.bindOpen(outer, {
            filter: () => t.edit() === "" && !t.ctx.isOpen() && !t.ctx.open.moving(),
            canStart: () => t.edit() === "",
          }),
        );
        onCleanup(bindReorder(outer, id));
        outer.style.touchAction = "none";
      });
      onCleanup(
        longPress(outer, LONG_PRESS_MS, () => {
          if (t.edit() || t.ctx.isOpen()) return;
          pulls.discard(id);
          pulls.closeAll(false);
          buzz();
          t.setEdit("shelf");
        }),
      );
      const press = (): void => {
        if (t.edit() === "" && !t.ctx.isOpen()) pulls.ensure(id);
      };
      const gone = (): void => pulls.discard(id);
      outer.addEventListener("pointerdown", press);
      // After the drag and the click have had their say.
      outer.addEventListener("pointerup", () => setTimeout(gone, 60));
      outer.addEventListener("pointercancel", () => setTimeout(gone, 60));
    });
    return (
      <div ref={outer} class="ts-val" classList={{ "ts-lift": held() === id }} style={{ width: `${box().w}px`, height: `${box().h}px`, "z-index": box().badge !== undefined && t.edit() === "shelf" && held() !== id ? 7 - bar.order().indexOf(id) : undefined }}>
        <div ref={inner}>
          <div ref={go} class="ts-go">
            <div class="ts-wig" classList={{ "vc-sel": pulls.isOut(id) }} style={{ "--ts-i": ids().indexOf(id) % 5 }}>
              <button
                ref={key}
                type="button"
                class="ts-key"
                aria-expanded={t.edit() === "shelf" ? undefined : pulls.isOut(id)}
                onClick={() => t.edit() === "" && pulls.toggle(id)}
                onKeyDown={(e) => {
                  if (t.edit() !== "shelf") return;
                  const step = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 }[e.key];
                  if (!step) return;
                  e.preventDefault();
                  const next = placed(ids(), id, ids().indexOf(id) + step);
                  t.changeShelf((c) => moveInRow(c, "shelf", id, before(next, id)));
                  queueMicrotask(() => key.focus());
                }}
              >
                <Show when={t.L().phone}>
                  <BarValue t={t} bar={bar} id={id} held={held() === id} />
                </Show>
                <Show when={!t.L().phone && inst()}>
                  {(i) => <ValueCard inst={i()} size="S" form="shelf" w={t.L().slot.w} h={t.L().slot.h} active={t.shelfLive} chrome={t.chrome} widgetReg={t.ctx.widgetReg} />}
                </Show>
              </button>
              <Show when={t.edit() === "shelf"}>
                <button type="button" class="ts-bdg ts-rm" style={box().badge === undefined ? undefined : { left: `${box().badge}px` }} aria-label={`Take ${t.nameOf(id)} off the shelf`} onClick={() => t.changeShelf((c) => removeFromRow(c, "shelf", id))}>
                  <span><Minus size={15} /></span>
                </button>
              </Show>
            </div>
          </div>
        </div>
      </div>
    );
  };

  /** The badge that takes it off stands at the end of its name, or of its
   * column, clear of the next name. */
  const badgeX = (id: string): number => {
    const s = bar.stand(id);
    const q = bar.slot(id);
    if (bar.order().length > 2) return Math.min(q.x + q.w - 8, t.L().panel.w - 18) - q.x - 22;
    return s ? Math.min(s.x + s.w + 2, t.L().panel.w - 18) - bar.slot(id).x - 22 : 0;
  };

  /** Edit mode: carry a value to another place on the shelf. */
  const bindReorder = (el: HTMLElement, id: string): (() => void) => {
    let from = { x: 0, y: 0 };
    let order: string[] = [];
    let mid = { x: 0, y: 0 };
    const finish = (vx: number, vy: number, keep: boolean): void => {
      const final = keep ? order : untrack(t.shelf);
      const goal = goals(final).get(id) ?? from;
      void placer.drop(id, goal, vx, vy);
      if (keep) t.changeShelf((c) => moveInRow(c, "shelf", id, before(final, id)));
      batch(() => {
        setHeld(null);
        bar.setOrder(null);
      });
      placer.place(goals(untrack(ids)), true);
    };
    return bindDrag(el, {
      axis: "both",
      filter: (e) => !(e.target as Element).closest(".ts-bdg"),
      canStart: () => t.edit() === "shelf",
      moving: () => t.edit() === "shelf" && placer.moving(id),
      onStart() {
        order = [...ids()];
        const l = untrack(t.L);
        const s = untrack(() => bar.stand(id));
        const q = untrack(() => bar.slot(id));
        // On a phone the values are narrower than their part of the shelf.
        mid = l.phone && s ? { x: s.x + s.w / 2 - q.x, y: q.h / 2 } : { x: l.slot.w / 2, y: l.slot.h / 2 };
        setHeld(id);
        from = placer.lift(id);
      },
      onMove(d) {
        const l = untrack(t.L);
        const x = from.x + d.dx;
        const y = from.y + d.dy;
        placer.drag(id, x, y);
        const at = slotAt(l, x + mid.x, y + mid.y);
        if (at === order.indexOf(id)) return;
        order = placed(order, id, at);
        placer.place(goals(order), true);
        if (l.phone) bar.setOrder(order);
      },
      onEnd: (d) => finish(d.vx, d.vy, true),
      onCancel: () => finish(0, 0, false),
    });
  };

  return (
    <div ref={p.ref} class="ts-shelf" role="group" aria-label="Shelf" inert={t.ctx.isOpen() || t.ctx.tucked()}>
      <For each={ids()}>{(id) => <ShelfValue id={id} />}</For>
      <Show when={ids().length === 0}>
        <button ref={(el) => onCleanup(t.ctx.open.track(el, (v) => ({ opacity: 1 - ramp(0, 0.3, v) })))} type="button" class="ts-none" onClick={() => addToShelf(t)}>
          <Plus size={22} />
          Add
        </button>
      </Show>
    </div>
  );
};

/** The values to choose from are in the dashboard, so it opens for it. */
export function addToShelf(t: Touch): void {
  t.setEdit("");
  t.open(true);
  t.setSheet({ kind: "shelf" });
}

export function toggleOnShelf(t: Touch, id: string): void {
  t.changeShelf((c) => {
    if (!c.shell?.shelf.includes(id)) return addToRow(c, "shelf", id);
    // The last one stays: an empty shelf is hardly ever meant.
    return t.shelf().length > 1 ? removeFromRow(c, "shelf", id) : c;
  });
}

/** GPS and link on a side shelf. */
const Health: Component<{ t: Touch }> = (p) => {
  const bad = createHealth(p.t);
  const gps = (): string | null => (bad()?.kind === "gps" ? bad()!.text : null);
  const link = (): string | null => (bad()?.kind === "link" ? bad()!.text : null);
  return (
    <div class="ts-health" role="status">
      <Show when={link() === null} fallback={<LinkBad text={link() ?? ""} />}>
        <span classList={{ "ts-bad": gps() !== null }} aria-label={gps() === null ? "GPS OK" : `GPS: ${gps()}`}>
          <MapPin size={gps() === null ? 17 : 15} aria-hidden="true" />
          <Show when={gps() !== null}>{gps()}</Show>
        </span>
        <Show when={gps() === null}>
          <span aria-label="Connected to the boat">
            <Wifi size={18} aria-hidden="true" />
          </span>
        </Show>
      </Show>
    </div>
  );
};
const LinkBad: Component<{ text: string }> = (p) => (
  <span class="ts-bad" aria-label={`No contact with the boat: ${p.text}`}>
    <Wifi size={15} aria-hidden="true" />
    {p.text}
  </span>
);

/** Everything on a side shelf that is not a value. Fades as the panel opens. */
export const ShelfEnds: Component<{ t: Touch; menuOpen: boolean; onMenu: () => void }> = (p) => {
  const { t } = p;
  let el!: HTMLDivElement;
  onMount(() => onCleanup(t.ctx.open.track(el, (v) => ({ opacity: 1 - ramp(0, 0.3, v) }))));
  return (
    <div ref={el} class="ts-ends" style={{ width: `${t.L().shelf}px` }} inert={t.ctx.isOpen()}>
      <Health t={t} />
      <div class="ts-foot">
        <ShelfButtons t={t} menuOpen={p.menuOpen} onMenu={p.onMenu} />
      </div>
    </div>
  );
};

/** On a phone the menu's own button stands among the chart's. */
export const ShelfButtons: Component<{ t: Touch; menuOpen: boolean; onMenu: () => void }> = (p) => (
  <Show
    when={p.t.edit() === "shelf"}
    fallback={
      <button type="button" class="ts-ib" data-ts-menu aria-label="Menu" aria-haspopup="menu" aria-expanded={p.menuOpen} onClick={() => p.onMenu()}>
        <Menu size={24} />
      </button>
    }
  >
    <button type="button" class="ts-ib" aria-label="Add a value to the shelf" disabled={p.t.shelfFull()} onClick={() => addToShelf(p.t)}>
      <Plus size={22} />
    </button>
    <button type="button" class="ts-ib ts-on" aria-label="Done" onClick={() => p.t.setEdit("")}>
      <Check size={22} />
    </button>
  </Show>
);
