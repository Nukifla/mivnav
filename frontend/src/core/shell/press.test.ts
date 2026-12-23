import { expect, test } from "bun:test";
import { bindPress } from "./press";

function card() {
  const el = new EventTarget() as unknown as HTMLElement;
  let on = false; // is the press on a control?
  Object.assign(el, { closest: () => (on ? {} : null) });
  const s = { can: true, opened: 0 };
  const off = bindPress(el, () => s.can, () => s.opened++);
  const at = (type: string, control = false) => {
    on = control;
    el.dispatchEvent(new Event(type));
  };
  return { s, off, at };
}

test("a press on the card opens it, also without a pointer", () => {
  const { s, at, off } = card();
  at("pointerdown");
  at("click");
  at("click");
  expect(s.opened).toBe(2);
  off();
  at("click");
  expect(s.opened).toBe(2);
});

test("a press that begins or ends on a control does not", () => {
  const { s, at } = card();
  at("pointerdown", true);
  at("click", true);
  at("pointerdown", true);
  at("click");
  at("pointerdown");
  at("click", true);
  expect(s.opened).toBe(0);
});

test("a press that stopped something moving does not", () => {
  const { s, at } = card();
  s.can = false;
  at("pointerdown");
  s.can = true;
  at("click");
  expect(s.opened).toBe(0);
  at("pointerdown");
  at("click");
  expect(s.opened).toBe(1);
});
