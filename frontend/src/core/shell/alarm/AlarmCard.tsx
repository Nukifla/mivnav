// The alarms, at the top of the visible chart. One that waits for an answer is
// a red card; accepted, it shrinks to a strip with live numbers until the
// danger is over. Readable from its first frame: it never fades in, waits for
// a movement to end, or starts off the screen.

import { createEffect, createMemo, createSignal, For, on, onCleanup, onMount, Show, type Component } from "solid-js";
import { createMotion, SPRING, type TrackStyle } from "../motion";
import type { BarEdge, ShellRect } from "../nav/types";
import { alarmLayout, alarmPose, type AlarmGeo } from "./layout";
import type { AlarmIcon } from "./types";
import type { AlarmRow, Alarms } from "./useAlarms";
import "./alarm.css";

export interface AlarmCardProps {
  alarms: Alarms;
  /** The part of the chart that can be seen, at rest. The same as the bar's. */
  rect: ShellRect;
  /** The bar's lower edge: the alarms hang below it and move with it. */
  edge?: BarEdge;
  coarse: boolean;
  /** Px the alarms take below the bar once at rest, gap included; 0 = none. */
  onHeight?: (px: number) => void;
}

const GAP = 8;
/** How far a new card slides. Small, to be readable meanwhile, and never up into the bar. */
const DROP = GAP;

const Sign: Component<{ icon: AlarmIcon }> = (p) => (
  <svg width="58" height="58" viewBox="0 0 58 58" aria-hidden="true">
    <Show
      when={p.icon.kind === "dial" && p.icon}
      fallback={
        <path
          class="stroke"
          d={
            p.icon.kind === "depth"
              ? "M29 6v30M16 25l13 13 13-13M8 51h42"
              : p.icon.kind === "anchor"
                ? "M29 14V49M20 22H38M9 33Q11 49 29 49T49 33M9 33l-5 5M9 33l6 4M49 33l5 5M49 33l-6 4M29 4a5 5 0 1 0 .01 0Z"
                : "M29 8L53 49H5ZM29 23V35M29 41.5v.5"
          }
        />
      }
    >
      {(d) => (
        <>
          <circle class="stroke thin" cx="29" cy="29" r="21" />
          <Show when={(d() as { deg: number | null }).deg !== null} fallback={<path class="stroke" d="M29 19v11M29 38v.5" />}>
            <path fill="currentColor" d="M29 29L18 1q11 6 22 0z" transform={`rotate(${Math.round((d() as { deg: number }).deg)} 29 29)`} />
          </Show>
        </>
      )}
    </Show>
  </svg>
);

type Form = "card" | "waiting" | "strip";

const Row: Component<{ row: AlarmRow; form: Form; y: number; w: number; pc: boolean; toggle: () => void; close: () => void; size: (h: number) => void }> = (p) => {
  const r = p.row;
  const face = createMemo(() => r.face());
  const geo = createMemo<AlarmGeo>(() =>
    alarmLayout({ w: p.w, pc: p.pc, waiting: p.form === "waiting", text: { title: r.title(), detail: r.detail(), worse: r.worse(), face: face() } }),
  );
  const height = createMemo(() => (p.form === "card" ? geo().card : geo().strip));
  createEffect(() => p.size(height()));

  const open = createMotion(p.form === "card" ? 1 : 0, SPRING.card);
  const y = createMotion(p.y - DROP, SPRING.card);
  onCleanup(() => {
    open.dispose();
    y.dispose();
  });
  const el = {} as Record<"root" | "cut" | "body" | "icon" | "tall" | "low" | "titleCard" | "titleStrip" | "value" | "big" | "label" | "buttons" | "plainCard" | "plainStrip", HTMLElement>;
  onMount(() => {
    y.track(el.root, (v) => ({ transform: `translate3d(0,${v.toFixed(2)}px,0)` }));
    const at = (key: keyof typeof el, f: (g: AlarmGeo, t: number) => TrackStyle) => open.track(el[key], (t) => f(geo(), t));
    at("cut", alarmPose.cut);
    at("body", alarmPose.body);
    at("icon", alarmPose.icon);
    at("tall", (_g, t) => ({ opacity: Math.min(1, Math.max(0, t)) }));
    at("low", (_g, t) => ({ opacity: 1 - Math.min(1, Math.max(0, t)) }));
    at("titleCard", (g, t) => ({ ...alarmPose.title(g, t), ...alarmPose.asCard(g, t) }));
    at("titleStrip", (g, t) => ({ ...alarmPose.title(g, t), ...alarmPose.asStrip(g, t) }));
    at("value", alarmPose.value);
    at("big", alarmPose.big);
    at("label", alarmPose.label);
    at("buttons", alarmPose.asCard);
    at("plainCard", alarmPose.asCard);
    at("plainStrip", alarmPose.asStrip);
    createEffect(on(() => p.y, (to) => void y.to(to)));
    createEffect(
      on([() => (p.form === "card" ? 1 : 0), geo], ([to, g], prev) => {
        if (prev && prev[1] !== g) {
          // Only the places changed (a longer number): write them, keep going.
          const velocity = open.velocity();
          const moving = open.moving();
          open.set(open.value());
          if (moving) void open.to(to, { velocity });
        }
        if (open.target() !== to) void open.to(to);
      }),
    );
  });

  const waiting = () => !r.accepted();
  const name = () => face()?.title ?? r.title();
  const worse = () => (r.worse() ? `, ${r.worse()}` : "");
  return (
    <div
      ref={(e) => (el.root = e)}
      class="ac-row"
      classList={{ seen: !waiting(), old: face()?.old, plain: !face() }}
      style={{ height: `${geo().card}px`, "--card": `${geo().card}px`, "--strip": `${geo().strip}px` }}
      data-alarm={r.key}
    >
      <div class="ac-shade tall" ref={(e) => (el.tall = e)} />
      <div class="ac-shade low" ref={(e) => (el.low = e)} />
      <div class="ac-top">
        <div class="ac-cut" ref={(e) => (el.cut = e)}>
          <div class="ac-body" ref={(e) => (el.body = e)}>
            <div class="ac-pale" />
            <Show when={p.form === "strip"}>
              <button type="button" class="ac-open" style={{ height: `${geo().strip}px` }} aria-expanded={false} aria-label={`${name()}, accepted. Show more`} onClick={() => p.toggle()} />
            </Show>
            <div class="ac-icon" ref={(e) => (el.icon = e)}>
              <Sign icon={face()?.icon ?? { kind: "warn" }} />
            </div>
            <div class="ac-title" ref={(e) => (el.titleCard = e)} style={{ width: `${geo().cardTitle}px`, "font-size": `${geo().titleSize}px` }}>
              <b title={name()}>{name()}</b>
              <span>{worse()}</span>
            </div>
            <div class="ac-title" ref={(e) => (el.titleStrip = e)} aria-hidden="true" style={{ width: `${geo().stripTitle}px`, "font-size": `${geo().titleSize}px` }}>
              <b>{name()}</b>
            </div>
            <div class="ac-value" ref={(e) => (el.value = e)}>
              <b>{face()?.value?.v}</b>
              <small classList={{ up: p.form !== "card" }}>{face()?.value?.u}</small>
            </div>
            <div class="ac-big" ref={(e) => (el.big = e)} style={{ "font-size": `${geo().bigSize}px` }}>
              {face()?.big.v}
            </div>
            <div class="ac-label" ref={(e) => (el.label = e)}>
              {face()?.big.label}
            </div>
            {/* No numbers of its own: the words, as they come. */}
            <div class="ac-plain" ref={(e) => (el.plainCard = e)} style={{ width: `${geo().cardTitle}px` }}>
              <b style={{ "font-size": `${geo().titleSize}px`, "-webkit-line-clamp": geo().titleLines }}>
                {r.title()}
                {worse()}
              </b>
              <span>{r.detail()}</span>
            </div>
            <div class="ac-plain low" ref={(e) => (el.plainStrip = e)} aria-hidden="true" style={{ width: `${geo().stripTitle}px`, height: `${geo().strip}px` }}>
              <b>{r.title()}</b>
              <span>{r.detail()}</span>
            </div>
            <div class="ac-buttons" ref={(e) => (el.buttons = e)} inert={p.form !== "card"} style={{ top: `${geo().buttonTop}px`, height: `${geo().button}px` }}>
              <Show when={waiting() && r.muteMin() !== null}>
                <button type="button" class="mute" disabled={r.quiet()} onClick={() => r.mute()}>
                  {r.quiet() ? "Muted" : `Mute ${r.muteMin()} min`}
                </button>
              </Show>
              <button type="button" onClick={() => (waiting() ? r.accept() : p.close())}>
                {waiting() ? "Acknowledge" : "Done"}
              </button>
            </div>
            <Show when={p.form === "waiting"}>
              <button type="button" class="ac-answer" style={{ height: `${geo().strip}px`, width: `${geo().answer}px` }} aria-label={`Acknowledge ${name()}`} onClick={() => r.accept()}>
                <span>{p.pc ? "Acknowledge" : "Accept"}</span>
              </button>
            </Show>
          </div>
        </div>
      </div>
    </div>
  );
};

export const AlarmCard: Component<AlarmCardProps> = (p) => {
  const w = () => Math.min(420, p.rect.width - (p.coarse ? 20 : 24));
  /** An accepted alarm somebody opened again to read. */
  const [more, setMore] = createSignal<string | null>(null);
  const forms = createMemo(() => {
    let first = true;
    return p.alarms.rows().map((r): Form => {
      if (r.accepted()) return more() === r.key ? "card" : "strip";
      const form = first ? "card" : "waiting";
      first = false;
      return form;
    });
  });
  createEffect(() => {
    const key = more();
    if (key !== null && !p.alarms.rows().some((r) => r.key === key && r.accepted())) setMore(null);
  });

  const [sizes, setSizes] = createSignal<ReadonlyMap<string, number>>(new Map<string, number>());
  const size = (key: string, h: number) => setSizes((m) => (m.get(key) === h ? m : new Map(m).set(key, h)));
  const places = createMemo(() => {
    let y = GAP;
    return p.alarms.rows().map((r) => {
      const at = y;
      y += (sizes().get(r.key) ?? 0) + GAP;
      return at;
    });
  });
  const total = createMemo(() => p.alarms.rows().reduce((h, r) => h + (sizes().get(r.key) ?? 0) + GAP, 0));
  createEffect(() => p.onHeight?.(total()));

  let hang!: HTMLDivElement;
  // No alarm, no cost: the bar moves this only while something hangs from it.
  const any = createMemo(() => p.alarms.rows().length > 0);
  createEffect(() => {
    const edge = p.edge;
    if (edge && any()) onCleanup(edge.motion.track(hang, (v) => ({ transform: `translate3d(0,${edge.at(v).toFixed(2)}px,0)` })));
  });
  return (
    <div class="ac" style={{ left: `${p.rect.left}px`, top: `${p.rect.top}px`, width: `${p.rect.width}px`, height: `${p.rect.height}px` }} data-pc={p.coarse ? undefined : ""}>
      <div class="ac-spoken" role="alert" aria-live="assertive">
        {p.alarms.spoken()}
      </div>
      <div ref={hang} class="ac-hang" style={{ left: `${Math.round((p.rect.width - w()) / 2)}px`, width: `${w()}px` }}>
        <For each={p.alarms.rows()}>
          {(r, i) => (
            <Row
              row={r}
              form={forms()[i()] ?? "card"}
              y={places()[i()] ?? GAP}
              w={w()}
              pc={!p.coarse}
              size={(h) => size(r.key, h)}
              toggle={() => setMore(r.key)}
              close={() => setMore(null)}
            />
          )}
        </For>
      </div>
    </div>
  );
};
