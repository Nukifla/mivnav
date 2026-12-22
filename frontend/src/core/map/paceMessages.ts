// Results from MapLibre's workers are taken in a few ms per frame while the
// chart moves. Unpacking a tile costs 5-15 ms on a phone, and the workers
// finish when they finish: three in one frame made a visible stutter.
//
// Order is kept, and at least one message is handled every frame. Not public
// API; if it moves, nothing is changed. See docs/architecture/smooth-map.md.

import type { Map as MLMap } from "maplibre-gl";

const FRAME_MS = 4;
/** With long frames, this share of the time instead: a slow device draws few
 * frames, and 4 ms in each would never get through the tiles. */
const SHARE = 0.25;
const AT_REST_MS = 12;
/** Frames stop in a hidden tab; the messages must not. */
const NO_FRAME_MS = 250;

interface Actor {
  receive(message: unknown): void;
}

/** `urgent`: something on screen is waiting, so take in everything there is. */
export function paceMessages(map: MLMap, urgent: () => boolean = () => false): void {
  const paced = new WeakSet<Actor>();
  const waiting: (() => void)[] = [];
  let spent = 0;
  let budget = FRAME_MS;
  let drainedAt = -Infinity;
  let scheduled = false;
  let fallback: ReturnType<typeof setTimeout> | undefined;

  const drain = () => {
    if (!scheduled) return; // the other of the two timers was first
    scheduled = false;
    clearTimeout(fallback);
    spent = 0;
    const now = performance.now();
    // After a rest the time since the last frame is not a frame's length.
    const frame = now - drainedAt < NO_FRAME_MS ? now - drainedAt : 0;
    drainedAt = now;
    if (urgent()) budget = Infinity;
    else budget = map.isMoving() ? Math.max(FRAME_MS, frame * SHARE) : AT_REST_MS;
    while (waiting.length && spent < budget) run(waiting.shift()!);
    if (waiting.length || spent > 0) nextFrame();
  };
  const nextFrame = () => {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(drain);
    fallback = setTimeout(drain, NO_FRAME_MS);
  };
  const run = (handle: () => void) => {
    const from = performance.now();
    try {
      handle();
    } finally {
      spent += performance.now() - from;
    }
  };

  const install = () => {
    const actors = (map.style as unknown as { dispatcher?: { actors?: Actor[] } } | undefined)?.dispatcher?.actors;
    for (const actor of actors ?? []) {
      if (paced.has(actor) || typeof actor.receive !== "function") continue;
      paced.add(actor);
      const receive = actor.receive;
      actor.receive = (message) => {
        const handle = () => receive.call(actor, message);
        if (waiting.length === 0 && (!map.isMoving() || spent < budget || urgent())) {
          if (!map.isMoving()) return handle();
          run(handle);
        } else waiting.push(handle);
        nextFrame();
      };
    }
  };
  install();
  map.on("style.load", install);
}
