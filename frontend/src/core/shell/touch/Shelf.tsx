// The shelf: up to seven values that are always on screen, and the way in to
// everything else. It lies on the panel, so it moves with it for free; its
// values travel to their own cards as the dashboard opens.

import Check from "lucide-solid/icons/check";
import MapPin from "lucide-solid/icons/map-pin";
import Menu from "lucide-solid/icons/menu";
import Minus from "lucide-solid/icons/minus";
import Plus from "lucide-solid/icons/plus";
import Wifi from "lucide-solid/icons/wifi";
import { createEffect, createMemo, createSignal, For, on, onCleanup, onMount, Show, untrack, type Component } from "solid-js";
import { prefersReducedMotion } from "../../media";
import { addToRow, moveInRow, removeFromRow, rowFull } from "../config";
import { bindDrag, longPress } from "../motion";
import { useValueEnv, ValueCard } from "../values";
import { ageText } from "../values/face";
import { before, placed, slotAt } from "./layout";
import { createPlacer } from "./placer";
import type { Pulls } from "./pulls";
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

export const Shelf: Component<{ t: Touch; pulls: Pulls; ref: (el: HTMLElement) => void }> = (p) => {
  const { t, pulls } = p;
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
      // Which way a card comes out follows the shelf's side.
      createEffect(() => {
        const phone = t.L().phone;
        let from = 0;
        onCleanup(
          bindDrag(outer, {
            axis: phone ? "y" : "x",
            filter: () => t.edit() === "" && !t.ctx.isOpen() && !t.ctx.open.moving(),
            canStart: () => t.edit() === "",
            onStart: () => (from = pulls.drag.start(pulls.ensure(id))),
            onMove: (d) => pulls.drag.move(pulls.ensure(id), from, d.dx, d.dy),
            onEnd: (d) => pulls.drag.end(pulls.ensure(id), d.vx, d.vy),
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
      <div ref={outer} class="ts-val" classList={{ "ts-lift": held() === id }} style={{ width: `${t.L().slot.w}px`, height: `${t.L().slot.h}px` }}>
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
                  t.ctx.setChrome((c) => moveInRow(c, "shelf", id, before(next, id)));
                  queueMicrotask(() => key.focus());
                }}
              >
                <Show when={inst()}>
                  {(i) => <ValueCard inst={i()} size="S" form="shelf" w={t.L().slot.w} h={t.L().slot.h} active={t.shelfLive} chrome={t.chrome} widgetReg={t.ctx.widgetReg} />}
                </Show>
              </button>
              <Show when={t.edit() === "shelf"}>
                <button type="button" class="ts-bdg ts-rm" aria-label={`Take ${t.nameOf(id)} off the shelf`} onClick={() => t.ctx.setChrome((c) => removeFromRow(c, "shelf", id))}>
                  <span><Minus size={15} /></span>
                </button>
              </Show>
            </div>
          </div>
        </div>
      </div>
    );
  };

  /** Edit mode: carry a value to another place on the shelf. */
  const bindReorder = (el: HTMLElement, id: string): (() => void) => {
    let from = { x: 0, y: 0 };
    let order: string[] = [];
    const finish = (vx: number, vy: number, keep: boolean): void => {
      const final = keep ? order : untrack(t.shelf);
      const goal = goals(final).get(id) ?? from;
      void placer.drop(id, goal, vx, vy);
      if (keep) t.ctx.setChrome((c) => moveInRow(c, "shelf", id, before(final, id)));
      setHeld(null);
      placer.place(goals(untrack(ids)), true);
    };
    return bindDrag(el, {
      axis: "both",
      filter: (e) => !(e.target as Element).closest(".ts-bdg"),
      canStart: () => t.edit() === "shelf",
      moving: () => t.edit() === "shelf" && placer.moving(id),
      onStart() {
        order = [...ids()];
        setHeld(id);
        from = placer.lift(id);
      },
      onMove(d) {
        const l = untrack(t.L);
        const x = from.x + d.dx;
        const y = from.y + d.dy;
        placer.drag(id, x, y);
        const at = slotAt(l, x + l.slot.w / 2, y + l.slot.h / 2);
        if (at === order.indexOf(id)) return;
        order = placed(order, id, at);
        placer.place(goals(order), true);
      },
      onEnd: (d) => finish(d.vx, d.vy, true),
      onCancel: () => finish(0, 0, false),
    });
  };

  return (
    <div ref={p.ref} class="ts-shelf" role="group" aria-label="Shelf" inert={t.ctx.isOpen()}>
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
  t.ctx.setChrome((c) => {
    if (!c.shell?.shelf.includes(id)) return addToRow(c, "shelf", id);
    // The last one stays: an empty shelf is hardly ever meant.
    return t.shelf().length > 1 ? removeFromRow(c, "shelf", id) : c;
  });
}

/** GPS and link: quiet when fine, plain words when not. */
const Health: Component<{ t: Touch }> = (p) => {
  const env = useValueEnv();
  const gps = createMemo<string | null>(() => {
    const s = p.t.ctx.gps();
    if (s === "fix") return null;
    const age = env.fixAge();
    return s === "stale" && age !== null ? ageText(age) : s === "stale" ? "Old" : s === "acquiring" ? "Wait" : "None";
  });
  const link = createMemo<string | null>(() => {
    if (p.t.ctx.link() === "connected") return null;
    const age = env.linkAge();
    return age === null ? "None" : ageText(age);
  });
  // Without the link nothing is known about the GPS either.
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

/** Everything on the shelf that is not a value. Fades as the panel opens. */
export const ShelfEnds: Component<{ t: Touch; menuOpen: boolean; onMenu: () => void }> = (p) => {
  const { t } = p;
  let el!: HTMLDivElement;
  onMount(() => onCleanup(t.ctx.open.track(el, (v) => ({ opacity: 1 - ramp(0, 0.3, v) }))));
  return (
    <div ref={el} class="ts-ends" style={{ width: t.L().phone ? "100%" : `${t.L().shelf}px` }} inert={t.ctx.isOpen()}>
      <Health t={t} />
      <Show when={!t.L().phone}>
        <div class="ts-foot">
          <ShelfButtons t={t} menuOpen={p.menuOpen} onMenu={p.onMenu} />
        </div>
      </Show>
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
    <button type="button" class="ts-ib" aria-label="Add a value to the shelf" disabled={rowFull(p.t.ctx.chrome(), "shelf")} onClick={() => addToShelf(p.t)}>
      <Plus size={22} />
    </button>
    <button type="button" class="ts-ib ts-on" aria-label="Done" onClick={() => p.t.setEdit("")}>
      <Check size={22} />
    </button>
  </Show>
);
