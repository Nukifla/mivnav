// One card on a page: its content, what editing adds to it, and pulling its
// corner to another size. The page (Page.tsx) decides where it goes.

import Minus from "lucide-solid/icons/minus";
import PanelBottom from "lucide-solid/icons/panel-bottom";
import PanelRight from "lucide-solid/icons/panel-right";
import Pencil from "lucide-solid/icons/pencil";
import { createEffect, createMemo, createSignal, For, on, onCleanup, onMount, Show, untrack, type Accessor, type Component } from "solid-js";
import { prefersReducedMotion } from "../../media";
import { sizeFor } from "../board/pack";
import { setSize, sizeOf, type Size } from "../config";
import { bindDrag, createMotion, SPRING, whenCalm, type Motion } from "../motion";
import { bindPress } from "../press";
import { ValueCard } from "../values";
import { sizePx } from "./layout";
import type { Placer } from "./placer";
import { numberSpot, toggleOnShelf } from "./Shelf";
import type { NumberSpot, Touch } from "./touch";

/** One size's content. Two of them exist while a card changes size. */
interface Face {
  size: Size;
  w: number;
  h: number;
}
const FADE_MS = 150;
const NEXT: Record<Size, Size> = { S: "M", M: "L", L: "S" };
const WORD: Record<Size, string> = { S: "small", M: "wide", L: "large" };

export interface CellApi {
  outer: HTMLElement;
  spot(): NumberSpot | null;
  size(): Size;
}

export interface PageCtx {
  t: Touch;
  tab: string;
  placer: Placer;
  live: Accessor<boolean>;
  /** 0 the page in view, 1 its neighbours, and so on. */
  rank(): number;
  cells: Map<string, CellApi>;
  held: Accessor<string | null>;
  /** A size being tried out: the others make room, nothing is stored yet. */
  trySize(id: string, size: Size | null): void;
  bindLift(id: string, el: HTMLElement): () => void;
  canEnlarge(): boolean;
  /** Show it as large as the cards pulled off the shelf. */
  enlarge(id: string): void;
  step(id: string, by: number): void;
  remove(id: string): void;
}

export const Cell: Component<{ c: PageCtx; id: string }> = (p) => {
  const { c, id } = p;
  const { t } = c;
  const inst = t.inst(id);
  const stored = createMemo(() => sizeOf(t.ctx.chrome(), c.tab, id));
  const dims = (size: Size) => sizePx(untrack(t.L), size);
  const [faces, setFaces] = createSignal<Face[]>([]);
  const [size, setShown] = createSignal<Size>(untrack(stored));
  const [free, setFree] = createSignal(false);
  // Off for a moment when editing starts, so a control being held lets go.
  const [blink, setBlink] = createSignal(false);
  const els = new Map<Face, HTMLElement>();
  const editing = () => t.edit() === "board";
  const mine = () => editing() && t.page() === c.tab;
  /** A large card is already as large as it gets. */
  const opens = () => t.edit() === "" && size() !== "L";

  let outer!: HTMLDivElement;
  let inner!: HTMLDivElement;
  let wig!: HTMLDivElement;
  let clip!: HTMLDivElement;
  let corner: HTMLButtonElement | undefined;
  let side: HTMLElement | undefined;

  const box = (w: number, h: number): void => {
    outer.style.width = `${w}px`;
    outer.style.height = `${h}px`;
  };
  const current = (): Face | undefined => untrack(faces).find((f) => f.size === untrack(size));

  /* ---- size: the box is cut to what the finger says, the content is ready ---- */

  // The box in hand, and the biggest it can get.
  let now = dims(untrack(size));
  let full = now;
  let run: Motion | null = null;

  const cut = (w: number, h: number): string => `inset(0px ${(full.w - w).toFixed(2)}px ${(full.h - h).toFixed(2)}px 0px round 20px)`;
  const show = (w: number, h: number): void => {
    now = { w, h };
    clip.style.clipPath = cut(w, h);
    if (side) side.style.transform = `translateX(${(w - full.w).toFixed(2)}px)`;
    if (corner) corner.style.transform = `translate(${(w - full.w).toFixed(2)}px, ${(h - full.h).toFixed(2)}px)`;
  };
  const loosen = (): void => {
    if (run) {
      const k = run.value();
      now = { w: a.w + (b.w - a.w) * k, h: a.h + (b.h - a.h) * k };
      run.dispose();
      run = null;
    }
    const l = dims("L");
    full = { w: l.w + 14, h: l.h + 14 };
    setFree(true);
    box(full.w, full.h);
    show(now.w, now.h);
  };
  let a = now;
  let b = now;
  const tighten = (vx = 0, vy = 0): void => {
    a = now;
    b = dims(untrack(size));
    const d = { w: b.w - a.w, h: b.h - a.h };
    const far = d.w * d.w + d.h * d.h;
    const m = (run = createMotion(0, SPRING.card));
    const at = (k: number) => ({ w: a.w + d.w * k, h: a.h + d.h * k });
    m.track(clip, (k) => ({ clipPath: cut(at(k).w, at(k).h) }));
    if (side) m.track(side, (k) => ({ transform: `translateX(${(at(k).w - full.w).toFixed(2)}px)` }));
    if (corner) m.track(corner, (k) => ({ transform: `translate(${(at(k).w - full.w).toFixed(2)}px, ${(at(k).h - full.h).toFixed(2)}px)` }));
    void m.to(1, { velocity: far > 1 ? (vx * d.w + vy * d.h) / far : 0 }).then(() => {
      if (run !== m) return;
      m.dispose();
      run = null;
      now = b;
      box(b.w, b.h);
      clip.style.clipPath = "";
      if (side) side.style.transform = "";
      if (corner) corner.style.transform = "";
      setFree(false);
      whenCalm(() => run || setFaces((l) => (l.length > 1 ? l.filter((f) => f.size === untrack(size)) : l)));
    });
  };

  /** Builds a size's content without showing it. */
  const prepare = (s: Size): Face => {
    const had = untrack(faces).find((f) => f.size === s);
    if (had) return had;
    const f: Face = { size: s, ...dims(s) };
    setFaces((l) => [...l, f]);
    const el = els.get(f);
    if (el) el.style.opacity = "0";
    return f;
  };
  const swap = (s: Size): void => {
    const was = current();
    const next = prepare(s);
    setShown(s);
    const fade = (f: Face | undefined, from: number, to: number): void => {
      const el = f && els.get(f);
      if (!el) return;
      const at = el.getAnimations().length ? parseFloat(getComputedStyle(el).opacity) : from;
      for (const x of el.getAnimations()) x.cancel();
      el.style.opacity = String(to);
      el.style.zIndex = to ? "1" : "";
      if (!prefersReducedMotion()) el.animate({ opacity: [at, to] }, { duration: FADE_MS, easing: "ease-out" });
    };
    if (was !== next) fade(was, 1, 0);
    fade(next, 0, 1);
  };

  // The stored size changed, here or on another tab.
  createEffect(
    on(stored, (s) => {
      if (s === untrack(size)) return;
      if (!faces().length || !untrack(c.live) || prefersReducedMotion()) {
        setShown(s);
        now = dims(s);
        box(now.w, now.h);
        if (untrack(faces).length) setFaces([{ size: s, ...now }]);
        return;
      }
      loosen();
      swap(s);
      tighten();
    }, { defer: true }),
  );
  // Another screen size: everything anew, nothing moves.
  createEffect(
    on(t.L, () => {
      const d = dims(untrack(size));
      const f = current();
      if (run) {
        run.dispose();
        run = null;
      }
      now = d;
      box(d.w, d.h);
      clip.style.clipPath = "";
      setFree(false);
      if (f && (f.w !== d.w || f.h !== d.h)) setFaces([{ size: f.size, ...d }]);
    }),
  );

  const bindCorner = (el: HTMLElement): (() => void) => {
    let from = now;
    let tried = untrack(size);
    const end = (vx: number, vy: number, keep: boolean): void => {
      if (!keep && tried !== untrack(stored)) swap((tried = untrack(stored)));
      tighten(vx, vy);
      if (keep) t.ctx.setChrome((cfg) => setSize(cfg, c.tab, id, tried));
      c.trySize(id, null);
    };
    // The other sizes are made on the press, so crossing a line only shows them.
    const press = (): void => {
      for (const s of ["M", "L", "S"] as const) t.ahead.add(() => void prepare(s), () => 0);
      t.ahead.hurry(0);
    };
    el.addEventListener("pointerdown", press);
    const off = bindDrag(el, {
      axis: "both",
      slop: 3,
      moving: () => run !== null,
      onStart() {
        loosen();
        from = now;
        tried = untrack(size);
        c.trySize(id, tried);
      },
      onMove(d) {
        const l = untrack(t.L);
        const s = dims("S");
        const max = dims("L");
        const w = Math.min(max.w + 14, Math.max(s.w * 0.9, from.w + d.dx));
        const h = Math.min(max.h + 14, Math.max(s.h * 0.9, from.h + d.dy));
        show(w, h);
        const next = sizeFor(w, h, l.cw, l.ch, l.gap, tried);
        if (next === tried) return;
        tried = next;
        swap(next);
        c.trySize(id, next);
      },
      onEnd: (d) => end(d.vx, d.vy, true),
      onCancel: () => end(0, 0, false),
    });
    return () => {
      off();
      el.removeEventListener("pointerdown", press);
    };
  };

  onMount(() => {
    box(now.w, now.h);
    c.placer.add(id, outer, inner);
    c.cells.set(id, {
      outer,
      spot: () => {
        const f = current();
        return numberSpot(f && els.get(f));
      },
      size,
    });
    onCleanup(() => {
      c.placer.remove(id);
      c.cells.delete(id);
      run?.dispose();
    });
    onCleanup(t.ahead.add(() => setFaces([{ size: untrack(size), ...dims(untrack(size)) }]), c.rank));
    createEffect(() => {
      if (mine()) onCleanup(c.bindLift(id, outer));
    });
    onCleanup(bindPress(outer, () => opens() && c.canEnlarge(), () => c.enlarge(id)));
    createEffect(
      on(editing, (e) => {
        if (!e || !untrack(inst)?.graphics?.body) return;
        setBlink(true);
        setBlink(false);
      }, { defer: true }),
    );
  });

  const onShelf = () => t.shelf().includes(id);
  // A value that needs a card's room is no use on the shelf.
  const canShelve = () => inst()?.needsRoom !== "board";
  const editable = () => {
    const w = t.chrome().dashboard.widgets[id];
    return !!w && !!t.ctx.widgetReg.byKind(w.kind)?.editable;
  };
  const name = () => inst()?.graphics?.name ?? inst()?.label ?? id;

  return (
    <div
      ref={outer}
      class="ts-cell"
      classList={{ "ts-lift": c.held() === id, "ts-free": free(), "ts-opens": opens() }}
      data-id={id}
      role="group"
      aria-label={mine() ? `${name()}. Arrow keys move it.` : name()}
      tabindex={mine() || opens() ? 0 : undefined}
      onKeyDown={(e) => {
        if (!mine() || e.target !== outer) return;
        const step = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 }[e.key];
        if (!step) return;
        e.preventDefault();
        c.step(id, step);
      }}
    >
      <div ref={inner} class="ts-in">
        <div ref={wig} class="ts-wig" style={{ "--ts-i": [...id].reduce((n, ch) => n + ch.charCodeAt(0), 0) % 5 }}>
          <i class="ts-shade" />
          <div ref={clip} class="ts-clip" inert={editing()}>
            <Show when={free() || faces().length === 0}>
              <i class="ts-plate" />
            </Show>
            <For each={faces()}>
              {(f) => (
                <div
                  ref={(el) => {
                    els.set(f, el);
                    onCleanup(() => els.delete(f));
                  }}
                  class="ts-face"
                >
                  <Show when={inst()}>
                    {(i) => (
                      <ValueCard inst={i()} size={f.size} form="card" w={f.w} h={f.h} active={() => c.live() && !blink() && f.size === size()} chrome={t.chrome} widgetReg={t.ctx.widgetReg} />
                    )}
                  </Show>
                </div>
              )}
            </For>
          </div>
          <Show when={mine()}>
            <button type="button" class="ts-bdg ts-rm" aria-label={`Remove ${name()}`} onClick={() => c.remove(id)}>
              <span><Minus size={17} /></span>
            </button>
            <Show when={canShelve()}>
              <button
                ref={(el) => {
                  side = el;
                  onCleanup(() => (side = undefined));
                }}
                type="button"
                class="ts-bdg ts-sf"
                aria-label={`${name()} on the shelf`}
                aria-pressed={onShelf()}
                disabled={!onShelf() && t.shelfFull()}
                title={!onShelf() && t.shelfFull() ? `The shelf is full, ${t.shelfMax()} values` : undefined}
                onClick={() => toggleOnShelf(t, id)}
              >
                <span><Show when={t.L().phone} fallback={<PanelRight size={17} />}><PanelBottom size={17} /></Show></span>
              </button>
            </Show>
            <Show when={editable()}>
              <button type="button" class="ts-bdg ts-ch" aria-label={`Change ${name()}`} onClick={() => t.setSheet({ kind: "change", id })}>
                <span><Pencil size={15} /></span>
              </button>
            </Show>
            <button
              ref={(el) => {
                corner = el;
                const off = bindCorner(el);
                onCleanup(() => {
                  off();
                  corner = undefined;
                });
              }}
              type="button"
              class="ts-bdg ts-rz"
              aria-label={`Size of ${name()}: ${WORD[stored()]}. Change to ${WORD[NEXT[stored()]]}.`}
              onClick={() => t.ctx.setChrome((cfg) => setSize(cfg, c.tab, id, NEXT[sizeOf(cfg, c.tab, id)]))}
            >
              <span>
                <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" aria-hidden="true">
                  <path d="M20 9v3a8 8 0 0 1-8 8H9" />
                </svg>
              </span>
            </button>
          </Show>
        </div>
      </div>
    </div>
  );
};
