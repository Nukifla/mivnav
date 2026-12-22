// Trend lines are the one costly thing on a card, so they are drawn at most
// about twice a second, a few per frame, and never while something moves.

const EVERY_MS = 500;
/** Work per frame on trend lines before the rest waits for the next one. */
const FRAME_MS = 2;

interface Job {
  draw: () => void;
  last: number;
  queued: boolean;
  dead: boolean;
}

export interface SlowSeams {
  now: () => number;
  frame: (cb: () => void) => void;
  later: (cb: () => void, ms: number) => void;
  busy: () => boolean;
}

/** One queue for all cards, so their redraws spread over frames together. */
export function createSlowQueue(seams: Partial<SlowSeams> = {}) {
  const now = seams.now ?? (() => performance.now());
  const frame = seams.frame ?? ((cb) => void requestAnimationFrame(cb));
  const later = seams.later ?? ((cb, ms) => void setTimeout(cb, ms));
  const busy = seams.busy ?? (() => false);
  const queue: Job[] = [];
  let armed = false;

  const run = () => {
    armed = false;
    if (busy()) return arm(100);
    const t0 = now();
    let next = Infinity;
    for (let i = 0; i < queue.length; ) {
      const j = queue[i];
      const wait = j.dead ? 0 : j.last + EVERY_MS - now();
      if (wait > 0) {
        next = Math.min(next, wait);
        i++;
        continue;
      }
      if (now() - t0 >= FRAME_MS) return arm(0);
      queue.splice(i, 1);
      j.queued = false;
      if (j.dead) continue;
      j.last = now();
      j.draw();
    }
    if (next < Infinity) arm(next);
  };
  const arm = (ms: number) => {
    if (armed) return;
    armed = true;
    if (ms <= 16) frame(run);
    else later(() => frame(run), ms);
  };

  /** `live()` false = off screen: the redraw is dropped, because the card
   * draws everything again (with `now`) when it comes back. */
  return (draw: () => void, live: () => boolean) => {
    const job: Job = {
      draw: () => {
        if (live()) draw();
      },
      last: -Infinity,
      queued: false,
      dead: false,
    };
    return {
      /** Ask for a redraw. */
      kick() {
        if (job.queued || job.dead) return;
        job.queued = true;
        queue.push(job);
        arm(0);
      },
      /** Redraw at once: the first drawing, or a card about to be shown. */
      now() {
        if (job.dead) return;
        job.last = now();
        draw();
      },
      dispose() {
        job.dead = true;
      },
    };
  };
}

export type SlowQueue = ReturnType<typeof createSlowQueue>;
