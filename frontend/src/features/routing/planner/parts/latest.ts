// One question at a time, always the newest next: typing fast asks the server
// at its own pace instead of once per letter.

export interface Latest<Q> {
  ask(q: Q): void;
  /** Forget what is under way and what waits. */
  drop(): void;
}

export function createLatest<Q, A>(
  ask: (q: Q) => Promise<A>,
  /** `answer` is undefined when the question failed. */
  got: (q: Q, answer: A | undefined) => void,
): Latest<Q> {
  let run = 0;
  let busy = false;
  let next: { q: Q } | null = null;
  const go = (q: Q): void => {
    const mine = run;
    busy = true;
    const done = (a: A | undefined): void => {
      if (mine !== run) return;
      busy = false;
      const n = next;
      next = null;
      // An older answer still beats an empty screen, so it is shown as well.
      got(q, a);
      if (n && mine === run && !busy) go(n.q);
    };
    ask(q).then(done, () => done(undefined));
  };
  return {
    ask(q) {
      if (busy) next = { q };
      else go(q);
    },
    drop() {
      run++;
      busy = false;
      next = null;
    },
  };
}
