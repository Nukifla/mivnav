// The bar that hangs from the top edge: the followed route, or the anchor.
//
// Everything is built once at full size. Pulling moves one number (./layout),
// and each piece has a transform for every value of it: two nested boxes cut
// the bar to size, and the arrow and the numbers travel between their places
// in the tab and in the bar. Nothing is measured or laid out on the way.

import { batch, createEffect, createMemo, createSignal, Match, on, onCleanup, onMount, Show, Switch, untrack, type Accessor, type Component } from "solid-js";
import { useBackDismiss } from "../../chrome/backStack";
import { deviceSetting } from "../../persist";
import { bindDrag, createMotion, project, type TrackStyle } from "../motion";
import { emWidth, fitNumber } from "../values/fit";
import { AnchorButtons, AnchorDetail } from "./AnchorDetail";
import { headView, isNear, tabNote, type HeadView, type TabNote } from "./head";
import { Glyph } from "./icons";
import { edgeAt, GONE, landing, layout, pose, pulled, ROUND, RULE_Y, stopOf, TAB_FS, TAB_X, UNIT_EM, UNIT_GAP, type Geo } from "./layout";
import { NavLine } from "./NavLine";
import { RouteButtons, RouteDetail } from "./RouteDetail";
import type { NavBarApi, NavSource, ShellRect, Stage } from "./types";
import "./nav.css";

export interface NavBarProps {
  /** Most important first: the anchor, then the route. */
  sources: readonly NavSource[];
  /** The part of the chart that can be seen, at rest. */
  rect: ShellRect;
  /** `ChromeConfig.pointerCoarse`. False = PC: mouse and keys, no pulling. */
  coarse: boolean;
  /** `isCompact()`. */
  phone: boolean;
  /** No bigger than this for now, e.g. 1 while an alarm waits for an answer.
   * What the user chose comes back by itself. */
  most?: Stage;
  /** Px below the bar to keep free as well, e.g. for an accepted alarm. */
  reserve?: number;
  ref?: (api: NavBarApi) => void;
}

const SPRING = { stiffness: 380, damping: 37 };
const UNIT = { em: UNIT_EM, gapEm: UNIT_EM * UNIT_GAP };

const asStage = (raw: unknown): Stage => (raw === 0 || raw === 2 ? raw : 1);

const LABEL = ["Show the bar", "Show everything in the bar", "Show less of the bar"] as const;

export const NavBar: Component<NavBarProps> = (p) => {
  const [stage, setStage] = deviceSetting<Stage>("shell.navStage", { coerce: asStage });
  const active = createMemo(() => p.sources.find((s) => s.active()) ?? null);
  /** On its way out the bar keeps what it last showed. */
  const src = createMemo<NavSource | null>((prev) => active() ?? prev, null);
  const [gone, setGone] = createSignal(true);

  const most = (): Stage => p.most ?? 2;
  const shown = createMemo<Stage>(() => Math.min(stage(), most()) as Stage);

  const rows = createMemo(() => {
    const s = src();
    return s?.kind === "route" ? Math.max(1, s.marks().length - Math.max(0, s.target())) : 0;
  });
  const geo = createMemo(
    () =>
      layout({
        avail: p.rect.width,
        height: p.rect.height,
        pc: !p.coarse,
        phone: p.phone,
        content: src()?.kind === "anchor" ? { kind: "anchor" } : { kind: "route", rows: rows() },
        reserve: p.reserve,
        over: p.rect.top,
      }),
    undefined,
    { equals: (a, b) => (Object.keys(a) as (keyof Geo)[]).every((k) => a[k] === b[k]) },
  );

  const target = createMemo(() => (active() ? stopOf(geo(), shown()) : GONE));
  const bar = createMotion(GONE, SPRING);
  const slide = createMotion(0, SPRING);
  onCleanup(() => {
    bar.dispose();
    slide.dispose();
  });

  // The lower part only follows the boat while it can be seen; it catches up
  // in the frame before it is.
  const [open, setOpen] = createSignal(false);
  let held = false;

  const go = (s: Stage, velocity?: number) => {
    if (Math.min(s, most()) === 2) setOpen(true);
    held = true; // the effect below leaves this one to us
    setStage(s);
    held = false;
    void bar.to(target(), velocity === undefined ? undefined : { velocity });
  };
  const step = () => {
    if (shown() !== 1) return go(1);
    if (most() === 2) go(2);
  };

  const api: NavBarApi = {
    edge: { motion: bar, at: (v) => Math.max(0, edgeAt(geo(), v)), rest: () => Math.max(0, edgeAt(geo(), target())) },
    stage: shown,
    setStage: (s) => go(s),
    step,
  };

  let wrap!: HTMLDivElement;
  let mid!: HTMLDivElement;
  const el = {} as Record<"line" | "L" | "R" | "body" | "shadeL" | "shadeR" | "hit" | "box" | "cut" | "icon" | "angle" | "distance" | "time" | "pre" | "timeLabel" | "more" | "note" | "grip", HTMLElement | SVGElement>;

  onMount(() => {
    const at = (key: keyof typeof el, f: (g: Geo, v: number) => TrackStyle) => bar.track(el[key], (v) => f(geo(), v));
    at("line", pose.line);
    at("shadeL", pose.shadeL);
    at("shadeR", pose.shadeR);
    at("L", pose.L);
    at("R", pose.R);
    at("body", pose.body);
    at("hit", pose.edge);
    at("box", pose.box);
    at("cut", pose.cut);
    at("icon", pose.icon);
    at("angle", pose.more);
    at("distance", pose.distance);
    at("time", (g, v) => pose.time(g, v, preRoom()));
    at("pre", pose.less);
    at("timeLabel", pose.more);
    at("more", pose.more);
    at("note", pose.less);
    at("grip", pose.grip);
    slide.track(wrap, (x) => ({ transform: `translate3d(${x.toFixed(2)}px,0,0)` }));
    bar.onRest((v) => {
      if (held) return;
      batch(() => {
        if (v <= geo().small) setOpen(false);
        if (v <= 0) setGone(true);
      });
    });

    createEffect(
      on([geo, target], ([g, to], prev) => {
        if (to > 0) setGone(false);
        if (to > g.small) setOpen(true);
        if (held) return;
        if (prev && prev[0] !== g) {
          // Every place moved: write them for where the bar is now.
          const velocity = bar.velocity();
          bar.set(bar.value());
          void bar.to(to, { velocity });
        } else void bar.to(to);
      }),
    );
    // Room taken from one side moves the middle: glide there.
    createEffect(
      on(
        () => p.rect.left + p.rect.width / 2,
        (mid, before) => {
          if (before === undefined || before === mid || gone()) return;
          slide.set(slide.value() + before - mid);
          void slide.to(0);
        },
      ),
    );

    let from = 0;
    onCleanup(
      bindDrag(wrap, {
        axis: "y",
        filter: () => p.coarse && active() !== null,
        scrollEl: () => mid,
        onStart: () => {
          from = bar.grab();
          held = true;
          if (most() === 2) setOpen(true);
        },
        onMove: (d) => bar.set(pulled(geo(), from + d.dy, most())),
        onEnd: (d) => {
          held = false;
          if (!active()) return void bar.to(GONE);
          go(landing(geo(), bar.value(), d.vy, project(bar.value(), d.vy), most()), d.vy);
        },
      }),
    );
  });

  useBackDismiss(
    () => active() !== null && shown() === 2,
    () => go(1),
  );

  const onKey = (e: KeyboardEvent) => {
    const to = e.key === "ArrowDown" ? shown() + 1 : e.key === "ArrowUp" ? shown() - 1 : -1;
    if (to < 0 || to > most()) return;
    e.preventDefault();
    go(to as Stage);
  };
  const onClick = (e: MouseEvent) => {
    if (!(e.target as Element).closest("button, [data-mark]")) step();
  };

  const head = createMemo<HeadView | null>(() => {
    const s = src();
    const g = geo();
    return s ? headView(s, { short: g.two || g.w < 600, narrow: g.narrow }) : null;
  });
  /** In the tab "of" stands before the limit, in the bar it does not. */
  const PRE_EM = 1.15;
  const preRoom = () => (head()?.pre ? PRE_EM * 15.5 : 0);
  createEffect(on(preRoom, () => !bar.moving() && !held && bar.set(bar.value()), { defer: true }));

  /** A long distance gets smaller; it never runs into the name. */
  const tight = createMemo(() => {
    const h = head();
    const g = geo();
    return h ? fitNumber(h.value, h.unit, g.nx - g.dx - 8, g.fs, UNIT) / g.fs : 1;
  });
  const note = createMemo<TabNote | null>(() => {
    const s = src();
    return s ? tabNote(s) : null;
  });
  const noteSize = createMemo(() => {
    const n = note();
    if (!n) return 14;
    // Value and note share 180 px less the icon.
    const used = TAB_X[0] + (emWidth(n.value, 600, -0.045) + emWidth(n.unit, 500) * 0.55) * TAB_FS + 10;
    return Math.max(10.5, Math.min(14, Math.floor(((170 - used) / emWidth(n.note, 600)) * 2) / 2));
  });
  const near = createMemo(() => {
    const s = src();
    return s !== null && isNear(s);
  });
  const [pointed, setPointed] = createSignal<number | null>(null);
  const as = <K extends NavSource["kind"]>(kind: K): Extract<NavSource, { kind: K }> | undefined => {
    const s = src();
    return s?.kind === kind ? (s as Extract<NavSource, { kind: K }>) : undefined;
  };

  /** A screen with a camera in it has round corners: the line's ends stay out of them. */
  const corner = () => (p.rect.top > 0 ? 24 : 0);

  p.ref?.(api);

  return (
    <div
      class="nb"
      style={{ left: `${p.rect.left}px`, top: "0px", width: `${p.rect.width}px`, height: `${p.rect.top + p.rect.height}px`, visibility: gone() ? "hidden" : undefined }}
      data-pc={p.coarse ? undefined : ""}
    >
      <div
        ref={wrap}
        class="nb-wrap"
        style={{ left: `${Math.round((p.rect.width - geo().w) / 2)}px`, top: `${geo().over}px`, width: `${geo().w}px`, "--plate": `${geo().plate}px`, "--over": `${geo().over}px`, "--round": `${p.coarse ? ROUND : 12}px`, "--tab-fs": `${TAB_FS}px`, "--unit": `${UNIT_EM}em`, "--unit-gap": `${UNIT_GAP}em` }}
        onClick={onClick}
      >
        <div class="nb-shade" data-side="l"><i ref={(e) => (el.shadeL = e)} /></div>
        <div class="nb-shade" data-side="r"><i ref={(e) => (el.shadeR = e)} /></div>
        <button
          ref={(e) => (el.hit = e)}
          type="button"
          class="nb-hit"
          classList={{ tab: shown() === 0 }}
          tabindex={!p.coarse && shown() !== 0 ? -1 : undefined}
          aria-label={LABEL[shown()]}
          aria-expanded={shown() === 2}
          onKeyDown={onKey}
          onClick={(e) => {
            e.stopPropagation();
            step();
          }}
        >
          <i class="nb-grip" ref={(e) => (el.grip = e)} />
        </button>
        <div class="nb-L" ref={(e) => (el.L = e)}>
          <div class="nb-R" ref={(e) => (el.R = e)}>
            <div
              class="nb-body"
              ref={(e) => (el.body = e)}
              classList={{ old: head()?.old, near: near(), two: geo().two, pc: geo().pc, anchor: src()?.kind === "anchor" }}
            >
              <div class="nb-near" style={{ top: `${-geo().over}px`, height: `${geo().head + geo().over}px` }} />
              <div class="nb-box" ref={(e) => (el.box = e)} style={{ width: `${geo().pw}px`, height: `${geo().ph}px` }}>
                <div ref={(e) => (el.cut = e)}>
                  <div ref={(e) => (el.icon = e)}>
                    <Show when={head()}>{(h) => <Glyph icon={h().icon} />}</Show>
                  </div>
                  <b ref={(e) => (el.angle = e)} style={{ left: `${geo().pc ? 34 : geo().narrow ? 36 : 41}px`, "line-height": `${geo().ph}px` }}>
                    {head()?.angle}
                  </b>
                </div>
              </div>
              <div class="nb-dist" ref={(e) => (el.distance = e)} style={{ "font-size": `${geo().fs}px` }}>
                <div style={{ transform: tight() < 1 ? `scale(${tight().toFixed(3)})` : undefined }}>
                  <span>{head()?.value}</span>
                  <small>{head()?.unit}</small>
                </div>
              </div>
              <div class="nb-time" ref={(e) => (el.time = e)} style={{ "font-size": `${geo().vf}px` }}>
                <i ref={(e) => (el.pre = e)}>{head()?.pre}</i>
                <b>{head()?.time}</b>
                <span ref={(e) => (el.timeLabel = e)} classList={{ warn: head()?.timeLabel.startsWith("setting") }}>{head()?.timeLabel}</span>
              </div>
              <div class="nb-more" ref={(e) => (el.more = e)} inert={shown() === 0}>
                <div class="nb-name" style={{ left: `${geo().nx}px`, top: `${geo().cy - (geo().pc ? 17 : 19)}px`, width: `${geo().nw}px` }}>
                  <b title={head()?.title}>{head()?.title}</b>
                  <span classList={{ warn: head()?.warn }}>
                    {head()?.sub}
                    <em>{head()?.subBold}</em>
                  </span>
                </div>
                <div
                  class="nb-rule"
                  style={
                    geo().two
                      ? { left: "14px", top: `${geo().pc ? 50 : RULE_Y}px`, width: `${geo().w - 28}px`, height: "1px" }
                      : { left: `${geo().tx - 14}px`, top: `${geo().cy - 14}px`, width: "1px", height: "28px" }
                  }
                />
                <div class="nb-end" style={{ left: `${geo().ex}px`, top: `${geo().ty}px`, "font-size": `${geo().vf}px` }}>
                  <b>{head()?.end}</b>
                  <span>{head()?.endLabel}</span>
                </div>
                <Show when={geo().pc}>
                  <button
                    type="button"
                    class="nb-chev"
                    style={{ top: `${geo().cy - 14}px` }}
                    title={shown() === 2 ? "Show less" : "Show more"}
                    aria-label={LABEL[shown()]}
                    aria-expanded={shown() === 2}
                    onKeyDown={onKey}
                    onClick={step}
                  >
                    <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true">
                      <path d="M6 9l6 6 6-6" />
                    </svg>
                  </button>
                </Show>
              </div>
              <div class="nb-tabnote" ref={(e) => (el.note = e)} style={{ height: `${geo().head}px`, "padding-left": `${geo().k0}px` }} data-on={note() ? "" : undefined}>
                <Show when={note()}>
                  {(n) => (
                    <>
                      <Glyph icon={n().icon} />
                      <b classList={{ struck: n().old }}>{n().value}</b>
                      <small>{n().unit}</small>
                      <span style={{ "font-size": `${noteSize()}px` }}>{n().note}</span>
                    </>
                  )}
                </Show>
              </div>
              <div class="nb-full" style={{ top: `${geo().head}px`, height: `${geo().full}px`, visibility: open() ? undefined : "hidden" }} inert={shown() !== 2}>
                <div ref={mid} class="nb-mid" style={{ bottom: `${geo().button + (geo().pc ? 16 : 30)}px` }}>
                  <Switch>
                    <Match when={as("route")}>{(s) => <Frozen live={open} src={s()}>{(f) => <RouteDetail src={f} g={geo()} point={setPointed} />}</Frozen>}</Match>
                    <Match when={as("anchor")}>{(s) => <Frozen live={open} src={s()}>{(f) => <AnchorDetail src={f} g={geo()} />}</Frozen>}</Match>
                  </Switch>
                </div>
                <Switch>
                  <Match when={as("route")}>{(s) => <RouteButtons src={s()} hide={() => go(0)} />}</Match>
                  <Match when={as("anchor")}>{(s) => <Frozen live={open} src={s()}>{(f) => <AnchorButtons src={f} g={geo()} />}</Frozen>}</Match>
                </Switch>
              </div>
            </div>
          </div>
        </div>
      </div>
      {/* At the very top of the screen, beside the camera and not under it. */}
      <div class="nb-top" ref={(e) => (el.line = e)} style={{ left: `${corner()}px`, right: `${corner()}px` }}>
        <Show when={src()}>{(s) => <NavLine src={s()} w={p.rect.width - 2 * corner()} pc={!p.coarse} lit={pointed()} />}</Show>
      </div>
    </div>
  );
};

/** The same source, but standing still while nobody can see it. */
function Frozen<S extends NavSource>(p: { live: Accessor<boolean>; src: S; children: (s: S) => ReturnType<Component> }) {
  const s = p.src;
  const out = { ...s } as Record<string, unknown>;
  // Actions and calls with arguments pass straight through.
  const still = ["now", "live", "marks", "target", "turnDeg", "offTrack", "outM", "limitM", "furthestM", "mostWindMs", "leastDepthM", "windShiftDeg", "droppedMs", "dragging", "history", "hereM"];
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
