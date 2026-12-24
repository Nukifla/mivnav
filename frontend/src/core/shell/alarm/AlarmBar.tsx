// What one alarm's bar says. It waits in red; accepted it is pale and a tab,
// with live numbers until the danger is over. Readable from its first frame:
// it never fades in or waits for a movement to end.

import { type Component, createMemo, createSignal, For, Index, onCleanup, onMount, Show, untrack } from "solid-js";
import { splitUnit, type Bars } from "../bars/bars";
import { Frame } from "../bars/Frame";
import { buttonH, NAME_FS, wraps, type Pose } from "../bars/layout";
import type { TrackStyle } from "../motion";
import { clamp, showLess, showMore, smooth } from "../nav/layout";
import { Picture, Sign } from "./pictures";
import type { AlarmFace, AlarmMore } from "./types";
import type { AlarmRow } from "./useAlarms";
import "./alarm.css";

const n = (x: number) => String(Math.round(x * 1000) / 1000);
const move = (x: number, y: number, s = 1) => `translate3d(${n(x)}px,${n(y)}px,0) scale(${n(s)})`;
/** Sizes the numbers are laid out at; they are scaled from there. */
const BIG_FS = 42;
const SECOND_FS = 25;

/** "nm CPA": only the unit has room in a tab. */
const shortUnit = (u: string): [string, string] => {
  const it = /^(\S{1,3})(?: (.*))?$/.exec(u);
  return it ? [it[1]!, it[2] ?? ""] : ["", u];
};
const upper = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

export const AlarmBar: Component<{ bars: Bars; row: AlarmRow }> = (p) => {
  const { bars } = p;
  const r = p.row;
  const key = r.key;
  // On its way out the danger is over and its numbers with it: keep the last.
  const kept = <T,>(read: () => T) => createMemo<T>((prev) => (bars.leaving(r) && prev !== undefined ? prev : read()), undefined as T);
  const face = kept<AlarmFace | null>(r.face);
  const asks = kept(() => !r.accepted());
  const title = kept(() => face()?.title ?? r.title());
  const detail = kept(r.detail);
  const actions = kept(r.actions);
  const worse = kept(r.worse);
  const size = () => bars.size(key);
  // After Acknowledge the old buttons fade out; "Hide" comes once that is over.
  const [settled, setSettled] = createSignal(untrack(r.accepted));
  onCleanup(bars.motion.onRest(() => setSettled(untrack(r.accepted))));
  const hides = () => !asks() && (settled() || size() === 2);
  const more = createMemo<AlarmMore | null>((prev) => (bars.live(key) && !bars.leaving(r) ? r.more() : prev) ?? null, null);

  const round = () => wraps(bars.room());
  const pc = () => bars.room().pc;
  const fixed = createMemo((prev: ReturnType<Bars["fixed"]>) => bars.fixed(key) ?? prev, undefined);
  const level = createMemo<number>((prev) => ((fixed()?.level ?? 4) === 4 ? prev : fixed()!.level), 3);
  const big = () => splitUnit(face()?.big.v ?? "");
  const unit = () => shortUnit(face()?.value?.u ?? "");
  const named = () => (worse() && (!round() || !face()) ? `${title()}, ${worse()}` : title());
  const sub = () => (worse() ? upper(worse()) : (face()?.sub ?? ""));

  const el = {} as Record<"icon" | "name" | "small" | "value" | "rest" | "big" | "label" | "sub" | "words" | "more" | "buttons", HTMLElement>;
  onMount(() => {
    const at = (k: keyof typeof el, f: (q: Pose) => TrackStyle) => bars.track(key, el[k], f);
    at("icon", (q) => ({ transform: move(q.ix, q.iy, q.iw / 58) }));
    at("name", (q) => ({ transform: move(q.ax, q.ay), opacity: showMore(q.g) }));
    at("small", (q) => ({ opacity: showLess(q.g) }));
    at("value", (q) => ({ transform: move(q.tx, q.ty, q.ts / SECOND_FS), opacity: smooth(0.3, 0.9, q.to) }));
    at("rest", (q) => ({ opacity: showMore(q.g) }));
    at("big", (q) => ({ transform: move(q.nx, q.ny, q.ns / BIG_FS), opacity: clamp(q.no, 0, 1) }));
    at("label", (q) => ({ transform: move(q.ex - 160, q.ey), opacity: showMore(q.g) }));
    at("sub", (q) => ({ opacity: showMore(q.g) }));
    at("words", (q) => ({ opacity: showMore(q.g) }));
    at("more", (q) => ({ opacity: smooth(0.25, 0.9, q.full) }));
    at("buttons", (q) => ({ transform: move(0, q.by), opacity: smooth(0.4, 0.95, q.bo) }));
  });
  const says = () => `${named()}${asks() ? "" : ", accepted"}. ${size() === 0 ? "Show more" : size() < bars.most(key) ? "Show everything" : asks() ? "" : "Show less"}`;

  return (
    <Frame bars={bars} key={key} class="ac" classList={{ seen: !asks(), old: face()?.old, plain: !face(), round: round(), gone: bars.leaving(r) }} label={says()}>
      <div class="ac-icon" ref={(e) => (el.icon = e)}>
        <Sign icon={face()?.icon ?? { kind: "warn" }} />
      </div>
      <div class="ac-name" ref={(e) => (el.name = e)} style={{ width: `${fixed()?.name ?? 0}px`, "font-size": `${round() ? NAME_FS.wrap : NAME_FS.beside}px`, "-webkit-line-clamp": face() || round() ? 1 : 2 }}>
        {named()}
      </div>
      <div class="ac-big" ref={(e) => (el.big = e)} style={{ "font-size": `${BIG_FS}px` }}>
        <span>{big().v}</span>
        <small>{big().u}</small>
      </div>
      <div class="ac-value" ref={(e) => (el.value = e)} style={{ "font-size": `${SECOND_FS}px` }}>
        <b>{face()?.value?.v}</b>
        <small>{unit()[0]}</small>
        <small ref={(e) => (el.rest = e)}>{unit()[1]}</small>
      </div>
      <div class="ac-label" ref={(e) => (el.label = e)}>{face()?.big.label}</div>
      <div class="ac-sub" ref={(e) => (el.sub = e)}>{face() && round() ? sub() : ""}</div>
      {/* No numbers of its own: the words, as they come. */}
      <div class="ac-small" ref={(e) => (el.small = e)} aria-hidden="true" data-level={level()}>
        {face() ? "" : title()}
      </div>
      <div class="ac-words" ref={(e) => (el.words = e)} style={{ left: round() ? "16px" : "86px", top: `${fixed()?.words ?? 0}px`, width: `${(fixed()?.w ?? 0) - (round() ? 32 : 104)}px` }}>
        <Show when={!face()}>
          <Show when={round() && fixed()?.name === 0}>
            <b style={{ "font-size": `${NAME_FS.wrap}px` }}>{named()}</b>
          </Show>
          <Show when={!round()}>
            <b class="room" style={{ "font-size": `${NAME_FS.beside}px`, "-webkit-line-clamp": 2 }} aria-hidden="true">{named()}</b>
          </Show>
          <span>{detail()}</span>
        </Show>
      </div>
      <div class="ac-more" ref={(e) => (el.more = e)} style={{ top: `${fixed()?.dy ?? 0}px`, width: `${fixed()?.w ?? 0}px`, visibility: bars.live(key) ? undefined : "hidden" }}>
        <Show when={more()}>
          {(m) => (
            <>
              <div class="ac-cells">
                <For each={m().cells}>{(c) => <div><b>{c[0]}</b><span>{c[1]}</span></div>}</For>
              </div>
              <div class="ac-pic">
                <Show when={m().picture}>{(pic) => <Picture of={pic()} />}</Show>
                <span>{m().text}</span>
              </div>
            </>
          )}
        </Show>
      </div>
      <div class="ac-buttons" ref={(e) => (el.buttons = e)} inert={(bars.scene().pose[key]?.bo ?? 0) === 0 || size() === 0 || bars.leaving(r)} style={{ width: `${(fixed()?.w ?? 20) - 20}px`, height: `${buttonH(pc())}px` }}>
        <Show when={!hides()} fallback={
          <>
            <Index each={actions()}>{(a) => <button type="button" onClick={() => a().run()}>{a().label}</button>}</Index>
            <button type="button" classList={{ mute: actions().length > 0 }} onClick={() => bars.set(key, 0)}>Hide</button>
          </>
        }>
          <Show when={r.muteMin() !== null}>
            <button type="button" class="mute" disabled={r.quiet()} onClick={() => r.mute()}>
              {r.quiet() ? "Muted" : `Mute ${r.muteMin()} min`}
            </button>
          </Show>
          <button type="button" class="yes" onClick={() => untrack(() => r.accept())}>
            Acknowledge
          </button>
        </Show>
      </div>
    </Frame>
  );
};
