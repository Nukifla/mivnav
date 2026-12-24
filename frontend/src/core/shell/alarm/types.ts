// What an alarm can add to its plain title and detail: numbers to show big,
// and a way to tell that it got worse after somebody accepted it.

export type AlarmIcon =
  /** A ring with a pointer: where the danger is, degrees from the bow. */
  | { kind: "dial"; deg: number | null }
  | { kind: "depth" | "anchor" | "mob" | "warn" };

export interface AlarmFace {
  icon: AlarmIcon;
  title: string;
  /** Beside the title: `0.15` `nm CPA`. */
  value: { v: string; u: string } | null;
  /** The number that matters most, and what it is. */
  big: { v: string; label: string };
  /** One short line more, where there is room: "Passes behind you". */
  sub?: string;
  /** The numbers are last known. */
  old?: boolean;
}

/** Everything else worth knowing. Worked out only while somebody looks. */
export interface AlarmMore {
  cells: readonly (readonly [value: string, label: string])[];
  /** What the picture shows, in words. */
  text: string;
  picture: AlarmPicture | null;
}

/** The boat is in the middle, its bow up. */
export type AlarmPicture =
  /** Another boat's way past ours: the closest point and its direction, any
   * scale, `y` ahead. */
  | { kind: "pass"; at: readonly [x: number, y: number]; way: readonly [x: number, y: number] }
  /** Depths, oldest first, and the limit. */
  | { kind: "depth"; samples: readonly number[]; limit: number }
  /** Something out there, degrees from the bow. */
  | { kind: "bearing"; deg: number };

export interface AlarmAction {
  label: string;
  run: () => void;
}

/** Every part is optional; without any an alarm shows its title and detail. */
export interface AlarmLook {
  /** Null: use the plain form after all. Reactive. */
  face?: () => AlarmFace | null;
  more?: () => AlarmMore | null;
  /** What can be done about it, once it is accepted. Reactive. */
  actions?: () => readonly AlarmAction[];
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
