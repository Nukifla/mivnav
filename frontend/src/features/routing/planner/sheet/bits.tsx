// Small pieces the frames share.

import ChevronDown from "lucide-solid/icons/chevron-down";
import Minus from "lucide-solid/icons/minus";
import Plus from "lucide-solid/icons/plus";
import { Index, onCleanup, type JSX } from "solid-js";
import type { Figure } from "./text";

export function Num(p: { of: Figure }): JSX.Element {
  return (
    <b>
      <Index each={p.of}>
        {(part) => (
          <>
            {part()[0]}
            <small>{part()[1]}</small>
          </>
        )}
      </Index>
    </b>
  );
}

export function Cell(p: { label: string; of: Figure; dark?: boolean; small?: boolean }): JSX.Element {
  return (
    <div class="ps-c" classList={{ dark: p.dark, small: p.small }}>
      <span>{p.label}</span>
      <Num of={p.of} />
    </div>
  );
}

export function IconButton(p: { label: string; hint?: string; class?: string; pressed?: boolean; onClick: () => void; children: JSX.Element }): JSX.Element {
  return (
    <button
      type="button"
      class={`ps-ib ${p.class ?? ""}`}
      aria-label={p.label}
      aria-pressed={p.pressed}
      title={p.hint ? `${p.label} (${p.hint})` : p.label}
      onClick={() => p.onClick()}
    >
      {p.children}
    </button>
  );
}

const HOLD_MS = 430;
const REPEAT_MS = 110;

/** A press, or many while it is held. */
function bindRepeat(el: HTMLElement, step: () => void): void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let repeated = false;
  const again = (): void => {
    repeated = true;
    step();
    timer = setTimeout(again, REPEAT_MS);
  };
  const stop = (): void => clearTimeout(timer);
  el.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    stop();
    repeated = false;
    timer = setTimeout(again, HOLD_MS);
  });
  for (const type of ["pointerup", "pointercancel", "pointerleave", "contextmenu"]) el.addEventListener(type, stop);
  el.addEventListener("click", (e) => {
    if (!repeated || e.detail === 0) step();
    repeated = false;
  });
  onCleanup(stop);
}

export function Stepper(p: { label: string; name?: string; value: string; unit: string; step: (by: 1 | -1) => void }): JSX.Element {
  const name = (): string => p.name ?? p.label;
  return (
    <div class="ps-step" role="group" aria-label={name()}>
      <button type="button" aria-label={`${name()}, less`} ref={(el) => bindRepeat(el, () => p.step(-1))}>
        <Minus size={17} />
      </button>
      <div class="ps-lab" aria-live="polite">
        <b>
          {p.value}
          <small>{p.unit}</small>
        </b>
        <span>{p.label}</span>
      </div>
      <button type="button" aria-label={`${name()}, more`} ref={(el) => bindRepeat(el, () => p.step(1))}>
        <Plus size={17} />
      </button>
    </div>
  );
}

/** Turned over by a transform: one picture for both ways. */
export function Fold(p: { up: boolean; size: number }): JSX.Element {
  return (
    <span class="ps-fold" classList={{ up: p.up }} aria-hidden="true">
      <ChevronDown size={p.size} />
    </span>
  );
}

export function Moon(): JSX.Element {
  return (
    <svg class="ps-moon" width="12" height="12" viewBox="0 0 24 24" fill="currentColor" role="img" aria-label="after dark">
      <path d="M20 14.5A8.5 8.5 0 1 1 9.500 4a7 7 0 0 0 10.500 10.500z" />
    </svg>
  );
}
