// Sizes and movement of one alarm: `t` is 1 as a card, 0 as a strip. No DOM.

import { emWidth, wrap } from "../values/fit";
import type { AlarmFace } from "./types";

export interface AlarmText {
  title: string;
  detail: string;
  worse: string;
  face: AlarmFace | null;
}

export interface AlarmGeo {
  w: number;
  pc: boolean;
  /** Heights. */
  card: number;
  strip: number;
  buttonTop: number;
  button: number;
  titleSize: number;
  bigSize: number;
  /** Widths left for the title. */
  cardTitle: number;
  stripTitle: number;
  /** The value's place in the strip; null = no room for it there. */
  valueX: number | null;
  /** What the answer button takes from a strip that still wants one. */
  answer: number;
  /** Lines the plain form's title may take. */
  titleLines: number;
}

const X = 86;
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const smooth = (a: number, b: number, v: number) => {
  const t = Math.min(1, Math.max(0, (v - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/** Em of a number, its spaces and units included. */
const num = (s: string) => emWidth(s, 600, -0.045);

export function alarmLayout(o: { w: number; pc: boolean; text: AlarmText; waiting: boolean }): AlarmGeo {
  const { w, pc, text } = o;
  const f = text.face;
  const narrow = w < 350;
  const button = pc ? 32 : 56;
  const answer = o.waiting ? (pc ? 104 : 100) : 0;
  const strip = pc ? 40 : o.waiting ? 56 : 50;
  const bigSize = narrow ? 36 : 44;
  if (!f) {
    const titleSize = pc ? 17 : 18;
    const room = w - X - 18;
    const title = Math.min(2, wrap(text.worse ? `${text.title}, ${text.worse}` : text.title, room / titleSize).length);
    const detail = text.detail ? wrap(text.detail, room / 14).length : 0;
    const buttonTop = Math.max(pc ? 82 : 84, Math.round(14 + title * titleSize * 1.25 + 3 + detail * 18 + 12));
    return {
      w, pc, strip, button, buttonTop, titleSize, bigSize, answer,
      card: buttonTop + button + 10,
      cardTitle: room,
      stripTitle: w - 52 - 18 - answer,
      valueX: null,
      titleLines: title,
    };
  }
  const big = num(f.big.v) * bigSize;
  const buttonTop = pc ? 82 : 84;
  const right = 18 + big * 0.58 + answer;
  const value = f.value ? (num(f.value.v) * 30 + 5 + emWidth(f.value.u, 500) * 23) * 0.6 : 0;
  const room = w - 52 - right - 10;
  const cardTitle = w - X - 18 - big - 10;
  // Some systems' fonts run wider than the one these widths are from.
  const long = emWidth(f.title, 600) * 1.08;
  const most = narrow ? 16 : pc ? 18 : 20;
  // A little smaller when that saves the end of it. A long name is cut anyway.
  const whole = (px: number) => Math.min(most, Math.floor((Math.min(cardTitle, px) - 2) / long));
  const titleSize = [whole(room - value - 12), whole(room)].find((s) => s >= 13) ?? most;
  const title = long * titleSize + 2;
  const fits = f.value !== null && room - value - 12 >= Math.min(title, o.waiting ? 150 : 90);
  const stripTitle = Math.max(30, Math.min(title, fits ? room - value - 12 : room));
  return {
    w, pc, strip, button, buttonTop, titleSize, bigSize, answer,
    card: buttonTop + button + 10,
    cardTitle,
    stripTitle,
    valueX: fits ? 52 + stripTitle + 12 : null,
    titleLines: 1,
  };
}

const n = (x: number) => String(Math.round(x * 1000) / 1000);
const move = (x: number, y: number, s = 1) => `translate3d(${n(x)}px,${n(y)}px,0) scale(${n(s)})`;

export const alarmPose = {
  /** Cuts off what is below the strip. The body moves back, as in the bar. */
  cut: (g: AlarmGeo, t: number) => ({ transform: `translate3d(0,${n((g.strip - g.card) * (1 - t))}px,0)` }),
  body: (g: AlarmGeo, t: number) => ({ transform: `translate3d(0,${n((g.card - g.strip) * (1 - t))}px,0)` }),
  icon: (g: AlarmGeo, t: number) => {
    const dy = (g.strip - 50) / 2;
    return { transform: move(lerp(10, 14, t), lerp(8 + dy, 12, t), lerp(0.58, 1, t)) };
  },
  title: (g: AlarmGeo, t: number) => ({ transform: move(lerp(52, X, t), lerp((g.strip - g.titleSize * 1.2) / 2, 15, t)) }),
  value: (g: AlarmGeo, t: number) => {
    const at = move(lerp(g.valueX ?? X, X, t), lerp((g.strip - 18) / 2, 42, t), lerp(0.6, 1, t));
    return { transform: at, opacity: g.valueX === null ? smooth(0.4, 0.9, t) : 1 };
  },
  big: (g: AlarmGeo, t: number) => ({
    transform: move(-g.answer * (1 - t), lerp((g.strip - g.bigSize * 0.58) / 2, 14, t), lerp(0.58, 1, t)),
  }),
  label: (_g: AlarmGeo, t: number) => ({ opacity: smooth(0.5, 1, t) }),
  asCard: (_g: AlarmGeo, t: number) => ({ opacity: smooth(0.35, 0.9, t) }),
  asStrip: (_g: AlarmGeo, t: number) => ({ opacity: 1 - smooth(0.1, 0.6, t) }),
};
