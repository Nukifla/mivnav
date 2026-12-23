// What a phone's shelf shows and where: the values as text (./bar.ts places
// them), and how each travels between tab and card. The number on from there
// to its own card in the dashboard is the shelf's (./Shelf.tsx).

import MapPin from "lucide-solid/icons/map-pin";
import Wifi from "lucide-solid/icons/wifi";
import { createEffect, createMemo, createSignal, mapArray, on, onCleanup, onMount, Show, untrack, type Accessor, type Component } from "solid-js";
import { prefersReducedMotion } from "../../media";
import type { TrackStyle } from "../motion";
import { lerp, RULE_Y, showMore, UNIT_EM } from "../nav/layout";
import { kindOf, liveFace, useValueEnv } from "../values";
import { ageText, spoken, type Face } from "../values/face";
import { emWidth, isNumeric, shapeOf } from "../values/fit";
import { barGrown, barInset, LINE_H, MID, stands, tabOf, TAB_AGE_FS, TAB_MID, type BarText, type Stand, type Tab } from "./bar";
import { ramp, same, type Touch } from "./touch";

/** GPS or link, when something is wrong with it. */
export interface Health {
  kind: "gps" | "link";
  text: string;
}

/** Quiet when fine, plain words when not. */
export function createHealth(t: Touch): Accessor<Health | null> {
  const env = useValueEnv();
  return createMemo<Health | null>(
    () => {
      // Without the link nothing is known about the GPS either.
      if (t.ctx.link() !== "connected") {
        const age = env.linkAge();
        return { kind: "link", text: age === null ? "None" : ageText(age) };
      }
      const s = t.ctx.gps();
      if (s === "fix") return null;
      const age = env.fixAge();
      return { kind: "gps", text: s === "stale" ? (age === null ? "Old" : ageText(age)) : s === "acquiring" ? "Wait" : "None" };
    },
    null,
    { equals: (a, b) => a === b || (!!a && !!b && a.kind === b.kind && a.text === b.text) },
  );
}

/** Its icon, the gaps and the text. */
const chipWidth = (h: Health | null): number => (h ? Math.ceil(emWidth(h.text, 600) * 13) + 34 : 0);

/** A number keeps the room of its longer self this long, so 9.9 ↔ 10.0 does
 * not push its name to and fro. */
const HOLD_MS = 10_000;

/** Ages this near each other, in seconds, have one cause. */
const SAME_S = 5;

interface Entry {
  id: string;
  face: Accessor<Face>;
  text: Accessor<BarText>;
}

export interface Bar {
  health: Accessor<Health | null>;
  /** While a value is carried, the order it would have. */
  order: Accessor<readonly string[]>;
  setOrder(o: readonly string[] | null): void;
  entry(id: string): Entry | undefined;
  stand(id: string): Stand | undefined;
  tab: Accessor<Tab>;
  /** Changes with any of the places. */
  places: Accessor<unknown>;
  /** Left edge of a value's own part of the card, and its top. */
  slot(id: string): { x: number; y: number; w: number; h: number };
}

const NO_TAB: Tab = { w: 0, chip: 0, at: new Map() };

export function createBar(t: Touch): Bar {
  const env = useValueEnv();
  const health = createHealth(t);
  const phone = createMemo(() => t.L().phone);
  const [carried, setOrder] = createSignal<readonly string[] | null>(null);
  const order = createMemo<readonly string[]>(() => carried() ?? t.shelf(), [], { equals: same });

  const entries = createMemo(
    mapArray(
      () => (phone() ? t.shelf() : []),
      (id): Entry => {
        const inst = t.inst(id);
        const kind = createMemo(() => {
          const i = inst();
          return i ? kindOf(i, t.chrome(), t.ctx.widgetReg) : undefined;
        });
        const live = createMemo(() => {
          const i = inst();
          return i && liveFace(i, env, t.shelfLive, !!kind()?.userAdded);
        });
        const face = createMemo<Face>(() => {
          const f = live()?.() ?? { value: "—", unit: "", lines: false, missing: true, age: null, urgency: "" };
          // Nothing is missing: it needs the room of its card.
          return f.missing && kind()?.own ? { ...f, value: "Open", missing: false } : f;
        });
        let wide = "";
        let since = 0;
        const text = createMemo(
          (): BarText => {
            const f = face();
            const i = inst();
            const words = !f.lines && !isNumeric(f.value);
            const value = words && f.unit ? `${f.value} ${f.unit}` : f.value;
            if (!words && !f.lines) {
              const now = performance.now();
              if (!wide || !isNumeric(wide) || now - since > HOLD_MS || emWidth(f.value) >= emWidth(wide)) [wide, since] = [shapeOf(f.value), now];
            } else wide = "";
            // The mark tells the age of all that hangs on GPS or link.
            const told = health()?.kind === "link" || (health()?.kind === "gps" && Math.abs((f.age ?? 0) - (env.fixAge() ?? 0)) <= SAME_S);
            return {
              id,
              kind: f.lines ? "l" : words ? "t" : "n",
              value,
              widest: wide || undefined,
              unit: words ? "" : f.unit,
              name: t.nameOf(id),
              code: i?.graphics?.code,
              age: f.age !== null && !told ? ageText(f.age) : "",
              old: f.age !== null,
              tint: f.urgency !== "",
            };
          },
          undefined,
          // Every digit is as wide as the next, so a new number moves nothing.
          { equals: (a, b) => (a.kind === "t" || b.kind === "t" ? a.value === b.value : shapeOf(a.value) === shapeOf(b.value)) && shapeOf(a.age) === shapeOf(b.age) && (["kind", "widest", "unit", "name", "code", "old", "tint"] as const).every((k) => a[k] === b[k]) },
        );
        return { id, face, text };
      },
    ),
  );
  const entry = (id: string): Entry | undefined => entries().find((e) => e.id === id);
  const chip = createMemo(() => chipWidth(health()));
  const texts = createMemo(() => order().flatMap((id) => entry(id)?.text() ?? []));
  const w = createMemo(() => t.L().panel.w);
  const all = createMemo(() => stands(texts(), w(), chip()));
  const tab = createMemo<Tab>(() => (phone() && texts().length ? tabOf(texts(), all(), w(), chip()) : NO_TAB));
  return {
    health,
    order,
    setOrder,
    entry,
    stand: (id) => all()[texts().findIndex((x) => x.id === id)],
    tab,
    places: createMemo(() => [all(), tab()]),
    slot(id) {
      const l = t.L();
      const s = l.slots[order().indexOf(id)];
      return { x: s?.x ?? 0, y: s?.y ?? 0, w: s?.w ?? l.slot.w, h: s?.h ?? l.slot.h };
    },
  };
}

/* ---- from tab to card ---- */

const n2 = (x: number): string => String(Math.round(x * 100) / 100);
const move = (x: number, y: number, k: number): string => `translate(${n2(x)}px, ${n2(y)}px) scale(${k.toFixed(4)})`;

/** Everything a value's places depend on, taken at once. */
interface Places {
  s: Stand;
  slot: { x: number; y: number; w: number; h: number };
  tab: Tab;
  w: number;
}
/** Px in the card, and size against the card's own. */
interface At {
  x: number;
  y: number;
  k: number;
}

/** A number is centred on the middle of its row. */
const heightOf = (s: Stand): number => 2 * ((s.big ? MID.big : MID.small) - s.y);
/** A value that is not in the tab shrinks with the outline, whole rows alike. */
const shrink = (p: Places, a: number): number => 1 - (2 * barInset(p.w, p.tab.w, a)) / p.w;
const inward = (p: Places, x: number, y: number, half: number, a: number): At => {
  const k = shrink(p, a);
  return { x: barInset(p.w, p.tab.w, a) + x * k, y: y + half * (1 - k), k };
};
function numberAt(p: Places, id: string, a: number): At {
  const { s } = p;
  const o = p.tab.at.get(id);
  if (!o) return inward(p, s.x, s.y, heightOf(s) / 2, a);
  const half = (heightOf(s) * (o.fs / s.fs)) / 2;
  return { x: lerp(barInset(p.w, p.tab.w, 0) + o.x, s.x, a), y: lerp(TAB_MID - half, s.y, a), k: lerp(o.fs / s.fs, 1, a) };
}
function ageAt(p: Places, id: string, a: number): At {
  const { s } = p;
  const o = p.tab.at.get(id);
  if (!o) return inward(p, s.ax, s.ny, 7, a);
  const k = TAB_AGE_FS / 14;
  return { x: lerp(barInset(p.w, p.tab.w, 0) + o.x + o.v + 5, s.ax, a), y: lerp(TAB_MID - 7 * k + 1, s.ny, a), k: lerp(k, 1, a) };
}
/** The name keeps its distance from the number. */
function nameAt(p: Places, id: string, a: number): At {
  const at = numberAt(p, id, a);
  return { x: at.x + (p.s.nx - p.s.x) * at.k, y: at.y + (p.s.ny - p.s.y) * at.k, k: at.k };
}

const BLEED = 24;
/** The coloured plate: round the number in the tab, round the name too in the
 * card, and round the number alone again on the way to the dashboard. It goes
 * along with the number, and is cut to what it should cover. */
const plateAt = (p: Places, id: string, a: number): At => {
  const at = numberAt(p, id, a);
  return { x: at.x - p.s.x, y: at.y + (heightOf(p.s) * at.k) / 2 - (p.s.big ? MID.big : MID.small), k: 1 };
};
function plateClip(p: Places, id: string, a: number, up: boolean): string {
  const { s, slot, tab } = p;
  const at = numberAt(p, id, a);
  const o = tab.at.get(id);
  const full = up ? s.v : s.w;
  const by = plateAt(p, id, a);
  const right = at.x + (o ? lerp(o.v + 6, full + 8, a) : full * at.k + 8);
  const mid = s.big ? MID.big : MID.small;
  const half = lerp(o ? 13 : s.big ? 20 : 15, s.big ? 20 : 15, a);
  const left = at.x - lerp(6, 8, a) - by.x;
  const px = (v: number): string => `${n2(Math.max(0, v))}px`;
  return `inset(${px(mid - half - slot.y + BLEED)} ${px(slot.x + slot.w + BLEED - Math.min(right, p.w - 4) + by.x)} ${px(slot.y + slot.h + BLEED - mid - half)} ${px(left - slot.x + BLEED)} round ${n2(lerp(8, s.big ? 11 : 9, a))}px)`;
}

/** Follows `open` while the shelf is on its way to or from the tab, or there
 * (`Touch.bent`); above that each piece just stands at its place in the card.
 * `rest` writes what a piece still needs there. It must happen here: another
 * effect may run before this one clears the styles. */
export function follow(t: Touch, parts: readonly (readonly [HTMLElement, (v: number) => TrackStyle])[], rest?: () => void): void {
  createEffect(() => {
    if (!t.bent()) return;
    const offs = parts.map(([el, f]) => t.ctx.open.track(el, f));
    onCleanup(() => {
      offs.forEach((off) => off());
      for (const [el] of parts) el.style.transform = el.style.opacity = el.style.clipPath = "";
      untrack(() => rest?.());
    });
  });
}

const GLIDE: KeyframeAnimationOptions = { duration: 240, easing: "cubic-bezier(.2,.8,.3,1)" };
/** Something at rest got another place: from the old one to the new, on top of
 * the transform its motion gives it. */
function glide(el: Element, from: At, to: At): void {
  const [dx, dy, k] = [(from.x - to.x) / to.k, (from.y - to.y) / to.k, from.k / to.k];
  if (Math.abs(dx) + Math.abs(dy) < 0.5 && Math.abs(k - 1) < 0.01) return;
  el.animate({ transform: [move(dx, dy, k), move(0, 0, 1)] }, { ...GLIDE, composite: "add" });
}
/** Only what is standing still and in view glides. */
const still = (t: Touch): boolean => !t.ctx.open.moving() && t.ctx.open.value() <= 0.001 && !prefersReducedMotion() && !document.hidden;

/** One value. Built at its size in the card; a transform does the rest. */
export const BarValue: Component<{ t: Touch; bar: Bar; id: string; held: boolean }> = (p) => {
  const { t, bar, id } = p;
  let root!: HTMLDivElement;
  let num!: HTMLDivElement;
  let unit!: HTMLElement;
  let name!: HTMLElement;
  let age!: HTMLElement;
  let plate!: HTMLElement;
  // In the finger it stays as it was picked up.
  const places = createMemo<Places | undefined>((prev) => {
    if (p.held && prev) return prev;
    const s = bar.stand(id);
    return s ? { s, slot: bar.slot(id), tab: bar.tab(), w: t.L().panel.w } : prev;
  });
  const face = createMemo<Face | undefined>(() => bar.entry(id)?.face());
  const text = createMemo(() => bar.entry(id)?.text());
  const a = (v: number): number => barGrown(untrack(t.L), v);
  const none = { transform: move(0, 0, 1) };
  const from = (at: At, x: number, y: number): TrackStyle => ({ transform: move(at.x - x, at.y - y, at.k) });

  onMount(() => {
    const now = (): Places | undefined => untrack(places);
    const cutPlate = (): void => {
      const q = places();
      if (q) plate.style.clipPath = plateClip(q, id, 1, t.risen());
    };
    follow(t, [
      [root, (v) => ({ opacity: now()?.tab.at.has(id) ? 1 : showMore(a(v)) })],
      [num, (v) => {
        const q = now();
        return q ? from(numberAt(q, id, a(v)), q.s.x, q.s.y) : none;
      }],
      [unit, (v) => ({ transform: `scale(${lerp(now()?.tab.at.has(id) ? UNIT_EM / now()!.s.unit : 1, 1, a(v)).toFixed(4)})` })],
      [name, (v) => {
        const q = now();
        return { ...(q ? from(nameAt(q, id, a(v)), q.s.nx, q.s.ny) : none), opacity: showMore(a(v)) };
      }],
      [age, (v) => {
        const q = now();
        return q ? from(ageAt(q, id, a(v)), q.s.ax, q.s.ny) : none;
      }],
      [plate, (v) => {
        const q = now();
        if (!q) return { ...none, clipPath: "inset(0px 0px 0px 0px round 0px)" };
        return { ...from(plateAt(q, id, a(v)), 0, 0), clipPath: plateClip(q, id, a(v), false) };
      }],
    ], cutPlate);
    createEffect(() => {
      if (!t.bent()) cutPlate();
    });
    createEffect(
      on(places, (q, old) => {
        if (!q || !old || q === old || !still(t)) return;
        const k = a(t.ctx.open.value());
        if (k < 1 && !old.tab.at.has(id) && q.tab.at.has(id)) return void root.animate({ opacity: [0, 1] }, GLIDE);
        // Relative to its own part of the card, which slides by itself.
        const rel = (at: At, o: Places, base: number): At => ({ x: at.x - o.slot.x, y: at.y - o.slot.y, k: at.k * base });
        glide(num, rel(numberAt(old, id, k), old, old.s.fs), rel(numberAt(q, id, k), q, q.s.fs));
        const mid = (o: Places): At => {
          const at = plateAt(o, id, k);
          return { x: at.x + o.s.x - o.slot.x, y: at.y + (o.s.big ? MID.big : MID.small) - o.slot.y, k: 1 };
        };
        glide(plate, mid(old), mid(q));
        glide(name, rel(nameAt(old, id, k), old, 1), rel(nameAt(q, id, k), q, 1));
      }),
    );
  });

  const px = (v: number | undefined): string => `${Math.round((v ?? 0) * 100) / 100}px`;
  const s = () => places()?.s;
  const slot = () => places()?.slot ?? { x: 0, y: 0, w: 0, h: 0 };
  return (
    <div
      ref={root}
      class="vc"
      data-form="bar"
      data-u={face()?.urgency || undefined}
      classList={{ "vc-old": text()?.old, "vc-none": face()?.missing }}
      role="img"
      aria-label={spoken(text()?.name ?? id, face() ?? { value: "", unit: "", lines: false, missing: true, age: null, urgency: "" })}
    >
      <i ref={plate} class="ts-pl" />
      <div
        ref={num}
        class="vc-nm"
        data-kind={text()?.kind}
        style={{ left: px((s()?.x ?? 0) - slot().x), top: px((s()?.y ?? 0) - slot().y), "font-size": px(s()?.fs), "--lh": `${LINE_H[text()?.kind ?? "n"]}` }}
      >
        <b>{text()?.kind === "t" ? s()?.text : face()?.value}</b>
        <small ref={unit} style={{ "font-size": `${s()?.unit ?? UNIT_EM}em` }}>
          {text()?.unit}
        </small>
      </div>
      <span ref={name} class="ts-nm" title={s() && s()!.name !== text()?.name ? text()?.name : undefined} style={{ left: px((s()?.nx ?? 0) - slot().x), top: px((s()?.ny ?? 0) - slot().y), width: px(Math.ceil(s()?.nw ?? 0)) }}>
        {s()?.name}
      </span>
      <em ref={age} class="ts-age" style={{ left: px((s()?.ax ?? 0) - slot().x), top: px((s()?.ny ?? 0) - slot().y) }}>
        {text()?.age ? ageText(face()?.age ?? 0) : ""}
      </em>
    </div>
  );
};

const Mark: Component<{ h: Health }> = (p) => (
  <span class="ts-bad" aria-label={p.h.kind === "gps" ? `GPS: ${p.h.text}` : `No contact with the boat: ${p.h.text}`}>
    <Show when={p.h.kind === "gps"} fallback={<Wifi size={15} aria-hidden="true" />}>
      <MapPin size={15} aria-hidden="true" />
    </Show>
    {p.h.text}
  </span>
);

/** The hairline, and the mark for GPS and link: one in the tab, one in the
 * card, so it never has to cross a number. */
export const BarEnds: Component<{ t: Touch; bar: Bar }> = (p) => {
  const { t, bar } = p;
  let rule!: HTMLElement;
  let low!: HTMLDivElement;
  let high!: HTMLDivElement;
  const w = (): number => t.L().panel.w;
  onMount(() => {
    const a = (v: number): number => barGrown(untrack(t.L), v);
    follow(t, [
      [rule, (v) => {
        const all = untrack(w);
        const inset = barInset(all, untrack(bar.tab).w, a(v));
        return { transform: `scaleX(${((all - 2 * inset - 28) / (all - 28)).toFixed(4)})`, opacity: showMore(a(v)) };
      }],
      [low, (v) => ({ opacity: 1 - ramp(0, 0.2, a(v)) })],
      [high, (v) => ({ opacity: ramp(0.7, 1, a(v)) })],
    ]);
  });
  return (
    <>
      <i ref={rule} class="ts-rule" style={{ top: `${RULE_Y}px` }} hidden={bar.order().length < 3} />
      <div class="ts-marks" role="status">
        <div ref={low} class="ts-low" aria-hidden={!t.ctx.tucked() || t.ctx.isOpen()} style={{ left: `${barInset(w(), bar.tab().w, 0) + bar.tab().chip}px`, top: `${TAB_MID - 11}px` }}>
          <Show when={bar.health()}>{(h) => <Mark h={h()} />}</Show>
        </div>
        <div ref={high} aria-hidden={t.ctx.tucked() || t.ctx.isOpen()} style={{ right: "14px", top: "5px" }}>
          <Show when={bar.health()}>{(h) => <Mark h={h()} />}</Show>
        </div>
      </div>
    </>
  );
};

/** The outline: two nested boxes cut the card to the tab's width and the rest
 * moves back, so nothing in it seems to move (as nav/NavBar.tsx). */
export function bindOutline(t: Touch, bar: Bar, el: { left: HTMLElement; right: HTMLElement; body: HTMLElement }): void {
  const inset = (v: number): number => barInset(untrack(t.L).panel.w, untrack(bar.tab).w, barGrown(untrack(t.L), v));
  const x = (k: number) => (v: number): TrackStyle => ({ transform: `translate3d(${n2(k * inset(v))}px, 0px, 0)` });
  follow(t, [[el.left, x(1)], [el.right, x(-2)], [el.body, x(1)]]);
  glideOut(t, bar, [[el.left, 1], [el.right, -2], [el.body, 1]]);
}
/** Another width of the tab: the values glide, so must its edges. */
function glideOut(t: Touch, bar: Bar, parts: readonly (readonly [HTMLElement, number])[]): void {
  createEffect(
    on(
      () => bar.tab().w,
      (w, old) => {
        if (!old || !w || !still(t)) return;
        const d = ((w - old) / 2) * (1 - barGrown(untrack(t.L), t.ctx.open.value()));
        for (const [e, k] of parts) glide(e, { x: d * k, y: 0, k: 1 }, { x: 0, y: 0, k: 1 });
      },
      { defer: true },
    ),
  );
}

/** Its shadow: two halves that slide under a cut in the middle. */
export const BarShade: Component<{ t: Touch; bar: Bar }> = (p) => {
  const { t, bar } = p;
  let l!: HTMLElement;
  let r!: HTMLElement;
  onMount(() => {
    const x = (k: number) => (v: number): TrackStyle => ({ transform: `translate3d(${n2(k * barInset(untrack(t.L).panel.w, untrack(bar.tab).w, barGrown(untrack(t.L), v)))}px, 0px, 0)` });
    follow(t, [[l, x(1)], [r, x(-1)]]);
    glideOut(t, bar, [[l, 1], [r, -1]]);
  });
  return (
    <>
      <div class="ts-half" data-side="l"><i ref={l} /></div>
      <div class="ts-half" data-side="r"><i ref={r} /></div>
    </>
  );
};

