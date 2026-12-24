// Everything about alarms except how they look: what fires, who accepted it,
// what makes noise. The rules are AlarmStrip's; new here is that an accepted
// alarm stays in the list until the danger is over, and asks again when it
// gets clearly worse.

import { createComputed, createEffect, createMemo, createSignal, on, onCleanup, untrack, type Accessor } from "solid-js";
import { audibleAlerts, rearm } from "../../chrome/alarms";
import { createBrowserSink, createSiren, shouldSound, type Siren } from "../../chrome/alarmSound";
import { alerts, urgencyOf, type Alert, type Instrument, type Registry } from "../../chrome/registry";
import { accept as acceptMark, judge, keyOf, rank, type Marks } from "./state";
import type { AlarmAction, AlarmFace, AlarmLook, AlarmMore } from "./types";

export interface UseAlarmsOptions {
  /** The whole registry: hiding a value never hides its alarm. */
  reg: Registry;
  /** Sound for every alarm, not only those that ask for it themselves. */
  alarmSound?: Accessor<boolean>;
  /** Looks by instrument id. An instrument's own `alarm` goes first. */
  looks?: Readonly<Record<string, AlarmLook>>;
  /** Injected by tests. */
  siren?: Siren;
}

export interface AlarmRow {
  /** Instrument id, plus what it is about when that can change. */
  key: string;
  /** Its place among the alarms on the screen, whatever the danger. */
  order: number;
  title: Accessor<string>;
  detail: Accessor<string>;
  face: Accessor<AlarmFace | null>;
  /** What there is to read when it is pulled all the way down. */
  more: Accessor<AlarmMore | null>;
  /** There is such a thing at all. */
  deep: Accessor<boolean>;
  actions: Accessor<readonly AlarmAction[]>;
  accepted: Accessor<boolean>;
  /** "closer now", once it came back; else "". */
  worse: Accessor<string>;
  /** Minutes the mute button gives; null = no such button. */
  muteMin: Accessor<number | null>;
  quiet: Accessor<boolean>;
  accept(): void;
  mute(): void;
}

export interface Alarms {
  /** In order of danger. The same row objects while an alarm lasts. */
  rows: Accessor<readonly AlarmRow[]>;
  /** Somebody still has to answer one. */
  unaccepted: Accessor<boolean>;
  /** For a screen reader: said once when an alarm starts or comes back. */
  spoken: Accessor<string>;
}

interface Item {
  key: string;
  subject: string;
  alert: Alert;
  look: AlarmLook | undefined;
  critical: boolean;
  acceptedThere: boolean;
  severity: number | null;
}

/** The title without its emoji: the card draws a proper sign. */
export const plainTitle = (t: string): string => t.replace(/^[\p{Extended_Pictographic}\uFE0F\s]+/u, "");

/** Accepted where it comes from, and still going on. The registry then only
 * allows it `notice`, so `alerts()` no longer lists it. */
function acceptedThere(reg: Registry): Alert[] {
  const out: Alert[] = [];
  for (const i of reg.instruments) {
    if (!i.alertText || !i.graphics?.seen || urgencyOf(i) !== "notice" || !i.graphics.seen()) continue;
    const [title, detail] = i.alertText();
    out.push({ id: i.id, title, detail, ack: i.onAck, critical: i.alertCritical });
  }
  return out;
}

export function useAlarms(o: UseAlarmsOptions): Alarms {
  const lookOf = (id: string): AlarmLook | undefined =>
    (o.reg.instruments.find((i) => i.id === id) as (Instrument & { alarm?: AlarmLook }) | undefined)?.alarm ?? o.looks?.[id];

  const items = createMemo<readonly Item[]>(() => {
    const firing = alerts(o.reg);
    const item = (alert: Alert, there: boolean): Item => {
      const look = lookOf(alert.id);
      const subject = look?.subject?.() ?? "";
      return {
        key: keyOf({ id: alert.id, subject }),
        subject,
        alert,
        look,
        critical: !!alert.critical,
        acceptedThere: there,
        severity: look?.severity?.() ?? null,
      };
    };
    const all = [...firing.map((a) => item(a, false)), ...acceptedThere(o.reg).map((a) => item(a, true))];
    const order = new Map(o.reg.instruments.map((i, n) => [i.id, n]));
    const place = (i: Item) => rank({ id: i.alert.id, critical: i.critical }) * 1e4 + (order.get(i.alert.id) ?? 0);
    return all.sort((a, b) => place(a) - place(b));
  });

  // Before anything is drawn, so a new alarm is never shown as an old one.
  const [marks, setMarks] = createSignal<Marks>(new Map());
  createComputed(() => {
    const firing = items().map((i) => ({
      id: i.alert.id,
      subject: i.subject,
      acceptedThere: i.acceptedThere,
      sound: !!i.alert.sound,
      severity: i.severity,
    }));
    setMarks((was) => judge(was, firing));
  });

  // Mute: quiet on this screen at once, for as long as the alarm says, while
  // the source's own silence catches up. Dropped when the alarm stops or gets
  // worse.
  const [muted, setMuted] = createSignal<ReadonlySet<string>>(new Set<string>());
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  onCleanup(() => timers.forEach(clearTimeout));
  const unmute = (id: string) => {
    clearTimeout(timers.get(id));
    timers.delete(id);
    setMuted((prev) => (prev.has(id) ? new Set([...prev].filter((x) => x !== id)) : prev));
  };
  createEffect(() => {
    const all = items().map((i) => i.alert);
    setMuted((prev) => {
      const next = rearm(all, prev);
      return next.size === prev.size ? prev : next;
    });
  });
  const worseKeys = createMemo(() => items().filter((i) => marks().get(i.key)?.worse).map((i) => i.alert.id).join());
  createEffect(on(worseKeys, (now, before) => {
    const had = new Set((before ?? "").split(","));
    for (const id of now.split(",")) if (id && !had.has(id)) unmute(id);
  }));

  const open = createMemo(() => items().filter((i) => !marks().get(i.key)?.accepted));

  const siren = o.siren ?? createSiren(createBrowserSink());
  onCleanup(() => siren.dispose());
  createEffect(() => {
    const heard = open().map((i): Alert => {
      const m = marks().get(i.key);
      if (!m?.worse || !i.acceptedThere) return i.alert;
      // The source thinks it is dealt with, so it asks for nothing; but it got
      // worse. Sound as it did before, and when in doubt, sound.
      return { ...i.alert, silenced: false, sound: m.asked ?? i.look?.sounds?.() ?? true };
    });
    const up = audibleAlerts(heard, muted());
    const enabled = o.alarmSound?.() ?? false;
    siren.set(
      shouldSound({ enabled, unackedAlarms: up.length, soundRequested: up.filter((a) => a.sound).length }),
      up.some((a) => a.critical && (enabled || a.sound)),
    );
  });

  const byKey = createMemo(() => new Map(items().map((i) => [i.key, i])));
  const made = new Map<string, AlarmRow>();
  const rowFor = (key: string): AlarmRow => {
    let last = untrack(byKey).get(key)!;
    const now = (): Item => (last = byKey().get(key) ?? last);
    const id = last.alert.id;
    return {
      key,
      order: o.reg.instruments.findIndex((i) => i.id === id),
      title: () => plainTitle(now().alert.title),
      detail: () => now().alert.detail,
      face: () => now().look?.face?.() ?? null,
      deep: () => now().look?.more !== undefined,
      more: () => now().look?.more?.() ?? null,
      actions: () => now().look?.actions?.() ?? [],
      accepted: () => !!marks().get(key)?.accepted,
      worse: () => (marks().get(key)?.worse ? (now().look?.worse ?? "worse now") : ""),
      muteMin: () => {
        const m = now().alert.mute;
        return m ? Math.round(m.seconds / 60) : null;
      },
      quiet: () => !!now().alert.silenced || muted().has(id),
      accept: () => {
        const i = untrack(now);
        setMarks((was) => acceptMark(was, key, i.severity));
        if (!i.acceptedThere) i.alert.ack?.();
      },
      mute: () => {
        const m = untrack(now).alert.mute;
        if (!m) return;
        setMuted((prev) => new Set([...prev, id]));
        clearTimeout(timers.get(id));
        timers.set(id, setTimeout(() => unmute(id), m.seconds * 1000));
        m.run();
      },
    };
  };
  // Fresh alerts come with every tick; the rows must not, or they would blink.
  const rows = createMemo<readonly AlarmRow[]>(
    () => {
      const keys = items().map((i) => i.key);
      for (const k of [...made.keys()]) if (!keys.includes(k)) made.delete(k);
      return keys.map((k) => {
        let r = made.get(k);
        if (!r) made.set(k, (r = untrack(() => rowFor(k))));
        return r;
      });
    },
    [],
    { equals: (a, b) => a.length === b.length && a.every((r, i) => r === b[i]) },
  );

  const [spoken, setSpoken] = createSignal("");
  createEffect(
    on(open, (now, before) => {
      const had = new Set((before ?? []).map((i) => i.key));
      const fresh = now.filter((i) => !had.has(i.key));
      // Nothing left to answer: an old alarm must not still be there to read.
      if (now.length === 0) setSpoken("");
      if (fresh.length === 0) return;
      setSpoken(
        fresh
          .map((i) => {
            const worse = untrack(marks).get(i.key)?.worse ? `, ${i.look?.worse ?? "worse now"}` : "";
            return `${plainTitle(i.alert.title)}${worse}. ${i.alert.detail}`;
          })
          .join(" "),
      );
    }),
  );

  return { rows, unaccepted: () => open().length > 0, spoken };
}
