import { afterEach, describe, expect, test } from "bun:test";
import {
  chartCover,
  cover,
  coverBut,
  mergeCovers,
  NO_COVER,
  rideCover,
  riderStyle,
  setCover,
  setPane,
  trackCover,
  usableCover,
  visibleMiddle,
  visibleSize,
} from "./geometry";
import { beginMotion } from "./motion/busy";
import type { Motion } from "./motion/motion";

const PHONE = { width: 390, height: 800 };
const c = (p: object) => ({ ...NO_COVER, ...p });

afterEach(() => {
  for (const p of ["shelf", "board", "band"]) setCover(p, null);
});

test("a sheet stands clear of every cover but its own", () => {
  setCover("shelf", { bottom: 80 });
  setCover("band", { bottom: 300 });
  expect(cover().bottom).toBe(300);
  expect(coverBut("band").bottom).toBe(80);
  expect(coverBut("shelf").bottom).toBe(300);
});

describe("pure geometry", () => {
  test("parts merge by the deepest cover per edge; nonsense is ignored", () => {
    expect(mergeCovers([])).toEqual(NO_COVER);
    expect(mergeCovers([{ bottom: 100 }, { bottom: 300, top: 40 }, { top: 20, left: -5, right: NaN }])).toEqual(
      c({ bottom: 300, top: 40 }),
    );
  });

  test("visible size and middle", () => {
    expect(visibleSize(PHONE, c({ top: 50, bottom: 150 }))).toEqual({ width: 390, height: 600 });
    expect(visibleMiddle(PHONE, c({ top: 50, bottom: 150 }))).toEqual({ x: 195, y: 350 });
    expect(visibleMiddle(PHONE, NO_COVER)).toEqual({ x: 195, y: 400 });
    expect(visibleSize(PHONE, c({ bottom: 5000 })).height).toBe(0);
  });

  test("a cover that leaves a sliver keeps the last usable one", () => {
    const shelf = c({ bottom: 100 });
    expect(usableCover(c({ bottom: 400 }), shelf, PHONE)).toEqual(c({ bottom: 400 }));
    expect(usableCover(c({ bottom: 790 }), shelf, PHONE)).toEqual(shelf);
    // …unless that no longer fits either (rotated meanwhile).
    expect(usableCover(c({ bottom: 790 }), c({ bottom: 700 }), PHONE)).toEqual(NO_COVER);
  });

  test("a rider moves inwards from its own corner only", () => {
    const box = { reach: 60, insetX: 0, insetY: 0 };
    const all = c({ top: 10, right: 20, bottom: 30, left: 40 });
    expect(riderStyle("bottom-right", box, all, 800).transform).toBe("translate3d(-20px, -30px, 0)");
    expect(riderStyle("top-left", box, all, 800).transform).toBe("translate3d(40px, 10px, 0)");
    expect(riderStyle("bottom-left", box, NO_COVER, 800).transform).toBe("translate3d(0px, 0px, 0)");
  });

  test("the safe area it already keeps clear of is not added twice", () => {
    const box = { reach: 60, insetX: 0, insetY: 34 };
    expect(riderStyle("bottom-left", box, c({ bottom: 100 }), 800).transform).toBe("translate3d(0px, -66px, 0)");
    expect(riderStyle("bottom-left", box, c({ bottom: 20 }), 800).transform).toBe("translate3d(0px, 0px, 0)");
  });

  test("it fades out when there is no room left for it", () => {
    const box = { reach: 100, insetX: 0, insetY: 0 };
    expect(riderStyle("bottom-right", box, c({ bottom: 600 }), 800).opacity).toBe(1);
    expect(riderStyle("bottom-right", box, c({ bottom: 724 }), 800).opacity).toBe(0.5);
    expect(riderStyle("bottom-right", box, c({ bottom: 800 }), 800).opacity).toBe(0);
  });
});

describe("setCover", () => {
  test("parts come and go; an equal cover is not a change", () => {
    setCover("shelf", { bottom: 100 });
    const first = cover();
    setCover("shelf", { bottom: 100 });
    expect(cover()).toBe(first);
    setCover("board", { bottom: 400 });
    expect(cover()).toEqual(c({ bottom: 400 }));
    setCover("board", null);
    expect(cover()).toEqual(c({ bottom: 100 }));
  });

  test("chartCover ignores a full-screen part, cover does not", () => {
    setPane(PHONE);
    setCover("shelf", { bottom: 100 });
    setCover("board", { bottom: 800 });
    expect(cover().bottom).toBe(800);
    expect(chartCover().bottom).toBe(100);
    setCover("board", null);
    expect(chartCover().bottom).toBe(100);
  });

  test("a part may keep the camera's cover while its own changes", () => {
    setPane(PHONE);
    setCover("shelf", { bottom: 92 }, { bottom: 92 });
    const still = chartCover();
    for (const bottom of [54, 500, 92]) {
      setCover("shelf", { bottom }, { bottom: 92 });
      expect(cover().bottom).toBe(bottom);
      expect(chartCover()).toBe(still);
    }
    setCover("shelf", { bottom: 60 });
    expect(chartCover().bottom).toBe(60);
  });
});

describe("riders", () => {
  const g = globalThis as { getComputedStyle?: unknown };
  const fakeEl = () =>
    ({
      style: {} as Record<string, string>,
      offsetTop: 740,
      offsetHeight: 60,
      offsetParent: { clientHeight: 800 },
    }) as unknown as HTMLElement;

  function fakeMotion() {
    const tracks = new Set<(v: number) => void>();
    const rest = new Set<(v: number) => void>();
    let v = 0;
    let moving = false;
    const m = {
      value: () => v,
      moving: () => moving,
      track(el: HTMLElement, fn: (v: number) => { transform?: string }) {
        const write = (x: number) => {
          el.style.transform = fn(x).transform!;
        };
        tracks.add(write);
        write(v);
        return () => tracks.delete(write);
      },
      onRest(cb: (v: number) => void) {
        rest.add(cb);
        return () => rest.delete(cb);
      },
    };
    return {
      motion: m as unknown as Motion,
      go(x: number) {
        moving = true;
        v = x;
        tracks.forEach((w) => w(x));
      },
      land() {
        moving = false;
        rest.forEach((cb) => cb(v));
      },
      tracks,
    };
  }

  const withStyle = (run: () => void) => {
    const had = g.getComputedStyle;
    g.getComputedStyle = () => ({});
    try {
      run();
    } finally {
      g.getComputedStyle = had;
    }
  };

  test("without a cover the element carries no style of ours", () => {
    withStyle(() => {
      const el = fakeEl();
      const off = rideCover(el, "bottom-right");
      expect(el.style.transform).toBe("");
      setCover("shelf", { bottom: 100 });
      expect(el.style.transform).toBe("translate3d(0px, -100px, 0)");
      setCover("shelf", null);
      expect(el.style.transform).toBe("");
      off();
    });
  });

  test("a tracked motion moves it, other parts count as they rest, and setCover does not cut in", () => {
    withStyle(() => {
      const el = fakeEl();
      const off = rideCover(el, "bottom-right");
      setCover("shelf", { bottom: 100 });
      const f = fakeMotion();
      const stop = trackCover("board", f.motion, (v) => ({ bottom: v * 400 }));
      const calm = beginMotion();
      f.go(0.1);
      expect(el.style.transform).toBe("translate3d(0px, -100px, 0)");
      f.go(0.5);
      expect(el.style.transform).toBe("translate3d(0px, -200px, 0)");
      setCover("board", { bottom: 400 }); // released: this is where it will rest
      expect(el.style.transform).toBe("translate3d(0px, -200px, 0)");
      f.go(1);
      calm();
      f.land();
      expect(el.style.transform).toBe("translate3d(0px, -400px, 0)");
      // An element that appears later joins the running motions.
      const late = fakeEl();
      const offLate = rideCover(late, "bottom-left");
      expect(f.tracks.size).toBe(2);
      offLate();
      stop();
      expect(f.tracks.size).toBe(0);
      off();
    });
  });
});
