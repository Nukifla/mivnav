import { describe, expect, test } from "bun:test";
import { createRoot, createSignal } from "solid-js";
import { dispatchKey } from "../../../../core/chrome/command";
import type { PlannerCtx } from "../ctx";
import type { Place, PlaceRow, Travel } from "../types";
import { createPlannerUi } from "../ui";
import { plannerKeys } from "./keys";
import { createLatest } from "./latest";
import { leaveSearch, openSearch, pickPlace, startByHand, takePoint } from "./pick";
import { stopNear } from "./rowPlace";
import { marked, searchRows, type SearchInput } from "./searchRows";
import { departAt, departBy, MIN } from "./times";

const at = (name: string, lat: number, lng = 11): PlaceRow => ({ name, lat, lng, kind: "harbour", nm: 0 });
const A = at("Neustadt", 54.1);
const B = at("Orth", 54.4);
const C = at("Kiel", 54.3);

describe("the list", () => {
  const base: SearchInput = {
    what: { kind: "to" }, q: "", found: [], position: null, nearest: [A, B, C], recent: [A], near: { lat: 54, lng: 11 },
    stops: [], last: null, saved: [], savedOnly: false, hasBoat: true, tap: "or tap the chart",
  };
  const show = (s: Partial<SearchInput>): string[] =>
    searchRows({ ...base, ...s }).map((r) =>
      r.kind === "head" ? `# ${r.text}${r.note && ` (${r.note})`}` : r.kind === "place" ? r.place.name : r.kind,
    );

  test("recent first, never twice, the hint once", () => {
    expect(show({})).toEqual(["# Recent (or tap the chart)", "Neustadt", "# Nearest, straight line", "Orth", "Kiel"]);
  });
  test("the plan not sailed yet comes first", () => {
    expect(show({ last: { title: "x", nm: 3 } }).slice(0, 3)).toEqual(["# Not sailed yet (or tap the chart)", "last", "# Recent"]);
  });
  test("a start: the boat, no recent ones, and no boat without a position", () => {
    expect(show({ what: { kind: "from" } })).toEqual(["boat", "# Nearest, straight line (or tap the chart)", "Neustadt", "Orth", "Kiel"]);
    expect(show({ what: { kind: "from" }, hasBoat: false })[0]).toStartWith("#");
  });
  test("where we are is no target", () => {
    expect(show({ near: { lat: 54.4, lng: 11 } })).not.toContain("Orth");
  });
  test("a stop there is already is not offered again", () => {
    const stops = [{ ...B, id: "1", boat: false, quiet: false, stayMin: 0 }];
    expect(show({ what: { kind: "add" }, stops })).not.toContain("Orth");
  });
  test("nothing found says so; an empty list still says what to do", () => {
    expect(show({ q: "xx" })).toEqual(["# Nothing called “xx” here (or tap the chart)"]);
    expect(show({ nearest: [], recent: [] })).toEqual(["# Type a name or a position (or tap the chart)"]);
  });
  test("distances are measured here, not taken from the answer", () => {
    const r = searchRows(base)[1]!;
    expect(r.kind === "place" && r.nm).toBeCloseTo(6, 1);
  });
  test("marked letters", () => {
    expect(marked("Marina Neuhof", "neu")).toEqual(["Marina ", "Neu", "hof"]);
    expect(marked("Grömitz", "grom")).toEqual(["", "Gröm", "itz"]);
    expect(marked("Großenbrode", "ssen")).toEqual(["Gro", "ßen", "brode"]);
    expect(marked("Marina Neustadt", "neu mar")).toEqual(["Marina ", "Neu", "stadt"]);
    expect(marked("Orth", "x")).toEqual(["Orth", "", ""]);
  });
});

describe("one question at a time", () => {
  const setup = () => {
    const open: { q: string; ok: (v: string) => void; no: () => void }[] = [];
    const got: string[] = [];
    const l = createLatest<string, string>(
      (q) => new Promise((ok, no) => open.push({ q, ok, no: () => no(new Error()) })),
      (q, a) => got.push(`${q}:${a}`),
    );
    return { open, got, l };
  };
  test("only the newest waits", async () => {
    const { open, got, l } = setup();
    for (const q of ["n", "ne", "neu"]) l.ask(q);
    expect(open.map((o) => o.q)).toEqual(["n"]);
    open[0]!.ok("1");
    await Promise.resolve();
    expect(open.map((o) => o.q)).toEqual(["n", "neu"]);
    open[1]!.no();
    await new Promise((r) => setTimeout(r));
    expect(got).toEqual(["n:1", "neu:undefined"]);
  });
  test("a dropped one never arrives", async () => {
    const { open, got, l } = setup();
    l.ask("a");
    l.drop();
    l.ask("b");
    open[0]!.ok("1");
    open[1]!.ok("2");
    await new Promise((r) => setTimeout(r));
    expect(got).toEqual(["b:2"]);
  });
});

describe("leaving", () => {
  const now = Date.UTC(2026, 11, 23, 9, 41);
  const hm = (t: number | null): string => (t === null ? "now" : new Date(t).toISOString().slice(8, 16));
  test("the slider: now, then quarters of the clock, never more than a day", () => {
    expect(hm(departAt(0, now))).toBe("now");
    expect(hm(departAt(9 / 1440, now))).toBe("now");
    expect(hm(departAt(60 / 1440, now))).toBe("23T10:45");
    expect(hm(departAt(1, now))).toBe("24T09:30");
  });
  test("the keys: on to the next quarter, back to now", () => {
    expect(hm(departBy(15, null, now))).toBe("23T09:45");
    expect(hm(departBy(15, now + 4 * MIN, now))).toBe("23T10:00");
    expect(hm(departBy(-15, now + 4 * MIN, now))).toBe("now");
    expect(hm(departBy("end", null, now))).toBe("24T09:30");
    expect(hm(departBy(60, departBy("end", null, now), now))).toBe("24T09:30");
  });
});

/** A planner that only writes down what it is told. */
function fake(o: { stops?: Place[]; boat?: boolean } = {}) {
  const log: string[] = [];
  const [stops, setStops] = createSignal((o.stops ?? []).map((p, i) => ({ ...p, id: `s${i}`, quiet: false, stayMin: 0, boat: !!p.boat })));
  const [travel, setTravel] = createSignal<Travel>("engine");
  const planner = {
    travel, setTravel, timeline: () => (stops().length > 1 ? { t0: 0, t1: 3_600_000 } : null),
    open: () => true, stops, session: () => ({ kind: "plan" }), dragging: () => false, going: () => false, canUndo: () => true, canRedo: () => true,
    boatAt: () => (o.boat === false ? null : { lat: 54, lng: 11 }), bestIndex: () => stops().length,
    setRoute: (p: Place[]) => {
      log.push(`route ${p.map((x) => x.name).join(">")}`);
      setStops(p.map((x, i) => ({ ...x, id: `n${i}`, quiet: false, stayMin: 0, boat: !!x.boat })));
    },
    updateStop: (id: string, p: Place) => log.push(`update ${id} ${p.name}`),
    addStop: (p: Place, i: number) => log.push(`add ${p.name}@${i}`),
    removeStop: (id: string) => log.push(`remove ${id}`),
    undo: () => log.push("undo"), redo: () => log.push("redo"), go: async () => log.push("go"),
  };
  const ui = createPlannerUi();
  const places = { remember: (p: Place) => log.push(`remember ${p.name}`) };
  return { ctx: { planner, ui, places, device: () => "phone" } as unknown as PlannerCtx, log, ui };
}
const BOAT: Place = { name: "Boat", lat: 54, lng: 11, boat: true };

describe("picking", () => {
  test("a target goes from the boat, a chosen start wins", () => {
    const { ctx, log, ui } = fake();
    openSearch(ctx, { kind: "from" });
    pickPlace(ctx, B);
    expect(ui.searchFor().kind).toBe("to");
    expect(ui.from()?.name).toBe("Orth");
    pickPlace(ctx, A);
    expect(log).toContain("route Orth>Neustadt");
    expect([ui.view(), ui.sheet(), ui.from()]).toEqual(["route", "closed", null]);
  });
  test("in manual the picked target is the first point of a line", () => {
    const { ctx, log, ui } = fake();
    ctx.planner.setTravel("manual");
    pickPlace(ctx, A);
    expect(log).toContain("route Boat>Neustadt");
    expect([ui.byHand(), ui.view()]).toEqual([true, "route"]);
  });
  test("without a position the target waits for a start", () => {
    const { ctx, log, ui } = fake({ boat: false });
    pickPlace(ctx, A);
    expect([ui.view(), ui.searchFor().kind]).toEqual(["search", "from"]);
    pickPlace(ctx, B);
    expect(log).toContain("route Orth>Neustadt");
  });
  test("a new target keeps the start that was chosen before", () => {
    const { ctx, ui } = fake({ stops: [C, A] });
    openSearch(ctx, { kind: "to" });
    expect(ui.from()?.name).toBe("Kiel");
  });
  test("change and add touch only their stop", () => {
    const { ctx, log } = fake({ stops: [BOAT, A] });
    openSearch(ctx, { kind: "change", id: "s1" });
    pickPlace(ctx, B);
    openSearch(ctx, { kind: "add" });
    pickPlace(ctx, C);
    expect(log.filter((l) => !l.startsWith("remember"))).toEqual(["update s1 Orth", "add Kiel@2"]);
  });
  test("an offered point: on the way stays inside the route", () => {
    const { ctx, log } = fake({ stops: [BOAT, A] });
    takePoint(ctx, "by", B);
    takePoint(ctx, "on", B);
    takePoint(ctx, "from", B);
    takePoint(ctx, "to", B);
    expect(log).toEqual(["add Orth@1", "add Orth@2", "update s0 Orth", "route Boat>Orth"]);
  });
  test("back: start → target → out", () => {
    const { ctx, ui } = fake();
    openSearch(ctx, { kind: "from" });
    expect(leaveSearch(ctx)).toBe(true);
    expect(ui.searchFor().kind).toBe("to");
    expect(leaveSearch(ctx)).toBe(false);
  });
  test("by hand starts with the start alone", () => {
    const { ctx, log, ui } = fake();
    startByHand(ctx);
    expect(log).toEqual(["route Boat"]);
    expect(ctx.planner.travel()).toBe("manual");
    expect([ui.byHand(), ui.view()]).toEqual([true, "route"]);
  });
});

describe("keys", () => {
  const press = (ctx: PlannerCtx, key: string, o: Partial<KeyboardEvent> & { typing?: boolean } = {}) =>
    dispatchKey(
      plannerKeys(ctx),
      { key, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, preventDefault() {}, ...o } as KeyboardEvent,
      { typing: !!o.typing, paletteOpen: false },
      { close() {}, prompt() {} },
    )?.id;
  test("on the route", () => {
    const { ctx, log, ui } = fake({ stops: [BOAT, B, A] });
    ui.openRoute();
    press(ctx, "Enter");
    press(ctx, "z", { ctrlKey: true });
    press(ctx, "Z", { ctrlKey: true, shiftKey: true });
    ui.select({ stop: "s1" });
    press(ctx, "Delete");
    expect(log).toEqual(["go", "undo", "redo", "remove s1"]);
    ui.select({ stop: "s0" });
    expect(press(ctx, "Delete")).toBeUndefined();
    press(ctx, "h");
    expect(ui.byHand()).toBe(true);
    press(ctx, "r");
    expect(ui.view()).toBe("search");
  });
  test("space plays the trip, and stops it", () => {
    const { ctx, ui } = fake({ stops: [BOAT, A] });
    ui.openRoute();
    ui.setLeaving(true);
    expect(press(ctx, " ")).toBe("planner-play");
    expect([ui.playing(), ui.at(), ui.leaving()]).toEqual([true, 0, false]);
    ui.select({ stop: "s1" });
    expect(ui.playing()).toBe(false);
    ui.setAt(3_600_000);
    press(ctx, " ");
    expect(ui.at()).toBe(0);
  });
  test("a letter typed is a letter", () => {
    const { ctx } = fake();
    for (const k of ["h", "r", "Enter", "Delete"]) expect(press(ctx, k, { typing: true })).toBeUndefined();
    expect(press(ctx, "h", { typing: true, altKey: true })).toBe("planner-hand-new");
  });
  test("no two planner keys that can be meant at once", () => {
    const { ctx, ui } = fake({ stops: [BOAT, A] });
    for (const view of ["route", "search"] as const) {
      if (view === "route") ui.openRoute();
      else ui.openSearch({ kind: "to" });
      const seen = plannerKeys(ctx).filter((c) => c.enabled?.() ?? true).flatMap((c) => [c.keybinding!].flat().map((k) => JSON.stringify(k)));
      expect(new Set(seen).size).toBe(seen.length);
    }
  });
});

test("a stop names the place when near, shaping points never", () => {
  createRoot((done) => {
    const s = (name: string, lat: number, quiet = false) => ({ id: name, name, lat, lng: 11, boat: false, quiet, stayMin: 0 });
    const list = [s("Start", 54), s("bend", 54.1, true), s("Orth", 54.2)];
    expect(stopNear(list, { lat: 54.2005, lng: 11 })?.name).toBe("Orth");
    expect(stopNear(list, { lat: 54.1, lng: 11 })).toBeUndefined();
    expect(stopNear(list, { lat: 54, lng: 11 })).toBeUndefined();
    done();
  });
});
