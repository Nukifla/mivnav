// Builds the dashboard's cards one at a time while nothing else happens, so
// that opening it only has to move it.

import { motionBusy } from "../motion";

type Idle = (cb: (left: () => number) => void) => void;

const browserIdle: Idle = (cb) => {
  if (typeof requestIdleCallback === "function") requestIdleCallback((d) => cb(() => d.timeRemaining()), { timeout: 400 });
  else
    setTimeout(() => {
      const t0 = performance.now();
      cb(() => 6 - (performance.now() - t0));
    }, 60);
};

export interface Ahead {
  /** `rank`: lower goes first; asked each time, as the page may change. */
  add(build: () => void, rank: () => number): () => void;
  /** Somebody is looking: build up to `rank` now, a little in every frame. */
  hurry(rank: number): void;
  left(): number;
}

interface Job {
  build: () => void;
  rank: () => number;
}

export function createAhead(
  idle: Idle = browserIdle,
  frame: (cb: () => void) => void = (cb) => void requestAnimationFrame(cb),
  busy: () => boolean = motionBusy,
): Ahead {
  const jobs = new Set<Job>();
  let armed = false;
  let rushing = -1;

  const next = (): { job: Job; rank: number } | undefined => {
    let best: { job: Job; rank: number } | undefined;
    for (const job of jobs) {
      const rank = job.rank();
      if (!best || rank < best.rank) best = { job, rank };
    }
    return best;
  };
  const run = (job: Job): void => {
    jobs.delete(job);
    job.build();
  };
  const arm = (): void => {
    if (armed || jobs.size === 0) return;
    armed = true;
    idle((left) => {
      armed = false;
      // Never in the middle of a movement; a page in view does not wait (`hurry`).
      if (!busy())
        do {
          const n = next();
          if (!n) break;
          run(n.job);
        } while (left() > 4);
      arm();
    });
  };
  const rush = (): void => {
    const t0 = performance.now();
    do {
      const n = next();
      if (!n || n.rank > rushing) return void (rushing = -1);
      run(n.job);
    } while (performance.now() - t0 < 3);
    frame(rush);
  };

  return {
    add(build, rank) {
      const job = { build, rank };
      jobs.add(job);
      arm();
      return () => void jobs.delete(job);
    },
    hurry(rank) {
      const was = rushing;
      rushing = Math.max(rushing, rank);
      if (was < 0) rush();
    },
    left: () => jobs.size,
  };
}
