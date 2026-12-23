// A thumb on a track, for a finger, a mouse and the keyboard. The thumb is
// moved by transforms alone; the value is told at most once per frame.

import { createSignal, onCleanup, type Accessor } from "solid-js";
import { bindDrag, createMotion, SPRING, type Motion } from "../../../../../frontend/src/core/shell/motion";

export interface Slide {
  /** Track width, px. 0 until it is laid out. */
  readonly width: Accessor<number>;
  /** Where the thumb is, px from the left end. */
  readonly motion: Motion;
  readonly sliding: Accessor<boolean>;
  /** Bring the thumb there, unless a finger has it. */
  place(share: number, glide: boolean): void;
}

export interface SlideConfig {
  /** 0..1 along the track. Not more than once per frame. */
  onSlide(share: number): void;
  onStart?(): void;
  /** Let go, after the last `onSlide`. Returns where the thumb belongs. */
  onEnd(): number;
}

const clamp01 = (v: number): number => Math.max(0, Math.min(1, v));
const KEY_MIN: Record<string, number> = {
  ArrowRight: 15,
  ArrowUp: 15,
  ArrowLeft: -15,
  ArrowDown: -15,
  PageUp: 60,
  PageDown: -60,
};

/** Minutes a key moves the value by, or an end of the track. */
export function keyStep(e: KeyboardEvent): number | "start" | "end" | null {
  if (e.ctrlKey || e.metaKey || e.altKey) return null;
  if (e.key === "Home") return "start";
  if (e.key === "End") return "end";
  return KEY_MIN[e.key] ?? null;
}

export function bindSlide(hit: HTMLElement, track: HTMLElement, cfg: SlideConfig): Slide {
  const [width, setWidth] = createSignal(0);
  const [sliding, setSliding] = createSignal(false);
  const motion = createMotion(0, SPRING.snap);
  let goal = 0;

  const ro = new ResizeObserver(([e]) => {
    const w = e!.contentRect.width;
    if (w === width() || w === 0) return;
    const at = width() ? motion.value() / width() : goal;
    setWidth(w);
    motion.set((sliding() ? at : goal) * w);
  });
  ro.observe(track);

  const place = (share: number, glide: boolean): void => {
    const next = clamp01(share);
    if (sliding() || Math.abs(next - goal) * (width() || 1) < 0.05) return;
    goal = next;
    if (glide && width()) motion.to(next * width());
    else motion.set(next * width());
  };

  let left = 0;
  let share = 0;
  let frame = 0;
  const tell = (): void => {
    frame = 0;
    cfg.onSlide(share);
  };
  const to = (x: number): void => {
    share = clamp01((x - left) / (width() || 1));
    motion.set(share * width());
    if (!frame) frame = requestAnimationFrame(tell);
  };
  const begin = (): void => {
    left = track.getBoundingClientRect().left;
    setSliding(true);
    cfg.onStart?.();
  };
  const end = (): void => {
    if (frame) {
      cancelAnimationFrame(frame);
      tell();
    }
    setSliding(false);
    goal = clamp01(cfg.onEnd());
    // To the nearest quarter of an hour is a pixel or two: not worth a spring.
    if (Math.abs(goal - share) * width() < 2.5) motion.set(goal * width());
    else motion.to(goal * width());
  };
  const unbind = bindDrag(hit, {
    axis: "x",
    slop: 3,
    onStart: (d) => {
      begin();
      to(d.x);
    },
    onMove: (d) => to(d.x),
    onEnd: end,
    onTap: (e) => {
      begin();
      share = clamp01((e.clientX - left) / (width() || 1));
      cfg.onSlide(share);
      end();
    },
  });
  onCleanup(() => {
    ro.disconnect();
    unbind();
    cancelAnimationFrame(frame);
    motion.dispose();
  });
  return { width, motion, sliding, place };
}

export const slideTo = (v: number): { transform: string } => ({ transform: `translateX(${v.toFixed(2)}px)` });
