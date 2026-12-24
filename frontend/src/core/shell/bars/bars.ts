// The bars at the top as one thing: which is open, and one motion that carries
// them all. The route (or the anchor) comes first, then the alarms, always in
// the same order. Rules: one open at a time; an alarm that waits for an answer
// goes before everything; what the user chose for the route comes back after.

import { batch, createComputed, createMemo, createSignal, on, onCleanup, untrack, type Accessor } from "solid-js";
import { useBackDismiss } from "../../chrome/backStack";
import { deviceSetting } from "../../persist";
import type { AlarmRow, Alarms } from "../alarm/useAlarms";
import { bindDrag, createMotion, project, type Motion, type TrackStyle } from "../motion";
import { headView } from "../nav/head";
import { clamp, landAt } from "../nav/layout";
import type { NavSource, ShellRect, Stage } from "../nav/types";
import { alarmMost, sceneOf, type AlarmText, type BarIn, type Fixed, type Pose, type Room, type Scene } from "./layout";
import { heldBack, posesAt, pullPath, samePoses, wayTo, type Path, type Poses } from "./path";

/** The bar of the route or the anchor. */
export const NAV = "nav";
const SPRING = { stiffness: 380, damping: 37 };
/** A new alarm drops this little, to be readable from its first frame. */
const DROP = 10;
/** Px per second: no throw is faster, and a push that may not open anything. */
const FASTEST = 2500;
const NUDGE = 420;
/** Its shadow too. */
const SHADOW = 34;

const asStage = (raw: unknown): Stage => (raw === 0 || raw === 2 ? raw : 1);

export interface BarsOptions {
  /** Most important first: the anchor, then the route. */
  sources: Accessor<readonly NavSource[]>;
  alarms: Alarms;
  /** The part of the chart that can be seen, at rest. */
  rect: Accessor<ShellRect>;
  /** Fingers. False = PC: mouse and keys, no pulling. */
  coarse: Accessor<boolean>;
  phone: Accessor<boolean>;
  /** The route no bigger than this for now. What the user chose comes back. */
  most: Accessor<Stage>;
  /** The route's bar may show: the screen has been measured. */
  ready: Accessor<boolean>;
  /** Injected by tests. */
  motion?: Motion;
}

export interface Bars {
  motion: Motion;
  room: Accessor<Room>;
  scene: Accessor<Scene>;
  coarse: Accessor<boolean>;
  /** The source in the first bar; on its way out the last one. */
  nav: Accessor<NavSource | null>;
  /** The alarms on screen, those on their way out as well. */
  alarms: Accessor<readonly AlarmRow[]>;
  leaving(row: AlarmRow): boolean;
  fixed(key: string): Fixed | undefined;
  /** 0 tab, 1 open, 2 everything: where it is or will be. */
  size(key: string): Stage;
  most(key: string): Stage;
  /** The detail can be seen, or is about to be. */
  live(key: string): boolean;
  set(key: string, size: Stage): void;
  /** The route or the anchor as a tab, also when it is yet to come. */
  fold(): void;
  /** What a tap does: a tab opens, an open one shows all, or less again. */
  step(key: string): void;
  /** An element whose style follows its bar. */
  track(key: string, el: HTMLElement | SVGElement, f: (p: Pose) => TrackStyle): void;
  pull(key: string, el: HTMLElement, scroller: () => HTMLElement | undefined): void;
  /** Lower edge of the lowest bar, px from the top of the rect, at rest. */
  low: Accessor<number>;
  /** Where one is right now. */
  now(key: string): Pose | undefined;
}

export function createBars(o: BarsOptions): Bars {
  const [stage, setStage] = deviceSetting<Stage>("shell.navStage", { coerce: asStage });
  const active = createMemo(() => (o.ready() ? (o.sources().find((s) => s.active()) ?? null) : null));
  const nav = createMemo<NavSource | null>((prev) => active() ?? prev, null);
  const rows = o.alarms.rows;

  const room = createMemo<Room>(
    () => ({ left: o.rect().left, width: o.rect().width, height: o.rect().height, over: o.rect().top, pc: !o.coarse(), phone: o.phone() }),
    undefined as unknown as Room,
    { equals: (a, b) => !!a && (Object.keys(b) as (keyof Room)[]).every((k) => a[k] === b[k]) },
  );

  const textOf = (r: AlarmRow): AlarmText => {
    const f = r.face();
    const asks = !r.accepted();
    const worse = r.worse();
    const title = f?.title ?? r.title();
    const parts = f ? splitUnit(f.big.v) : null;
    return { kind: "alarm", title: f || !worse ? title : `${title}, ${worse}`, big: parts, value: f?.value ?? null, detail: f ? "" : r.detail(), asks, acts: r.actions().length > 0, more: r.deep() };
  };
  const list = createMemo<readonly BarIn[]>(() => {
    const out: BarIn[] = [];
    const s = active();
    if (s) {
      const h = headView(s, { short: true, narrow: false });
      const left = s.kind === "route" ? Math.max(1, s.marks().length - Math.max(0, s.target())) : 0;
      out.push({ key: NAV, text: { kind: s.kind, rows: left, value: h.value, unit: h.unit, pre: h.pre !== "" } });
    }
    for (const r of [...rows()].sort((a, b) => a.order - b.order)) out.push({ key: r.key, text: textOf(r) });
    return out;
  });

  /* ---- who is open ---- */
  const waiting = createMemo(() => rows().filter((r) => !r.accepted()));
  /** Of several that wait, the one somebody chose to see first. */
  const [ask, setAsk] = createSignal<{ key: string; size: 1 | 2 } | null>(null);
  /** An accepted one opened by hand. The route is folded meanwhile, and after. */
  const [hand, setHand] = createSignal<{ key: string; size: 1 | 2 } | null>(null);
  const [folded, setFolded] = createSignal(false);
  // A worse one than all that waited goes first, whatever was chosen before.
  createComputed(on(() => waiting()[0]?.key, () => setAsk(null)));
  createComputed(() => {
    const h = hand();
    if (h && !rows().some((r) => r.key === h.key && r.accepted())) setHand(null);
    if (rows().length === 0) setFolded(false);
  });
  const most = (key: string): Stage => {
    if (key === NAV) return waiting().length > 0 ? 0 : o.most();
    const t = list().find((b) => b.key === key)?.text;
    return t?.kind === "alarm" ? alarmMost(t, room()) : 1;
  };
  const open = createMemo<{ key: string | null; size: Stage }>(
    () => {
      const w = waiting();
      if (w.length > 0) {
        const a = ask();
        const chosen = a !== null && w.some((r) => r.key === a.key) ? a : { key: w[0]!.key, size: 1 as const };
        return { key: chosen.key, size: Math.min(chosen.size, most(chosen.key)) as Stage };
      }
      const h = hand();
      if (h) return { key: h.key, size: Math.min(h.size, most(h.key)) as Stage };
      const size = active() && !folded() ? (Math.min(stage(), o.most()) as Stage) : 0;
      return { key: size ? NAV : null, size };
    },
    { key: null, size: 0 },
    { equals: (a, b) => a.key === b.key && a.size === b.size },
  );
  const scene = createMemo<Scene>(() => sceneOf(list(), open().key, open().size, room()), undefined as unknown as Scene, {
    equals: (a, b) => !!a && a.open === b.open && a.size === b.size && samePoses(a.pose, b.pose) && JSON.stringify(a.fixed) === JSON.stringify(b.fixed),
  });

  /* ---- moving ---- */
  const m = o.motion ?? createMotion(0, SPRING);
  onCleanup(() => m.dispose());
  let path: Path = { lead: "", stops: [0], poses: [{}] };
  let seen = new Map<number, Poses>();
  const at = (v: number): Poses => {
    let p = seen.get(v);
    if (!p) {
      if (seen.size > 600) seen = new Map();
      seen.set(v, (p = posesAt(path, v)));
    }
    return p;
  };
  const follow = (p: Path): void => {
    path = p;
    seen = new Map();
  };

  const [shown, setShown] = createSignal<readonly AlarmRow[]>([]);
  const [navShown, setNavShown] = createSignal(false);
  const [live, setLive] = createSignal<string | null>(null);
  let drag: { key: string; lo: 0 | 1; from: Stage; at: number } | null = null;
  let hint: { lead: string; velocity?: number; via?: Poses } | null = null;
  let went = false;

  const go = (to: Scene, before?: Scene): void => {
    went = true;
    drag = null;
    const v = m.value();
    const now = at(v);
    const target: Record<string, Pose> = { ...to.pose };
    const from: Record<string, Pose> = {};
    const over = room().over;
    const old = untrack(shown);
    const there = new Set([...old.map((r) => r.key), ...(untrack(navShown) ? [NAV] : [])]);
    for (const k of there) {
      const p = now[k];
      if (!p) continue;
      from[k] = p;
      // It leaves as it is, upwards.
      if (!target[k]) target[k] = { ...p, y: -(p.h + over + SHADOW) };
    }
    let fresh: string | undefined;
    for (const k of Object.keys(to.pose)) {
      if (from[k]) continue;
      const p = to.pose[k]!;
      if (k !== NAV) fresh ??= k;
      from[k] = { ...p, y: k === NAV ? -(p.h + over + SHADOW) : -DROP };
    }
    const current = untrack(rows);
    setShown((was) => {
      const next = [...current, ...was.filter((r) => !current.includes(r) && !current.some((c) => c.key === r.key))].sort((a, b) => a.order - b.order);
      return next.length === was.length && next.every((r, i) => r === was[i]) ? was : next;
    });
    if (to.pose[NAV]) setNavShown(true);
    if (to.size === 2) setLive(to.open);

    const lead = hint?.lead ?? (to.open !== before?.open ? (to.open ?? before?.open) : to.open) ?? fresh ?? Object.keys(target)[0];
    if (!lead || !target[lead]) return;
    const speed = clamp(hint?.velocity ?? (lead === path.lead ? m.velocity() : 0), -FASTEST, FASTEST);
    if (samePoses(from, target) && speed === 0) {
      follow({ lead, stops: [0], poses: [target] });
      return void m.set(0);
    }
    const via = hint?.via ? { ...target, ...hint.via } : undefined;
    const way = wayTo(from, target, lead, via);
    follow(way.path);
    m.set(way.at);
    void m.to(way.end, { velocity: speed });
  };
  createComputed(
    on(scene, (to, before) => {
      // Only a number grew while a finger holds a bar: that can wait.
      if (drag && before && before.open === to.open && before.size === to.size && Object.keys(before.pose).join() === Object.keys(to.pose).join()) return;
      go(to, before);
    }),
  );
  // The bars' plates are cut from boxes as large as the room, also while every
  // bar stands where it stood.
  createComputed(on(room, () => m.refresh(), { defer: true }));
  m.onRest(() =>
    batch(() => {
      if (drag) return;
      const s = untrack(scene);
      setShown((was) => (was.every((r) => s.pose[r.key]) ? was : was.filter((r) => s.pose[r.key])));
      if (!s.pose[NAV]) setNavShown(false);
      setLive(s.size === 2 ? s.open : null);
    }),
  );

  /** Do `f`; move even if that leaves everything where it should be. */
  const change = (h: typeof hint, f: () => void): void => {
    hint = h;
    went = false;
    batch(f);
    if (!went) go(untrack(scene), untrack(scene));
    hint = null;
  };
  /** Not now: the alarm that has to be answered first gives a little. */
  const nudge = (): void => {
    const s = untrack(scene);
    if (s.open === null || m.moving()) return;
    follow({ lead: s.open, stops: [0], poses: [s.pose] });
    m.set(0);
    void m.to(0, { velocity: NUDGE });
  };
  const waits = (key: string) => untrack(waiting).some((r) => r.key === key);
  const size = (key: string): Stage => (scene().open === key ? scene().size : 0);

  const put = (key: string, n: Stage, velocity?: number, via?: Poses): void =>
    untrack(() => {
      if (!scene().pose[key]) return;
      const mine = waits(key);
      if (waiting().length > 0 && !mine) return nudge();
      change({ lead: key, velocity, via }, () => {
        if (key === NAV) {
          setHand(null);
          setFolded(false);
          setStage(n);
        } else if (mine) setAsk({ key, size: n === 2 ? 2 : 1 });
        else {
          if (n > 0) setFolded(true);
          setHand(n > 0 ? { key, size: n === 2 ? 2 : 1 } : null);
        }
      });
    });
  const step = (key: string): void =>
    untrack(() => {
      const n = size(key);
      if (n !== 1) return put(key, 1);
      if (most(key) === 2) return put(key, 2);
      if (key !== NAV && !waits(key)) put(key, 0);
    });

  useBackDismiss(
    () => open().size === 2 || (hand() !== null && open().key === hand()!.key),
    () => untrack(() => {
      const s = open();
      if (s.key) put(s.key, hand() ? 0 : 1);
    }),
  );

  return {
    motion: m,
    room,
    scene,
    coarse: o.coarse,
    nav: () => (navShown() ? nav() : null),
    alarms: shown,
    leaving: (r) => !rows().includes(r),
    fixed: (key) => scene().fixed[key],
    size,
    most,
    live: (key) => live() === key,
    set: put,
    fold: () => void setStage(0),
    step,
    track: (key, el, f) => {
      let last: Pose | undefined;
      onCleanup(m.track(el, (v) => ((last = at(v)[key] ?? last), last ? f(last) : {})));
    },
    pull: (key, el, scroller) => {
      let sizes: Poses[] = [];
      onCleanup(
        bindDrag(el, {
          axis: "y",
          filter: () => o.coarse() && untrack(scene).pose[key] !== undefined,
          scrollEl: scroller,
          onStart: () =>
            untrack(() => {
              const mine = waits(key);
              if ((waiting().length > 0 && !mine) || (key === NAV && o.most() === 0)) return;
              const v = m.grab();
              const from = size(key);
              const lo = mine && from > 0 ? 1 : 0;
              const s = scene();
              const now = at(v);
              const top = most(key);
              const of = (n: Stage): Poses => sceneOf(list(), key, n, room()).pose;
              sizes = [from > 0 ? sceneOf(list(), null, 0, room()).pose : s.pose, of(1)];
              if (top === 2) sizes.push(of(2));
              if (lo) sizes.shift();
              // Those on their way out hang where they are until let go.
              const rest = Object.fromEntries(Object.entries(now).filter(([k]) => !s.pose[k]));
              const p = pullPath(now, sizes.map((x) => ({ ...rest, ...x })), key);
              follow(p.path);
              drag = { key, lo, from, at: p.at };
              if (top === 2) setLive(key);
              m.set(p.at);
            }),
          onMove: (d) => {
            if (drag?.key === key) m.set(heldBack(path, drag.at + d.dy));
          },
          onEnd: (d) => {
            if (drag?.key !== key) {
              if (untrack(() => waiting().length > 0 && !waits(key))) nudge();
              return;
            }
            const { lo, from } = drag;
            drag = null;
            const v = m.value();
            const n = (landAt(path.stops, v, d.vy, project(v, d.vy)) + lo) as Stage;
            const via = sizes[1 - lo];
            // A tab let go again where it was: nothing was chosen.
            if (n === 0 && from === 0) return change({ lead: key, velocity: d.vy }, () => {});
            put(key, n, d.vy, via);
          },
        }),
      );
    },
    low: () => Math.max(0, ...Object.values(scene().pose).map((p) => p.h)),
    now: (key) => at(m.value())[key],
  };
}

/** `2.4 m` → the number, and its unit to set smaller. */
export function splitUnit(s: string): { v: string; u: string } {
  const it = /^(.+?)\s+([a-zµ/]{1,3})$/i.exec(s);
  return it ? { v: it[1]!, u: it[2]! } : { v: s, u: "" };
}
