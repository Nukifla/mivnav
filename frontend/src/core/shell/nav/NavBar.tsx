// What the first bar says: the followed route, or the anchor. Its frame, its
// place and its movement are the bars' own (bars/).
//
// Everything is built once at full size and only moved, scaled and faded: the
// arrow and the numbers travel between their places in the tab and in the bar.

import { createMemo, Match, onMount, Show, Switch, untrack, type Accessor, type Component } from "solid-js";
import { NAV, type Bars } from "../bars/bars";
import { Frame } from "../bars/Frame";
import type { Pose } from "../bars/layout";
import { emWidth } from "../values/fit";
import { AnchorButtons, AnchorDetail } from "./AnchorDetail";
import { headView, isNear, tabNote, type HeadView, type TabNote } from "./head";
import { Glyph } from "./icons";
import { clamp, lerp, RULE_Y, showLess, showMore, TAB_FS, TAB_X, UNIT_EM, UNIT_GAP, type Geo } from "./layout";
import { NavLine } from "./NavLine";
import { RouteButtons, RouteDetail } from "./RouteDetail";
import type { NavSource } from "./types";
import "./nav.css";

const LABEL = ["Show the bar", "Show everything in the bar", "Show less of the bar"] as const;
/** The arrow's box is laid out this wide, and cut to what is wanted. */
const BOX = 100;

const n = (x: number) => String(Math.round(x * 1000) / 1000);
const move = (x: number, y: number, s = 1) => `translate3d(${n(x)}px,${n(y)}px,0) scale(${n(s)})`;

export const NavBar: Component<{ bars: Bars; src: NavSource; point: (i: number | null) => void }> = (p) => {
  const { bars } = p;
  const src = () => p.src;
  const fixed = () => bars.fixed(NAV);
  const geo = createMemo<Geo>((prev) => fixed()?.geo ?? prev, undefined as unknown as Geo);
  const size = () => bars.size(NAV);
  const live = () => bars.live(NAV);
  const goes = (s: 0 | 1 | 2) => bars.set(NAV, s);

  const head = createMemo<HeadView>(() => headView(src(), { short: geo().two || geo().w < 600, narrow: geo().narrow }));
  const note = createMemo<TabNote | null>(() => tabNote(src()));
  /** How much of it fits the tab; an open bar keeps what the tab had. */
  const level = createMemo<number>((prev) => ((fixed()?.level ?? 4) === 4 ? prev : fixed()!.level), 3);
  const noteSize = createMemo(() => {
    const it = note();
    if (!it) return 14;
    // Value and note share 180 px less the icon.
    const used = TAB_X[0] + (emWidth(it.value, 600, -0.045) + emWidth(it.unit, 500) * 0.55) * TAB_FS + 10;
    return Math.max(10.5, Math.min(14, Math.floor(((170 - used) / emWidth(it.note, 600)) * 2) / 2));
  });
  const near = createMemo(() => isNear(src()));
  const as = <K extends NavSource["kind"]>(kind: K): Extract<NavSource, { kind: K }> | undefined =>
    src().kind === kind ? (src() as Extract<NavSource, { kind: K }>) : undefined;

  let mid!: HTMLDivElement;
  const el = {} as Record<"box" | "cut" | "icon" | "angle" | "distance" | "time" | "pre" | "beside" | "under" | "name" | "end" | "endBeside" | "endUnder" | "rule" | "more" | "note", HTMLElement>;
  onMount(() => {
    const at = (key: keyof typeof el, f: (q: Pose, g: Geo) => { transform?: string; opacity?: number }) => bars.track(NAV, el[key], (q) => f(q, untrack(geo)));
    const scale = (q: Pose, g: Geo) => q.ih / g.ph;
    const hidden = (q: Pose, g: Geo) => Math.max(0, BOX - q.iw / scale(q, g));
    at("box", (q, g) => ({ transform: move(q.ix, q.iy, scale(q, g)) }));
    at("cut", (q, g) => ({ transform: move(-hidden(q, g), 0) }));
    at("icon", (q, g) => {
      const s = lerp((0.6 * g.ph) / 20, g.pc ? 0.8 : 1, clamp(q.g, 0, 1));
      return { transform: move(hidden(q, g) + lerp((2 * g.ph) / 20, 5, q.g), (g.ph - 32 * s) / 2, s) };
    });
    at("angle", (q, g) => ({ transform: move(hidden(q, g), 0), opacity: showMore(q.g) }));
    at("distance", (q, g) => ({ transform: move(q.nx, q.ny, q.ns / g.fs), opacity: clamp(q.no, 0, 1) }));
    at("time", (q, g) => ({ transform: move(q.tx, q.ty, q.ts / g.vf), opacity: clamp(q.to, 0, 1) }));
    at("pre", (q) => ({ opacity: showLess(q.g) }));
    at("beside", (q) => ({ opacity: showMore(q.g) * clamp(1 - q.row * 2, 0, 1) }));
    at("under", (q) => ({ opacity: showMore(q.g) * clamp(q.row * 2 - 1, 0, 1) }));
    at("name", (q) => ({ transform: move(q.ax, q.ay), opacity: showMore(q.g) }));
    at("end", (q, g) => ({ transform: move(q.ex, q.ey, lerp(1, 20 / g.vf, q.row)), opacity: showMore(q.g) }));
    at("endBeside", (q) => ({ opacity: clamp(1 - q.row * 2, 0, 1) }));
    at("endUnder", (q) => ({ opacity: clamp(q.row * 2 - 1, 0, 1) }));
    at("rule", (q) => ({ opacity: showMore(q.g) * clamp(1 - q.row * 2, 0, 1) }));
    at("more", (q) => ({ opacity: showMore(q.g) }));
    at("note", (q) => ({ opacity: showLess(q.g) }));
  });
  /** On two rows the word stands beside its time, else under it. */
  const stacked = () => !geo().two;

  return (
    <Frame
      bars={bars}
      key={NAV}
      class="nb"
      classList={{ near: near(), note: note() !== null && size() === 0 }}
      label={LABEL[size()]}
      scroller={() => mid}
    >
      <div class="nb-body" classList={{ old: head().old, near: near(), two: geo().two, pc: geo().pc, anchor: src().kind === "anchor" }} style={{ width: `${geo().w}px`, "--tab-fs": `${TAB_FS}px`, "--unit": `${UNIT_EM}em`, "--unit-gap": `${UNIT_GAP}em` }}>
        <div class="nb-box" ref={(e) => (el.box = e)} style={{ width: `${BOX}px`, height: `${geo().ph}px` }}>
          <div ref={(e) => (el.cut = e)}>
            <div ref={(e) => (el.icon = e)}>
              <Glyph icon={head().icon} />
            </div>
            <b ref={(e) => (el.angle = e)} style={{ left: `${geo().pc ? 34 : geo().narrow ? 36 : 41}px`, "line-height": `${geo().ph}px` }}>
              {head().angle}
            </b>
          </div>
        </div>
        <div class="nb-dist" ref={(e) => (el.distance = e)} style={{ "font-size": `${geo().fs}px` }}>
          <span>{head().value}</span>
          <small>{head().unit}</small>
        </div>
        <div class="nb-time" ref={(e) => (el.time = e)} style={{ "font-size": `${geo().vf}px` }}>
          <i ref={(e) => (el.pre = e)}>{head().pre}</i>
          <b>{head().time}</b>
          <span class="beside" classList={{ below: stacked(), warn: head().timeLabel.startsWith("setting") }} ref={(e) => (el.beside = e)}>{head().timeLabel}</span>
          <span class="below" classList={{ warn: head().timeLabel.startsWith("setting") }} ref={(e) => (el.under = e)}>{head().timeLabel}</span>
        </div>
        <div class="nb-name" ref={(e) => (el.name = e)} style={{ width: `${fixed()?.name ?? 0}px` }}>
          <b title={head().title}>{head().title}</b>
          <span classList={{ warn: head().warn }}>
            {head().sub}
            <em>{head().subBold}</em>
          </span>
        </div>
        <div
          class="nb-rule"
          ref={(e) => (el.rule = e)}
          style={
            geo().two
              ? { left: "14px", top: `${geo().pc ? 50 : RULE_Y}px`, width: `${geo().w - 28}px`, height: "1px" }
              : { left: `${geo().tx - 14}px`, top: `${geo().cy - 14}px`, width: "1px", height: "28px" }
          }
        />
        <div class="nb-end" ref={(e) => (el.end = e)} style={{ "font-size": `${geo().vf}px` }}>
          <b>{head().end}</b>
          <span class="beside" classList={{ below: stacked() }} ref={(e) => (el.endBeside = e)}>{head().endLabel}</span>
          <span class="below" ref={(e) => (el.endUnder = e)}>{head().endLabel}</span>
        </div>
        <div class="nb-more" ref={(e) => (el.more = e)} inert={size() === 0}>
          <Show when={geo().pc && !geo().two}>
            <button
              type="button"
              class="nb-chev"
              style={{ top: `${geo().cy - 14}px` }}
              title={size() === 2 ? "Show less" : "Show more"}
              aria-label={LABEL[size()]}
              aria-expanded={size() === 2}
              onClick={() => bars.step(NAV)}
            >
              <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true">
                <path d="M6 9l6 6 6-6" />
              </svg>
            </button>
          </Show>
        </div>
        <div class="nb-tabnote" ref={(e) => (el.note = e)} data-on={note() ? "" : undefined} data-level={level()}>
          <Show when={note()}>
            {(it) => (
              <>
                <Glyph icon={it().icon} />
                <b classList={{ struck: it().old }}>{it().value}</b>
                <small>{it().unit}</small>
                <span style={{ "font-size": `${noteSize()}px` }}>{it().note}</span>
              </>
            )}
          </Show>
        </div>
        <div class="nb-full" style={{ top: `${fixed()?.dy ?? 0}px`, height: `${geo().full}px`, visibility: live() ? undefined : "hidden" }} inert={size() !== 2}>
          <div ref={mid} class="nb-mid" style={{ bottom: `${geo().buttons + (geo().pc ? 16 : 30)}px` }}>
            <Switch>
              <Match when={as("route")}>{(s) => <Frozen live={live} src={s()}>{(f) => <RouteDetail src={f} g={geo()} point={p.point} />}</Frozen>}</Match>
              <Match when={as("anchor")}>{(s) => <Frozen live={live} src={s()}>{(f) => <AnchorDetail src={f} g={geo()} />}</Frozen>}</Match>
            </Switch>
          </div>
          <Switch>
            <Match when={as("route")}>{(s) => <RouteButtons src={s()} hide={() => goes(0)} />}</Match>
            <Match when={as("anchor")}>{(s) => <Frozen live={live} src={s()}>{(f) => <AnchorButtons src={f} g={geo()} fold={() => goes(1)} />}</Frozen>}</Match>
          </Switch>
        </div>
      </div>
    </Frame>
  );
};

/** The route's line, at the very top of the screen: beside the camera and not
 * under it. */
export const TopLine: Component<{ src: NavSource; left: number; width: number; over: number; pc: boolean; lit: number | null }> = (p) => {
  /** A screen with a camera in it has round corners: the ends stay out of them. */
  const corner = () => (p.over > 0 ? 24 : 0);
  return (
    <div class="nb-top" style={{ left: `${p.left + corner()}px`, width: `${p.width - 2 * corner()}px` }}>
      <NavLine src={p.src} w={p.width - 2 * corner()} pc={p.pc} lit={p.lit} />
    </div>
  );
};

/** The same source, but standing still while nobody can see it. */
function Frozen<S extends NavSource>(p: { live: Accessor<boolean>; src: S; children: (s: S) => ReturnType<Component> }) {
  const s = p.src;
  const out = { ...s } as Record<string, unknown>;
  // Actions and calls with arguments pass straight through.
  const still = ["now", "live", "marks", "target", "turnDeg", "offTrack", "outM", "limitM", "furthestM", "mostWindMs", "leastDepthM", "depthM", "windShiftDeg", "droppedMs", "dragging", "history", "hereM"];
  for (const key of still) {
    const read = (s as unknown as Record<string, unknown>)[key];
    if (typeof read !== "function") continue;
    out[key] = createMemo((prev: unknown) => (p.live() || prev === undefined ? (read as () => unknown)() : prev));
  }
  if (s.kind === "route") {
    const was = new Map<number, number | null>();
    out.etaMs = (i: number) => {
      if (p.live() || !was.has(i)) was.set(i, untrack(p.live) ? s.etaMs(i) : untrack(() => s.etaMs(i)));
      return was.get(i);
    };
  }
  return p.children(out as unknown as S);
}
