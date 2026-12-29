// Where am I when: slide along the trip, and one mark on the chart shows the
// place at that time. It stays until something else is chosen.

import { batch, createEffect, createMemo, createSignal, Index, onMount, type JSX } from "solid-js";
import type { PlannerCtx } from "../ctx";
import { clock } from "./format";
import { createPlaceName } from "./rowPlace";
import { bindSlide, keyStep, slideTo, type Slide } from "./slide";
import { isDark, shadeGradient, shades } from "./sun";
import { DAY, MIN } from "./times";
import "./parts.css";

export function WaySlider(p: { ctx: PlannerCtx }): JSX.Element {
  const { planner, ui } = p.ctx;
  const [slide, setSlide] = createSignal<Slide>();
  let hit!: HTMLDivElement;
  let track!: HTMLDivElement;
  let thumb!: HTMLElement;

  const line = planner.timeline;
  const span = (): number => {
    const l = line();
    return l ? Math.max(1, l.t1 - l.t0) : 1;
  };
  /** The moment looked at, kept inside the trip. */
  const at = createMemo(() => {
    const t = ui.at();
    const l = line();
    return t === null || !l ? null : Math.max(l.t0, Math.min(l.t1, t));
  });
  const share = (): number => {
    const t = at();
    return t === null ? 0 : (t - line()!.t0) / span();
  };
  const spot = createMemo(() => {
    const t = at();
    return t === null ? null : line()!.where(t);
  });
  const name = createPlaceName(p.ctx, spot);
  const dark = (): boolean => {
    const t = at();
    const s = spot();
    return t !== null && !!s && isDark(t, s);
  };
  const paint = createMemo(() => {
    const l = line();
    return l ? shadeGradient(shades(l.t0, l.t1, (ms) => l.where(Math.max(l.t0, Math.min(l.t1, ms)))), Math.min(0.03, (17 * MIN) / span())) : "var(--rp-lt)";
  });
  const stays = createMemo(() => {
    const l = line();
    const marks = planner.summary()?.marks ?? [];
    if (!l) return [];
    return marks.slice(1, -1).map((m) => ({
      left: `${(((m.etaMs - l.t0) / span()) * 100).toFixed(2)}%`,
      width: `${(((m.stayMin * MIN) / span()) * 100).toFixed(2)}%`,
    }));
  });

  const look = (ms: number): void => {
    if (ui.leaving()) ui.setLeaving(false);
    if (ui.selection() || ui.spot())
      batch(() => {
        ui.select(null);
        ui.setAt(ms);
      });
    else ui.setAt(ms);
  };

  onMount(() => {
    const s = bindSlide(hit, track, {
      onStart: () => ui.setPlaying(false),
      onSlide: (v) => {
        const l = line();
        if (l) look(l.t0 + v * (l.t1 - l.t0));
      },
      onEnd: share,
    });
    s.motion.track(thumb, slideTo);
    // Playing, it is moved for every picture as it is.
    createEffect(() => s.place(share(), !ui.playing()));
    setSlide(s);
  });

  const onKey = (e: KeyboardEvent): void => {
    const step = keyStep(e);
    const l = line();
    if (step === null || !l) return;
    e.preventDefault();
    e.stopPropagation();
    const from = at() ?? l.t0;
    ui.setPlaying(false);
    look(step === "start" ? l.t0 : step === "end" ? l.t1 : Math.max(l.t0, Math.min(l.t1, from + step * MIN)));
  };

  /** "Engine 6.9 kn, wind 30 kn, 54° port" */
  const how = createMemo(() => {
    const t = at();
    const h = t === null ? null : line()!.how(t);
    if (!h?.byWind) return "";
    const wind = h.wind ? `wind ${h.wind.kn.toFixed(0)} kn, ${Math.abs(h.wind.off)}° ${h.wind.off < 0 ? "port" : "starboard"}` : "no forecast";
    return `${h.engine ? "Engine" : "Sails"} ${h.kn.toFixed(1)} kn, ${wind}`;
  });
  /** The trip as a line, dotted under engine as on the chart. */
  const engine = createMemo(() => {
    const l = line();
    if (!l || planner.dragging()) return [];
    const out: { left: number; width: number }[] = [];
    const n = 200;
    for (let i = 0; i < n; i++) {
      if (!l.how(l.t0 + ((i + 0.5) / n) * (l.t1 - l.t0))?.engine) continue;
      const last = out[out.length - 1];
      if (last && Math.abs(last.left + last.width - i / n) < 1e-9) last.width += 1 / n;
      else out.push({ left: i / n, width: 1 / n });
    }
    return out;
  });

  const spoken = (): string => {
    const t = at();
    if (t === null) return "Slide to see where you are when";
    return [clock(t), name(), how(), dark() ? "after dark" : ""].filter(Boolean).join(", ");
  };

  return (
    <div class="rp rp-way" data-device={p.ctx.device()} classList={{ "rp-sliding": slide()?.sliding() }}>
      <div
        ref={hit}
        class="rp-day"
        role="slider"
        tabindex="0"
        aria-label="On the way"
        aria-valuemin="0"
        aria-valuemax={Math.round(Math.min(span(), 100 * DAY) / MIN)}
        aria-valuenow={Math.round((share() * span()) / MIN)}
        aria-valuetext={spoken()}
        on:keydown={onKey}
      >
        <div ref={track} class="rp-trk">
          <div class="rp-line">
            <Index each={engine()}>{(e) => <s style={{ left: `${e().left * 100}%`, width: `${e().width * 100}%` }} />}</Index>
          </div>
          <div class="rp-bed" style={{ background: paint() }} />
          <Index each={stays()}>{(s) => <u style={{ left: s().left, width: s().width }} />}</Index>
          <em ref={thumb} class="rp-thumb" />
        </div>
      </div>
    </div>
  );
}
