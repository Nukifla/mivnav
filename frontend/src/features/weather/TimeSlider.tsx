// The time slider: drag anywhere on it and the wind follows the finger; the
// forecast is already on the screen, so nothing loads.

import { createEffect, createMemo, createSignal, For, onCleanup, Show, type Component } from "solid-js";
import Pause from "lucide-solid/icons/pause";
import Play from "lucide-solid/icons/play";
import { PLAY_SPEED, type ForecastModel } from "./model";

const HOUR = 3600;

/** Local midnights inside `[from, to]`, unix seconds. */
export function midnights(from: number, to: number): number[] {
  const d = new Date(from * 1000);
  d.setHours(24, 0, 0, 0);
  const out: number[] = [];
  while (d.getTime() / 1000 < to) {
    out.push(d.getTime() / 1000);
    d.setDate(d.getDate() + 1);
  }
  return out;
}

/** "Mon 14:00", to the nearest ten minutes. */
export function momentLabel(t: number): string {
  const d = new Date(Math.round(t / 600) * 600_000);
  const day = d.toLocaleDateString(undefined, { weekday: "short", day: "numeric" });
  const two = (n: number) => String(n).padStart(2, "0");
  return `${day} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

const TimeSlider: Component<{ model: ForecastModel }> = (props) => {
  const m = () => props.model;
  let track: HTMLDivElement | undefined;
  const [dragging, setDragging] = createSignal(false);
  const span = () => m().range() ?? [0, 1];
  const frac = (t: number) => (t - span()[0]) / (span()[1] - span()[0]);
  const pct = (f: number) => `${(f * 100).toFixed(2)}%`;

  const days = createMemo(() => {
    const [from, to] = span();
    if (!m().range()) return [];
    const edges = [from, ...midnights(from, to), to];
    return edges.slice(0, -1).map((start, i) => {
      const end = edges[i + 1]!;
      return { start, width: end - start, label: new Date((start + end) * 500) };
    });
  });

  const moveTo = (e: PointerEvent) => {
    const r = track!.getBoundingClientRect();
    const f = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
    m().setTime(span()[0] + f * (span()[1] - span()[0]));
  };
  const down = (e: PointerEvent) => {
    e.preventDefault();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    m().setPlaying(false);
    setDragging(true);
    moveTo(e);
  };
  const up = () => {
    if (!dragging()) return;
    setDragging(false);
    m().setTime(Math.round(m().time() / HOUR) * HOUR);
  };
  const key = (e: KeyboardEvent) => {
    const step = { ArrowRight: 1, ArrowLeft: -1, PageUp: 24, PageDown: -24 }[e.key];
    if (step === undefined) return;
    e.preventDefault();
    m().setPlaying(false);
    m().setTime(m().time() + step * HOUR);
  };

  createEffect(() => {
    if (!m().playing()) return;
    let last = performance.now();
    let id = requestAnimationFrame(function tick(now) {
      const t = m().time() + ((now - last) / 1000) * PLAY_SPEED * HOUR;
      last = now;
      m().setTime(t);
      if (t >= span()[1]) m().setPlaying(false);
      else id = requestAnimationFrame(tick);
    });
    onCleanup(() => cancelAnimationFrame(id));
  });
  const play = () => {
    // From the end, start over.
    if (!m().playing() && m().time() >= span()[1] - 60) m().setTime(span()[0]);
    m().setPlaying(!m().playing());
  };

  return (
    <div class="flex items-center gap-2" data-no-drag>
      <button
        type="button"
        class="grid size-11 flex-none place-items-center rounded-full bg-chrome-2 text-fg focus-ring"
        aria-label={m().playing() ? "Pause" : "Play the forecast"}
        onClick={play}
      >
        <Show when={m().playing()} fallback={<Play size={18} />}>
          <Pause size={18} />
        </Show>
      </button>
      <div
        ref={track}
        class="relative h-14 flex-1 cursor-pointer touch-none select-none rounded focus-ring"
        role="slider"
        tabindex="0"
        aria-label="Forecast time"
        aria-valuemin={span()[0]}
        aria-valuemax={span()[1]}
        aria-valuenow={Math.round(m().time())}
        aria-valuetext={momentLabel(m().time())}
        onPointerDown={down}
        onPointerMove={(e) => dragging() && moveTo(e)}
        onPointerUp={up}
        onPointerCancel={up}
        onKeyDown={key}
      >
        <div class="absolute inset-x-0 top-3 h-2 rounded-full bg-chrome-2" />
        <div class="absolute left-0 top-3 h-2 rounded-full bg-accent" style={{ width: pct(frac(m().time())) }} />
        <For each={days()}>
          {(d, i) => (
            <div
              class="pointer-events-none absolute bottom-0 top-3 overflow-hidden text-center text-[11px] text-fg-2"
              classList={{ "border-l border-line": i() > 0 }}
              style={{ left: pct(frac(d.start)), width: pct(d.width / (span()[1] - span()[0])) }}
            >
              {/* A sliver of a day has no room for its name. */}
              <Show when={d.width >= 10 * HOUR}>
                <span class="absolute inset-x-0 bottom-1 whitespace-nowrap">
                  {d.label.toLocaleDateString(undefined, days().length > 8 ? { day: "numeric" } : { weekday: "short" })}
                </span>
              </Show>
            </div>
          )}
        </For>
        <div
          class="pointer-events-none absolute top-1 size-6 -translate-x-1/2 rounded-full border-2 border-accent bg-chrome shadow"
          style={{ left: pct(frac(m().time())) }}
        />
      </div>
    </div>
  );
};

export default TimeSlider;
