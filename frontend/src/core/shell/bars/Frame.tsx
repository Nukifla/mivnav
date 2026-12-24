// One bar's shape: a strip that hangs from the top edge and, on a phone, a wide
// part that slides out under the tabs beside it. Built once at full size; every
// edge is a box that cuts, moved by transforms only.
//
//   strip   two nested boxes cut left and right, their lower end is the edge
//   wide    always the full width, comes down out of a cut below the tabs
//   content cut the same way, but as wide as the whole bar

import { onMount, Show, type JSX, type ParentComponent } from "solid-js";
import type { TrackStyle } from "../motion";
import { clamp, showGrip, smooth } from "../nav/layout";
import type { Bars } from "./bars";
import { NECK, wraps, type Pose } from "./layout";

const n = (x: number) => String(Math.round(x * 1000) / 1000);
const move = (x: number, y: number) => ({ transform: `translate3d(${n(x)}px,${n(y)}px,0)` });
/** Spare plate above the screen: further than anything is ever pulled. */
const SPARE = 80;
const CURVE = 14;

export interface FrameProps {
  bars: Bars;
  key: string;
  class: string;
  classList?: Record<string, boolean | undefined>;
  /** For who can't see it: what a tap does. */
  label: string;
  scroller?: () => HTMLElement | undefined;
  children: JSX.Element;
}

export const Frame: ParentComponent<FrameProps> = (p) => {
  const { bars, key } = p;
  const room = bars.room;
  const W = () => room().width;
  const H = () => room().height + room().over + SPARE;
  const round = () => wraps(room());
  const size = () => bars.size(key);
  const rest = () => bars.scene().pose[key];
  /** Where the wide part always is. */
  const wide = () => ({ left: `${room().left + 8}px`, width: `${W() - 16}px` });

  let root!: HTMLDivElement;
  const el = {} as Record<"sl" | "sr" | "sli" | "sri" | "bs" | "L" | "R" | "body" | "cl" | "cr" | "cL" | "cR" | "cB" | "grip", HTMLElement | SVGElement>;
  const at = (k: keyof typeof el, f: (q: Pose) => TrackStyle) => bars.track(key, el[k], f);
  /** 1 while the wide part carries the shape, so the strip casts no shadow. */
  const wrapped = (q: Pose) => smooth(0, 24, q.nl + q.nr) * smooth(NECK, NECK + 26, q.h) * q.wr;
  /** Where the two halves of the shadow meet: past the round corner, and always
   * as far from the edge, so it moves in a straight line. */
  const seam = (q: Pose) => q.x + q.nl + 18;
  /** From a tab alone the strip itself grows wide; the part under it waits. */
  const wideH = (q: Pose) => NECK + (Math.max(NECK, q.h + q.y) - NECK) * smooth(0.97, 1, q.wr);

  onMount(() => {
    at("sl", (q) => ({ ...move(seam(q), 0), opacity: 1 - wrapped(q) }));
    at("sr", (q) => ({ ...move(seam(q), 0), opacity: 1 - wrapped(q) }));
    at("sli", (q) => move(q.x + q.nl - seam(q), q.h + q.y - H()));
    at("sri", (q) => move(q.x + q.w - q.nr - seam(q), q.h + q.y - H()));
    at("L", (q) => move(q.x + q.nl, q.h + q.y - H()));
    at("R", (q) => move(q.w - q.nl - q.nr - W(), 0));
    at("cL", (q) => move(q.x, q.h + q.y - H()));
    at("cR", (q) => move(q.w - W(), 0));
    at("cB", (q) => move(W() - q.w, H() - q.h));
    at("grip", (q) => ({ ...move(q.x + q.w / 2, q.h + q.y), opacity: showGrip(clamp(q.g, 0, 1)) }));
    bars.pull(key, root, () => p.scroller?.());
  });

  const onKey = (e: KeyboardEvent) => {
    const to = e.key === "ArrowDown" ? size() + 1 : e.key === "ArrowUp" ? size() - 1 : -1;
    if (to < 0 || to > 2 || (to > size() && to > bars.most(key))) return;
    e.preventDefault();
    bars.set(key, to as 0 | 1 | 2);
  };
  const onClick = (e: MouseEvent) => {
    if (!(e.target as Element).closest("button, [data-mark]")) bars.step(key);
  };

  return (
    <div
      ref={root}
      class={`tb ${p.class}`}
      classList={p.classList}
      data-bar={key}
      data-open={size() > 0 ? "" : undefined}
      data-pc={bars.coarse() ? undefined : ""}
      style={{ top: `${room().over}px`, "--W": `${W()}px`, "--H": `${H()}px`, "--over": `${room().over}px` }}
      onClick={onClick}
    >
      <div class="tb-shade l" ref={(e) => (el.sl = e)}><i ref={(e) => (el.sli = e)} /></div>
      <div class="tb-shade r" ref={(e) => (el.sr = e)}><i ref={(e) => (el.sri = e)} /></div>
      <Show when={round()}>
        <div class="tb-wide-shade" style={wide()}>
          <i ref={(e) => { el.bs = e; onMount(() => at("bs", (q) => ({ ...move(0, wideH(q) - H()), opacity: wrapped(q) }))); }} />
        </div>
        <div class="tb-wide" style={{ ...wide(), top: `${NECK}px` }}>
          <i ref={(e) => { el.body = e; onMount(() => at("body", (q) => move(0, wideH(q) - NECK - H()))); }} />
        </div>
        <Curve side="l" ref={(e) => { el.cl = e; onMount(() => at("cl", (q) => ({ ...move(q.x + q.nl - CURVE, NECK - CURVE + Math.min(0, q.y)), opacity: smooth(10, 26, q.nl) * smooth(NECK + 8, NECK + 36, q.h) }))); }} />
        <Curve side="r" ref={(e) => { el.cr = e; onMount(() => at("cr", (q) => ({ ...move(q.x + q.w - q.nr, NECK - CURVE + Math.min(0, q.y)), opacity: smooth(10, 26, q.nr) * smooth(NECK + 8, NECK + 36, q.h) }))); }} />
      </Show>
      <div class="tb-L" ref={(e) => (el.L = e)}><div class="tb-R" ref={(e) => (el.R = e)} /></div>
      {/* The strip as a real button: for a finger a little more than what is
          seen, for keys and screen readers the only one. It does not travel. */}
      <button
        type="button"
        class="tb-hit"
        style={{ left: `${(rest()?.x ?? 0) + (rest()?.nl ?? 0)}px`, width: `${(rest()?.w ?? 0) - (rest()?.nl ?? 0) - (rest()?.nr ?? 0)}px`, top: `${-room().over}px`, height: `${NECK + room().over + 2}px` }}
        aria-label={p.label}
        aria-expanded={size() > 0}
        onKeyDown={onKey}
        onClick={(e) => {
          e.stopPropagation();
          bars.step(key);
        }}
      />
      <div class="tb-cL" ref={(e) => (el.cL = e)}>
        <div class="tb-cR" ref={(e) => (el.cR = e)}>
          <div class="tb-cB" ref={(e) => (el.cB = e)}>{p.children}</div>
        </div>
      </div>
      <i class="tb-grip" ref={(e) => (el.grip = e)} />
    </div>
  );
};

/** The inner corner between the strip and the wide part. */
const Curve = (p: { side: "l" | "r"; ref: (e: SVGElement) => void }) => (
  <svg ref={p.ref} class="tb-curve" width={CURVE} height={CURVE} viewBox="0 0 14 14" aria-hidden="true">
    <path d={p.side === "l" ? "M14 0V14.5H0A14 14 0 0 0 14 0Z" : "M0 0V14.5H14A14 14 0 0 1 0 0Z"} />
  </svg>
);
