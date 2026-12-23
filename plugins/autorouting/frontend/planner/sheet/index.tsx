// The planner's sheet. Its code is fetched once the app is up and idle, or at
// the first opening, so it costs the first paint nothing. Once there it stays
// mounted, hidden: opening is then only a movement.

import { createEffect, createSignal, lazy, onCleanup, onMount, Show, Suspense, type JSX } from "solid-js";
import type { PlannerCtx } from "../ctx";

const load = () => import("./Sheet");
const Sheet = lazy(load);

const IDLE_MS = 4_000;

export default function PlannerSheet(p: { ctx: PlannerCtx }): JSX.Element {
  const [wanted, setWanted] = createSignal(false);
  onMount(() => {
    const timer = setTimeout(() => {
      const idle = window.requestIdleCallback ?? ((f: () => void) => setTimeout(f, 0));
      idle(() => void load().then(() => idle(() => setWanted(true)), () => {}));
    }, IDLE_MS);
    onCleanup(() => clearTimeout(timer));
  });
  createEffect(() => p.ctx.planner.open() && setWanted(true));
  return (
    <Show when={wanted()}>
      <Suspense>
        <Sheet ctx={p.ctx} />
      </Suspense>
    </Show>
  );
}
