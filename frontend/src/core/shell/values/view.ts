// One value on screen. The DOM is built once for its size; after that a tick
// compares and writes only the text or attribute that changed. While `active()`
// is false it stops listening at the first change, and turning it true draws
// everything before the setter returns.

import { createReaction, createRenderEffect, onCleanup, untrack, type Accessor } from "solid-js";
import { urgencyOf, type Instrument } from "../../chrome/registry";
import { ageText, readFace, spoken, type Face } from "./face";
import { emWidth, fitLines, fitNumber, fitText, isNumeric, shapeOf } from "./fit";
import { layoutOf, type Layout } from "./layout";
import { createSlowQueue, type SlowQueue } from "./slow";
import { createTicks, type Tick } from "./ticks";
import type { Body, Drawing, Form, Size, Stat, ValueEnv } from "./types";

/** `update()` refreshes now, whatever `active` says: call it only when the card
 * must be right before it is shown some other way. */
export interface ValueView {
  el: HTMLElement;
  update(): void;
  dispose(): void;
}

export interface ValueViewOptions {
  inst: Instrument;
  size: Size;
  form: Form;
  w: number;
  h: number;
  /** Mouse, not finger: the PC's compact look. */
  fine: boolean;
  env: ValueEnv;
  active: Accessor<boolean>;
  /** The user added this value: it can never look urgent. */
  userAdded: boolean;
  /** It draws itself, but not at this size: say so instead of "—". */
  opens?: boolean;
  /** Draws an old-style widget cell into the card; returns its cleanup. */
  host?: (into: HTMLElement) => () => void;
}

/** A number keeps its smaller size this long, so 9.9 ↔ 10.0 does not pump. */
const GROW_AFTER_MS = 10_000;

const queues = new WeakMap<ValueEnv, SlowQueue>();
function queueOf(env: ValueEnv): SlowQueue {
  let q = queues.get(env);
  if (!q) queues.set(env, (q = createSlowQueue({ busy: () => env.busy() })));
  return q;
}

const tickers = new WeakMap<ValueEnv, (draw: () => void) => Tick>();
export function ticksOf(env: ValueEnv): (draw: () => void) => Tick {
  let t = tickers.get(env);
  if (!t) {
    t = createTicks({
      now: () => performance.now(),
      frame: (cb) => void requestAnimationFrame(cb),
      busy: () => env.busy(),
    });
    tickers.set(env, t);
  }
  return t;
}

function div(cls: string, parent?: HTMLElement): HTMLDivElement {
  const e = document.createElement("div");
  e.className = cls;
  parent?.append(e);
  return e;
}
function textIn(el: HTMLElement): (v: string) => void {
  const t = document.createTextNode("");
  el.append(t);
  let last = "";
  return (v) => {
    if (v === last) return;
    last = v;
    t.data = v;
  };
}
const px = (n: number) => `${Math.round(n * 2) / 2}px`;

export function createValueView(o: ValueViewOptions): ValueView {
  const { inst, env, form, size } = o;
  const g = inst.graphics;
  const name = g?.name ?? inst.label;
  const body: Body | null = g?.body?.({ w: o.w, h: o.h, size, form, fine: o.fine }) ?? null;

  const small = form === "shelf" || form === "row" || (form === "card" && size === "S");
  const pick = body || o.host ? undefined : small ? g?.mini : form === "pull" ? (g?.pull ?? g?.large) : size === "M" ? g?.medium : g?.large;
  const L: Layout = layoutOf({
    size,
    form,
    w: o.w,
    h: o.h,
    fine: o.fine,
    round: g?.round === true || (g?.round === "large" && (size === "L" || form === "pull")),
    drawing: !!pick,
    facts: !!g?.stats,
    right: body?.right ?? 0,
    lines: !!g?.lines,
  });

  /* ---- build ---- */
  const root = div("vc");
  root.dataset.form = form;
  root.dataset.size = size;
  if (o.fine) root.dataset.fine = "";
  if (o.w > 0) root.style.width = px(o.w);
  if (o.h > 0) root.style.height = px(o.h);
  root.setAttribute("role", body || o.host ? "group" : "img");

  let labelRoom = L.labelRoom;
  const label = div("vc-lb", root);
  const labelName = document.createElement("span");
  const labelMore = document.createElement("u");
  label.append(labelName, labelMore);
  labelName.textContent = name;
  const setMore = textIn(labelMore);
  const markBox = form === "row" ? div("vc-mk", root) : null;
  const num = div("vc-nm", root);
  const numText = document.createElement("b");
  const numUnit = document.createElement("small");
  num.append(numText, numUnit);
  const setNum = textIn(numText);
  const setUnit = textIn(numUnit);
  if (form !== "row") {
    label.style.left = num.style.left = px(L.x);
    label.style.top = px(L.labelY);
    label.style.maxWidth = px(labelRoom);
  }

  // Everything that is redrawn lazily goes through the shared queue, except
  // while catching up, when it is drawn at once.
  let live = false;
  let catching = true;
  const jobs: { dispose(): void }[] = [];
  let art: Drawing | null = null;
  let blank: boolean | undefined;
  const syncBlank = () => {
    const b = art?.empty?.() ?? false;
    if (b !== blank) root.classList.toggle("vc-blank", (blank = b));
  };
  if (pick) {
    art = pick({
      w: L.art.w,
      h: L.art.h,
      detail: small ? 0 : size === "M" && form === "card" ? 1 : 2,
      env,
      slow: (draw) => {
        const job = queueOf(env)(
          () => {
            draw();
            syncBlank();
          },
          () => live,
        );
        jobs.push(job);
        return () => (catching ? job.now() : job.kick());
      },
    });
    if (markBox) markBox.append(art.el);
    else {
      const a = div("vc-art", root);
      if (small) {
        // A mark sits in the corner, and the name keeps clear of it.
        const [mw, mh] = [Number(art.el.getAttribute("width")), Number(art.el.getAttribute("height"))];
        a.style.left = px(L.art.x + L.art.w - mw);
        a.style.top = px(mh > 24 ? L.art.y : L.labelY + 9 - mh / 2);
        labelRoom = Math.min(labelRoom, L.art.x + L.art.w - mw - 3 - L.x);
        label.style.maxWidth = px(labelRoom);
      } else {
        a.style.left = px(L.art.x);
        a.style.top = px(L.art.y);
      }
      a.append(art.el);
    }
  }
  if (body) root.append(body.el);

  const facts = L.stats && g?.stats ? buildFacts(root, L, small, o.fine) : null;
  const sub = !small && !body && !o.host && !g ? div("vc-sub", root) : null;
  const setSub = sub ? textIn(sub) : null;
  if (sub) {
    sub.style.left = px(L.x);
    sub.style.right = px(L.x);
  }
  let unhost: (() => void) | undefined;
  if (o.host) {
    const box = div("vc-host", root);
    unhost = o.host(box);
  }

  /* ---- update ---- */
  let urgency: string | undefined;
  let old: boolean | undefined;
  let missing: boolean | undefined;
  let aria = "";
  let fitKey = "";
  let sizePx = 0;
  let smallerAt = 0;
  let labelKey = "";
  let rowEm = g?.usual ? emWidth(g.usual, 600, -0.04) : 0;
  let text = "";

  const place = (fs: number, block: number) => {
    // Keep the baseline where the full size has it.
    const top = L.numY + Math.max(0, L.fs - fs) * (block > 1 ? 0 : 0.84);
    if (fs !== sizePx) {
      sizePx = fs;
      num.style.fontSize = px(fs);
    }
    num.style.top = px(top);
  };

  const fit = (f: Face, unit: string) => {
    const kind = f.lines ? "l" : isNumeric(f.value) ? "n" : "t";
    const key = `${kind}|${shapeOf(f.value)}|${unit}`;
    if (form === "row") {
      if (key !== fitKey) {
        fitKey = key;
        const em = Math.max(...f.value.split("\n").map((l) => emWidth(l, 600, -0.04)));
        num.dataset.kind = f.lines ? "l" : "n";
        if (!f.lines && em > rowEm) rowEm = Math.min(em, 8);
        // Only ever grows: neighbours move once, then never again.
        numText.style.minWidth = f.lines ? "" : px(rowEm * 20 + 1);
      }
      text = f.lines ? f.value.replace("\n", " ") : f.value;
      return;
    }
    if (kind === "n" && f.value.length > 0) {
      const now = performance.now();
      const same = key === fitKey;
      if (same && (sizePx >= L.fs || now - smallerAt < GROW_AFTER_MS)) return void (text = f.value);
      const want = fitNumber(f.value, unit, L.room, L.fs, L.unit);
      if (want <= sizePx || !fitKey || num.dataset.kind !== "n" || catching || now - smallerAt >= GROW_AFTER_MS) {
        num.dataset.kind = "n";
        place(want, 1);
      }
      if (want <= sizePx || same) smallerAt = now;
      fitKey = key;
      text = f.value;
      return;
    }
    // Words do not share a shape: "Skarvsundet" must be laid out for itself.
    const exact = `${kind}|${f.value}|${unit}`;
    if (f.lines ? key === fitKey : exact === fitKey) {
      if (f.lines) text = f.value;
      return;
    }
    num.dataset.kind = kind;
    if (f.lines) {
      fitKey = key;
      const l = f.value.split("\n");
      place(fitLines(l, L.room, L.textH, L.linesFs, 9), l.length);
      text = f.value;
      return;
    }
    fitKey = exact;
    const t = fitText(f.value, L.room, L.textH, L.textFs, L.textMin);
    place(t.size, t.lines.length);
    text = t.lines.join("\n");
    if (t.cut) root.title = f.value;
    else root.removeAttribute("title");
  };

  const update = () => {
    const f = readFace(inst, env, o.userAdded);
    if (o.opens && f.missing) f.value = "Open"; // nothing is missing: it needs room
    const isWords = !f.lines && !isNumeric(f.value);
    // On the shelf the unit sits beside the name, unless there is no room for
    // both: a number must never be left without its unit.
    let unit = isWords && form !== "row" ? "" : f.unit;
    let more = "";
    if (form === "shelf") {
      if (f.age !== null) more = ageText(f.age);
      else if (unit && emWidth(name, 400) * L.labelMin + 4 + emWidth(unit, 400) * L.labelMin <= labelRoom) {
        more = unit;
        unit = "";
      }
    } else if (form === "row") {
      if (f.age !== null) unit = ageText(f.age);
    } else more = f.age !== null ? ageText(f.age) : (g?.code ?? "");
    if (form !== "row") {
      const k = shapeOf(more);
      if (k !== labelKey || !labelKey) {
        labelKey = k || " ";
        fitLabel(more, f.age !== null);
      }
    }
    const shown = isWords && f.unit && form !== "row" ? { ...f, value: `${f.value} ${f.unit}` } : f;
    fit(shown, unit);
    setNum(text);
    setUnit(unit);
    setMore(more);

    if (f.urgency !== urgency) {
      urgency = f.urgency;
      if (urgency) root.dataset.u = urgency;
      else delete root.dataset.u;
    }
    if ((f.age !== null) !== old) root.classList.toggle("vc-old", (old = f.age !== null));
    if (f.missing !== missing) root.classList.toggle("vc-none", (missing = f.missing) && !o.opens);
    const say = (o.host || o.opens) && f.missing ? name : spoken(name, f);
    if (say !== aria) root.setAttribute("aria-label", (aria = say));

    if (art) {
      art.update();
      syncBlank();
    }
    body?.update();
    if (facts) facts(g!.stats!(env));
    if (setSub) {
      const r = inst.read({ density: 0, band: "rail", room: "board" });
      setSub(f.missing ? "" : (r.sub ?? ""));
    }
  };

  const fitLabel = (more: string, must: boolean) => {
    const at = (fs: number, m: string) => (emWidth(name, 400) + (m ? emWidth(m, must ? 600 : 400) : 0)) * fs + (m ? 5 : 0);
    let fs = L.labelFs;
    let show = true;
    // An old value's mark says nothing worth the room its age needs.
    const room = must && form === "shelf" ? L.labelRoom : labelRoom;
    if (form === "shelf") label.style.maxWidth = px(room);
    if (at(fs, more) > room) {
      // The letters are the first thing to go; an age or a unit never is.
      if (!must && form !== "shelf") show = false;
      while (fs > L.labelMin && at(fs, show ? more : "") > room) fs -= 0.5;
    }
    label.style.fontSize = px(fs);
    labelMore.style.display = show && more ? "" : "none";
  };

  // `update` runs tracked; the first change after it only ASKS for a redraw.
  // What must be seen now is not asked for: urgency, and the pilot's controls.
  let level = "";
  const levelNow = () => `${urgencyOf(inst)}|${env.linkAge() !== null}`;
  const draw = () => {
    level = untrack(levelNow);
    track(update);
  };
  const tick = ticksOf(env)(() => {
    if (live) draw();
  });
  const track = createReaction(() => {
    if (!live) return;
    if (body || levelNow() !== level) draw();
    else tick.ask();
  });
  createRenderEffect(() => {
    if (!o.active()) {
      if (live) body?.idle?.();
      live = false;
      catching = true;
      return;
    }
    live = true;
    draw();
    catching = false;
  });
  if (!live) untrack(update); // built ahead: never shown empty

  let gone = false;
  const dispose = () => {
    if (gone) return;
    gone = true;
    live = false;
    tick.dispose();
    for (const j of jobs) j.dispose();
    body?.dispose();
    unhost?.();
  };
  onCleanup(dispose);

  return {
    el: root,
    update: () => {
      catching = true;
      untrack(update);
      catching = false;
    },
    dispose,
  };
}

/** Up to three facts, their nodes made once. */
function buildFacts(root: HTMLElement, L: Layout, small: boolean, fine: boolean): (list: readonly Stat[]) => void {
  const st = L.stats!;
  const el = div(`vc-st${st.col ? " col" : ""}${st.side ? " side" : ""}`, root);
  if (st.left !== undefined) el.style.left = px(st.left);
  if (st.right !== undefined) el.style.right = px(st.right);
  if (st.top !== undefined) el.style.top = px(st.top);
  if (st.bottom !== undefined) el.style.bottom = px(st.bottom);
  el.style.maxWidth = px(st.w);
  const slots = Array.from({ length: small ? 0 : st.n }, () => {
    const d = div("", el);
    const b = document.createElement("b");
    const s = document.createElement("span");
    d.append(b, s);
    d.hidden = true;
    return { d, b: textIn(b), s: textIn(s), on: false };
  });
  // Side by side, the least important give way: none is ever half a number.
  const [big, little, gap] = fine ? [15, 13, 16] : [19, 13, 24];
  const fitting = (list: readonly Stat[]): number => {
    if (st.col) return st.n;
    let x = 0;
    for (let i = 0; i < list.length && i < st.n; i++) {
      x += Math.max(emWidth(list[i].value, 600, -0.02) * big, emWidth(list[i].label, 400) * little);
      if (x > st.w && i > 0) return i;
      x += gap;
    }
    return st.n;
  };
  return (list) => {
    const n = fitting(list);
    slots.forEach((k, i) => {
      const v = i < n ? list[i] : undefined;
      if (!!v !== k.on) k.d.hidden = !(k.on = !!v);
      if (!v) return;
      k.b(v.value);
      k.s(v.label);
    });
  };
}
