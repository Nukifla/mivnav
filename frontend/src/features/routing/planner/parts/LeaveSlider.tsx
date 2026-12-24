// When to leave: a day of light and dark from now on, with the trip lying on
// it. The thumb is the departure, the dot at the other end the arrival.

import { createEffect, createMemo, createSignal, For, on, onCleanup, onMount, type JSX } from "solid-js";
import type { PlannerCtx } from "../ctx";
import { clock } from "./format";
import { bindSlide, keyStep, slideTo, type Slide } from "./slide";
import { isDark, shadeGradient, shades, sunEvents } from "./sun";
import { DAY, departAt, departBy, MIN } from "./times";
import "./parts.css";

/** Now moves the whole day along; a third of a minute is a third of a pixel. */
const TICK_MS = 20_000;
/** Half of a dusk, as a share of the day. */
const DUSK = 0.012;
/** Closer than this and "Sunset" and "Sunrise" would touch: times only. */
const WORDS_PX = 92;
/** Half a label, so that it stays inside the track. */
const HALF_WORD = 42;
const HALF_TIME = 16;

export function LeaveSlider(p: { ctx: PlannerCtx }): JSX.Element {
  const { planner, ui } = p.ctx;
  const [now, setNow] = createSignal(p.ctx.now());
  const [slide, setSlide] = createSignal<Slide>();
  let hit!: HTMLDivElement;
  let track!: HTMLDivElement;
  let trip!: HTMLElement;
  let thumb!: HTMLElement;

  createEffect(() => {
    if (!planner.open()) return;
    setNow(p.ctx.now());
    const timer = setInterval(() => !slide()?.sliding() && setNow(p.ctx.now()), TICK_MS);
    onCleanup(() => clearInterval(timer));
  });

  /** To a tenth of a degree: the boat under way must not redo the day. */
  const start = createMemo(
    () => {
      const s = planner.stops()[0] ?? planner.boatAt();
      return s ? { lat: Math.round(s.lat * 10) / 10, lng: Math.round(s.lng * 10) / 10 } : null;
    },
    null,
    { equals: (a, b) => a === b || (!!a && !!b && a.lat === b.lat && a.lng === b.lng) },
  );
  const day = createMemo(() => {
    const at = start();
    const t0 = now();
    if (!at) return { paint: "var(--rp-lt)", events: [], all: "" };
    const list = shades(t0, t0 + DAY, at);
    const events = sunEvents(t0, t0 + DAY, at).map((e) => ({ ...e, share: (e.ms - t0) / DAY }));
    return {
      paint: shadeGradient(list, DUSK),
      events,
      all: events.length ? "" : list[0]!.dark ? "Dark all day" : "Light all day",
    };
  });
  const words = createMemo(() => {
    const w = slide()?.width() ?? 0;
    const e = day().events;
    return e.every((x, i) => i === 0 || (x.share - e[i - 1]!.share) * w > WORDS_PX);
  });

  const depart = (): number => planner.departMs() ?? now();
  const share = (): number => (depart() - now()) / DAY;
  const secs = createMemo(() => {
    const s = planner.summary();
    return s ? (s.etaMs - s.departMs) / 1000 : 0;
  });
  const eta = (): number | undefined => planner.summary()?.etaMs;
  const late = createMemo(() => {
    const t = eta();
    const s = planner.stops();
    const end = s[s.length - 1];
    return t !== undefined && !!end && isDark(t, end);
  });

  onMount(() => {
    const s = bindSlide(hit, track, {
      onStart: () => {
        ui.setAt(null);
        ui.setSpot(null);
      },
      onSlide: (v) => {
        const q = departAt(v, now());
        if (q !== planner.departMs()) planner.setDepart(q);
      },
      onEnd: () => {
        planner.endStep();
        return share();
      },
    });
    s.motion.track(trip, slideTo);
    s.motion.track(thumb, slideTo);
    // A departure from elsewhere glides; the clock ticking on just is.
    createEffect(on(() => planner.departMs(), () => s.place(share(), true)));
    createEffect(on(now, () => s.place(share(), false)));
    setSlide(s);
  });

  const onKey = (e: KeyboardEvent): void => {
    const step = keyStep(e);
    if (step === null) return;
    e.preventDefault();
    e.stopPropagation();
    planner.setDepart(departBy(step, planner.departMs(), now()));
  };

  const spoken = (): string => {
    const t = eta();
    const from = planner.departMs() === null ? `Leave now, ${clock(depart())}` : `Leave ${clock(depart())}`;
    return t === undefined ? from : `${from}, arrive ${clock(t)}${late() ? ", after dark" : ""}`;
  };

  return (
    <div
      ref={hit}
      class="rp rp-day"
      data-device={p.ctx.device()}
      classList={{ "rp-sliding": slide()?.sliding() }}
      role="slider"
      tabindex="0"
      aria-label="Leave"
      aria-valuemin="0"
      aria-valuemax="1440"
      aria-valuenow={Math.round(Math.max(0, share()) * 1440)}
      aria-valuetext={spoken()}
      on:keydown={onKey}
      onBlur={() => planner.endStep()}
    >
      <div ref={track} class="rp-trk">
        <div class="rp-bed" style={{ background: day().paint }} />
        <div class="rp-clip">
          <i ref={trip} class="rp-trip" style={{ width: `${(((secs() * 1000) / DAY) * (slide()?.width() ?? 0)).toFixed(1)}px` }}>
            <i classList={{ "rp-late": late() }} hidden={secs() < (5 * MIN) / 1000} />
          </i>
        </div>
        <em ref={thumb} class="rp-thumb" />
      </div>
      <div class="rp-suns" aria-hidden="true">
        <For each={day().events}>
          {(e) => {
            const half = (): number => (words() ? HALF_WORD : HALF_TIME);
            return (
              <span style={{ left: `clamp(${half()}px, ${(e.share * 100).toFixed(2)}%, calc(100% - ${half()}px))` }}>
                {words() ? (e.up ? "Sunrise " : "Sunset ") : ""}
                {clock(e.ms)}
              </span>
            );
          }}
        </For>
        <span class="rp-all">{day().all}</span>
      </div>
    </div>
  );
}
