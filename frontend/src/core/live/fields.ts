// One signal per key of an object that is replaced several times a second, so
// a reader of one field runs only when that field changes. Signals are made
// the first time a key is read.

import { createSignal, type Accessor, type Setter } from "solid-js";

export interface Fields {
  read(key: string): unknown;
  /** Call inside the same `batch` as the object's own signal. */
  update(next: object | null): void;
}

export function createFields(): Fields {
  let now: Record<string, unknown> | null = null;
  const signals = new Map<string, [Accessor<unknown>, Setter<unknown>]>();
  return {
    read(key) {
      let s = signals.get(key);
      if (!s) signals.set(key, (s = createSignal<unknown>(now?.[key])));
      return s[0]();
    },
    update(next) {
      now = next as Record<string, unknown> | null;
      for (const [key, [, set]] of signals) set(() => now?.[key]);
    },
  };
}
