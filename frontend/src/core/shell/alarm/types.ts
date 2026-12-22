// What an alarm can add to its plain title and detail: numbers to show big,
// and a way to tell that it got worse after somebody accepted it.

export type AlarmIcon =
  /** A ring with a pointer: where the danger is, degrees from the bow. */
  | { kind: "dial"; deg: number | null }
  | { kind: "depth" | "anchor" | "warn" };

export interface AlarmFace {
  icon: AlarmIcon;
  title: string;
  /** Beside the title: `0.15` `nm CPA`. */
  value: { v: string; u: string } | null;
  /** The number that matters most, and what it is. */
  big: { v: string; label: string };
  /** The numbers are last known. */
  old?: boolean;
}

/** Every part is optional; without any an alarm shows its title and detail. */
export interface AlarmLook {
  /** Null: use the plain form after all. Reactive. */
  face?: () => AlarmFace | null;
  /**
   * How bad it is, on a scale where ONE more is clearly worse: an accepted
   * alarm asks again when this has gone up by 1 since. Null = can't tell now.
   */
  severity?: () => number | null;
  /** Said after the title when it asks again: "closer now". */
  worse?: string;
  /** What this alarm is about right now (a vessel's id). Another subject is
   * another alarm, even on the same instrument. */
  subject?: () => string;
  /** Does the boat want this alarm to sound, accepted or not. Only used when
   * this screen never heard it ring before it was accepted. */
  sounds?: () => boolean;
}
