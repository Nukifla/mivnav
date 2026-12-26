// The fallback chip's sizing rule: box and letter scale together. Asserted on
// the class string from `chipClasses`, since this harness can't render a Solid
// component (renderToString throws under the browser condition).

import { describe, expect, test } from "bun:test";
import { chipClasses } from "./HitIcon";

describe("chipClasses (the fallback chip's box + letter sizing)", () => {
  test("with no class passed, the default carries both the 15px box and the 9px letter", () => {
    const cls = chipClasses("hazard");
    expect(cls).toContain("size-[15px]");
    expect(cls).toContain("text-[9px]");
    expect(cls).toContain("bg-alarm"); // priority colour still applied
  });

  test("a passed class replaces the sizing wholesale — box and letter scale together", () => {
    // What the carousel strip passes for the selected hit: box and letter both
    // grow in step with the neighbouring icons.
    const selected = chipClasses("hazard", "shrink-0 size-7 text-[15px]");
    expect(selected).toContain("size-7");
    expect(selected).toContain("text-[15px]");
    expect(selected).not.toContain("size-[15px]"); // default box gone
    expect(selected).not.toContain("text-[9px]"); // default letter gone

    // ...and the UNSELECTED hit's smaller pair.
    const unselected = chipClasses("hazard", "shrink-0 size-5 text-[11px]");
    expect(unselected).toContain("size-5");
    expect(unselected).toContain("text-[11px]");
  });

  test("the priority colour is keyed on the band, not the size", () => {
    expect(chipClasses("aid", "size-7 text-[15px]")).toContain("bg-ok");
    expect(chipClasses("depth")).toContain("bg-fg-3");
  });
});
