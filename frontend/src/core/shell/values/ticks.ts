// New numbers, spread out. The boat's whole picture lands at once, five times a
// second; redrawing twenty cards in that one frame would cost a frame on a slow
// tablet. So a few cards per frame, and none while something moves, for at most
// half a second. A change of urgency never comes through here: it is drawn at once.

const PER_FRAME = 3;
const FRAME_MS = 1.5;
const HOLD_MS = 500;

export interface TickSeams {
  now: () => number;
  frame: (cb: () => void) => void;
  busy: () => boolean;
}

export interface Tick {
  ask(): void;
  dispose(): void;
}

export function createTicks(seams: TickSeams): (draw: () => void) => Tick {
  const waiting = new Set<() => void>();
  let armed = false;
  let since = 0;

  const arm = () => {
    if (armed) return;
    armed = true;
    seams.frame(run);
  };
  const run = () => {
    armed = false;
    const t0 = seams.now();
    if (seams.busy() && t0 - since < HOLD_MS) return arm();
    let n = 0;
    for (const draw of waiting) {
      if (n >= PER_FRAME || (n > 0 && seams.now() - t0 >= FRAME_MS)) break;
      waiting.delete(draw);
      n++;
      draw();
    }
    // `since` is left alone: after a hold ran out, the rest follow at once.
    if (waiting.size) arm();
  };

  return (draw) => ({
    ask() {
      if (!waiting.size) since = seams.now();
      waiting.add(draw);
      arm();
    },
    dispose: () => void waiting.delete(draw),
  });
}
