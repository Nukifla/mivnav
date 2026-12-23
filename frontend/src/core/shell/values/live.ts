// `readFace` as a signal, redrawn as sparingly as a card is (./view.ts): a new
// number waits its turn, a change of urgency or of the link does not.

import { createReaction, createRenderEffect, createSignal, onCleanup, untrack, type Accessor } from "solid-js";
import { urgencyOf, type Instrument } from "../../chrome/registry";
import { readFace, type Face } from "./face";
import type { ValueEnv } from "./types";
import { ticksOf } from "./view";

const KEYS = ["value", "unit", "lines", "missing", "age", "urgency"] as const;

export function liveFace(inst: Instrument, env: ValueEnv, active: Accessor<boolean>, userAdded: boolean): Accessor<Face> {
  const read = (): Face => readFace(inst, env, userAdded);
  const [face, setFace] = createSignal(untrack(read), { equals: (a, b) => KEYS.every((k) => a[k] === b[k]) });
  const levelNow = (): string => `${urgencyOf(inst)}|${env.linkAge() !== null}`;
  let level = "";
  let live = false;
  const draw = (): void => {
    level = untrack(levelNow);
    track(() => setFace(read()));
  };
  const tick = ticksOf(env)(() => live && draw());
  const track = createReaction(() => {
    if (!live) return;
    if (untrack(levelNow) !== level) draw();
    else tick.ask();
  });
  createRenderEffect(() => {
    live = active();
    if (live) draw();
  });
  onCleanup(() => {
    live = false;
    tick.dispose();
  });
  return face;
}
