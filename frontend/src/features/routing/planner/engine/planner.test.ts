import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { createRoot, createSignal } from "solid-js";
import type { GeoPoint } from "../../../../core/chrome/geo";
import type { Notice } from "../../../../core/chrome/notices";
import { RouteSaveError, type ActiveLeg, type Route, type RoutesClient } from "../../../../core/routes";
import type { SignalKState } from "../../../../core/signalk";
import { createRoutes, GO_HERE_ROUTE_ID } from "../../../route";
import type { LiveFrame, Place } from "../types";
import { createPlanner } from "./planner";

const tick = (ms = 0): Promise<void> => new Promise((r) => setTimeout(r, ms));
const at = (lng: number, lat = 54, name = `P${lng}`): Place => ({ lng, lat, name });
const boatStart: Place = { lng: 11, lat: 54, name: "Boat", boat: true };

type Wire = Record<string, unknown>;
const disposers: (() => void)[] = [];
afterEach(() => disposers.splice(0).forEach((d) => d()));

/** The planner over a store that checks revs, and a router with one bend. */
function world(opts: { boat?: GeoPoint | null; latency?: number; route?: (b: Wire) => Wire | Error } = {}) {
  const [self, setSelf] = createSignal<GeoPoint | null>(opts.boat === undefined ? { lng: 11, lat: 54 } : opts.boat);
  const signalk = { self, course: () => null } as unknown as SignalKState;
  const [routes, setRoutes] = createSignal<Route[]>([]);
  const [active, setActive] = createSignal<ActiveLeg | null>(null);
  /** The server's, and what this device last heard of it. */
  const server = new Map<string, Route>();
  let failSave = false;
  const client: RoutesClient = {
    routes,
    active,
    refresh: async () => void setRoutes([...server.values()]),
    async save(r) {
      await tick();
      if (failSave) throw new Error("disk full");
      if ((server.get(r.id)?.rev ?? 0) !== r.rev) throw new RouteSaveError(409, "conflict");
      const saved = { ...r, rev: r.rev + 1 };
      server.set(r.id, saved);
      setRoutes([...server.values()]);
      // As the server does: a target that is gone is no target.
      if (active()?.route_id === r.id && !r.waypoints.some((w) => w.id === active()!.waypoint_id)) {
        lost++;
        setActive(null);
      }
      return saved;
    },
    remove: async () => {},
    setActive: async (leg) => void setActive(leg),
  };
  let lost = 0;
  let n = 0;
  let inFlight = 0;
  let most = 0;
  const plans: Wire[] = [];
  const urls: string[] = [];
  const notices: Notice[] = [];
  const fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    urls.push(url);
    const json = (v: unknown): Response => new Response(JSON.stringify(v), { headers: { "Content-Type": "application/json" } });
    if (url.includes("/search")) return json({ results: [] });
    if (url.includes("/profile")) return json({ least: { depth_m: 4, at: { lat: 54, lon: 11 } }, end_depth_m: 4, land: false });
    if (!url.includes("/plan")) return json({});
    const b = JSON.parse(String(init!.body)) as Wire & { from: { lat: number; lon: number }; to: { lat: number; lon: number } };
    plans.push(b);
    most = Math.max(most, ++inFlight);
    await new Promise<void>((r) => {
      const over = (): void => (inFlight--, r());
      const t = setTimeout(over, opts.latency ?? 0);
      init!.signal?.addEventListener("abort", () => (clearTimeout(t), over()), { once: true });
    });
    if (init!.signal?.aborted) throw new DOMException("dropped", "AbortError");
    const over = opts.route?.(b) ?? {};
    if (over instanceof Error) throw over;
    const mid = { lat: (b.from.lat + b.to.lat) / 2 + 0.01, lon: (b.from.lon + b.to.lon) / 2 };
    return json({ waypoints: [b.from, mid, b.to], distance_nm: 1, warnings: [], approximate_legs: [false, false], check_manually_legs: [], debug_legs: null, debug_coarse_waypoints: null, need_m: 3, mast_m: 14, ...over });
  };
  return createRoot((dispose) => {
    const model = createRoutes({ signalk, client, mintId: () => `r${n++}` });
    const made = createPlanner({ signalk, client, routes: model.model, notify: (x) => notices.push(x), fetch, mintId: () => `i${n++}` });
    disposers.push(() => (made.session.leave(), dispose()));
    const ready = async (): Promise<void> => {
      for (let i = 0; i < 400 && made.planner.busy(); i++) await tick(2);
      expect(made.planner.busy()).toBe(false);
    };
    return {
      ...made, p: made.planner, client, server, plans, urls, notices, setSelf, active, ready,
      most: () => most, lost: () => lost, setFail: (v: boolean) => void (failSave = v),
      goHere: () => server.get(GO_HERE_ROUTE_ID)!,
      plan: async (...ps: Place[]) => {
        made.session.openBlank();
        made.planner.setRoute(ps);
        await ready();
      },
      put: (r: Partial<Route> & Pick<Route, "id" | "waypoints">) => {
        const full: Route = { name: r.id, plan_speed_kn: 5, depart_at: null, rev: 1, updated: 0, ...r };
        server.set(full.id, full);
        setRoutes([...server.values()]);
        return full;
      },
    };
  });
}
const wp = (id: string, lon: number, name = id) => ({ id, name, lat: 54, lon, approximate: false, stop: true });

describe("going", () => {
  test("saves every bend, follows from the leg the boat is on, and closes", async () => {
    const w = world();
    await w.plan(boatStart, at(11.2), at(11.4));
    expect(await w.p.go()).toBe(true);
    expect(w.p.open()).toBe(false);
    const r = w.goHere();
    expect(r.waypoints).toHaveLength(5);
    expect(r.name).toBe("P11.4");
    expect(w.active()).toEqual({ route_id: GO_HERE_ROUTE_ID, waypoint_id: r.waypoints[1]!.id });
    expect(w.p.last()).toBeNull();
  });

  test("again and again: one route, and the course is never lost between", async () => {
    const w = world();
    for (const lng of [11.2, 11.3, 11.4]) {
      expect(w.session.goTo({ lng, lat: 54 }, `P${lng}`)).toBe(true);
      expect(await w.p.go()).toBe(true); // waits for the way
    }
    expect([...w.server.keys()]).toEqual([GO_HERE_ROUTE_ID]);
    expect(w.goHere()).toMatchObject({ rev: 3, name: "P11.4" });
    expect(w.lost()).toBe(0);
  });

  test("no fix: nothing to go from", () => {
    const w = world({ boat: null });
    expect(w.session.goTo({ lng: 11.2, lat: 54 })).toBe(false);
    expect(w.p.open()).toBe(false);
  });

  test("from another place: the way to the start is put in front", async () => {
    const w = world();
    await w.plan(at(11.2), at(11.4));
    expect(w.p.startsAtBoat()).toBe(false);
    expect(await w.p.go()).toBe(true);
    expect(w.goHere().waypoints[0]).toMatchObject({ name: "Boat", lon: 11 });
    expect(w.goHere().waypoints.filter((x) => x.stop)).toHaveLength(3);
  });

  test("no way: does not go", async () => {
    const w = world({ route: () => ({ no_way: { title_kind: "end_shallow", depth_m: 1, need_m: 3 } }) });
    await w.plan(boatStart, at(11.2, 54, "Orth"));
    expect(w.p.summary()!.problem!.noWay.title).toBe("Orth is too shallow");
    expect(await w.p.go()).toBe(false);
    expect(await w.p.save()).toBe(false);
    expect(w.server.size).toBe(0);
  });

  test("unchecked parts are marked, and said", async () => {
    const w = world({ route: () => ({ approximate_legs: [false, true] }) });
    await w.plan(boatStart, at(11.2));
    expect(await w.p.go()).toBe(true);
    expect(w.goHere().waypoints.map((x) => x.approximate)).toEqual([false, false, true]);
    expect(w.notices.map((x) => x.id)).toEqual(["route-plan-hazard"]);
  });

  test("perhaps too shallow on the way in: said at Go, unless parts are not checked at all", async () => {
    for (const [approximate_legs, title] of [
      [[false, false], "Check the amber part on the chart"],
      [[false, true], "Route isn’t checked all the way"],
    ] as const) {
      const w = world({ route: () => ({ approximate_legs, check_manually_legs: [false, true] }) });
      await w.plan(boatStart, at(11.2));
      expect(w.p.legs()[0]!.checkManually).toEqual([false, true]);
      w.p.reverse();
      expect(w.p.legs()[0]!.checkManually).toEqual([true, false]);
      w.p.undo();
      expect(await w.p.go()).toBe(true);
      expect(w.notices.map((x) => x.title)).toEqual([title]);
    }
  });

  test("the router is away: straight and unchecked, followed only once that was on the screen", async () => {
    const err = spyOn(console, "error").mockImplementation(() => {});
    const w = world({ route: () => new TypeError("Failed to fetch") });
    w.session.goTo({ lng: 11.2, lat: 54 });
    expect(await w.p.go()).toBe(false);
    expect(w.p.legs()[0]).toMatchObject({ state: "offline", approximate: [true] });
    expect(await w.p.go()).toBe(true);
    expect(w.goHere().waypoints[1]!.approximate).toBe(true);
    err.mockRestore();
  });

  test("closed while Go waits: nothing is followed", async () => {
    const w = world({ latency: 20 });
    w.session.goTo({ lng: 11.2, lat: 54 });
    const going = w.p.go();
    expect(w.p.going()).toBe(true);
    w.p.close();
    expect(await going).toBe(false);
    await tick(40);
    expect(w.active()).toBeNull();
    expect(w.p.last()).not.toBeNull();
  });

  test("not in the middle of a drag", async () => {
    const w = world();
    await w.plan(boatStart, at(11.2));
    const h = w.p.beginDrag({ stop: w.p.stops()[1]!.id });
    h.move({ lng: 11.3, lat: 54 });
    expect(await w.p.go()).toBe(false);
    expect(w.server.size).toBe(0);
    h.cancel();
    expect(w.p.stops()[1]!.lng).toBe(11.2);
  });
});

describe("a followed route changed under way", () => {
  test("is not touched before Done, keeps its id, and what is behind", async () => {
    const w = world({ boat: { lng: 11.25, lat: 54 } });
    const r = w.put({ id: "own", waypoints: [wp("a", 11), wp("b", 11.2), wp("c", 11.4), wp("d", 11.6)] });
    await w.client.setActive({ route_id: "own", waypoint_id: "c" });
    w.p.editSailing();
    expect(w.p.session().kind).toBe("sailing");
    expect(w.p.stops().map((s) => s.name)).toEqual(["Boat", "c", "d"]);
    w.p.addStop(at(11.7));
    await w.ready();
    expect(w.server.get("own")).toBe(r);
    expect(await w.p.go()).toBe(true);
    const now = w.server.get("own")!;
    expect(now.waypoints.filter((x) => x.stop && x.name).map((x) => x.name)).toEqual(["a", "b", "c", "d", "P11.7"]);
    expect(w.lost()).toBe(0);
    const target = now.waypoints.find((x) => x.id === w.active()!.waypoint_id)!;
    expect(target.lon).toBe(11.4);
  });

  test("Done without a change changes nothing; closing throws the change away", async () => {
    const w = world({ boat: { lng: 11.05, lat: 54 } });
    const r = w.put({ id: "own", waypoints: [wp("a", 11), wp("b", 11.2)] });
    await w.client.setActive({ route_id: "own", waypoint_id: "b" });
    w.p.editSailing();
    expect(await w.p.go()).toBe(true);
    w.p.editSailing();
    w.p.addStop(at(11.7));
    w.p.close();
    expect(w.server.get("own")).toBe(r);
    expect(w.p.last()).toBeNull();
  });

  test("changed on another device: said once, theirs is shown, Undo has mine", async () => {
    const w = world({ boat: { lng: 11.05, lat: 54 } });
    w.put({ id: "own", waypoints: [wp("a", 11), wp("b", 11.2)] });
    await w.client.setActive({ route_id: "own", waypoint_id: "b" });
    w.p.editSailing();
    w.p.addStop(at(11.7));
    await w.ready();
    w.server.set("own", { ...w.server.get("own")!, rev: 7, waypoints: [wp("a", 11), wp("b", 11.2), wp("z", 11.3)] });
    expect(await w.p.go()).toBe(false);
    expect(w.notices.map((x) => x.id)).toEqual(["route-conflict:own"]);
    expect(w.p.stops().at(-1)!.name).toBe("z");
    w.p.undo();
    expect(w.p.stops().at(-1)!.name).toBe("P11.7");
    await w.ready();
    expect(await w.p.go()).toBe(true); // over the version now known
    expect(w.server.get("own")!.rev).toBe(8);
  });

  test("a new route while following leaves the followed one alone", async () => {
    const w = world();
    w.put({ id: "own", waypoints: [wp("a", 11), wp("b", 11.2)] });
    await w.client.setActive({ route_id: "own", waypoint_id: "b" });
    w.session.openBlank();
    expect(w.p.stops()).toEqual([]);
    expect(w.p.session().kind).toBe("plan");
    w.p.close();
    expect(w.active()!.route_id).toBe("own");
  });
});

describe("saved routes", () => {
  test("unchanged and beside it: that route itself is followed", async () => {
    const w = world();
    const r = w.put({ id: "own", waypoints: [wp("a", 11), wp("b", 11.2), wp("c", 11.3)] });
    w.p.openSaved(r);
    expect(w.p.savedAs()?.id).toBe("own");
    expect(await w.p.go()).toBe(true);
    expect(w.active()).toEqual({ route_id: "own", waypoint_id: "b" });
    expect([...w.server.keys()]).toEqual(["own"]);
  });

  test("changed: a copy is sailed, the saved one stays; undone, it is the saved one again", async () => {
    const w = world();
    const r = w.put({ id: "own", waypoints: [wp("a", 11), wp("b", 11.2), wp("c", 11.3)] });
    w.p.openSaved(r);
    w.p.removeStop(w.p.stops()[1]!.id);
    expect(w.p.savedAs()).toBeNull();
    w.p.undo();
    expect(w.p.savedAs()?.id).toBe("own");
    w.p.redo();
    await w.ready();
    expect(await w.p.go()).toBe(true);
    expect(w.server.get("own")).toBe(r);
    expect(w.active()!.route_id).toBe(GO_HERE_ROUTE_ID);
  });

  test("saved twice: the same route with a fresh rev; another name is another route", async () => {
    const w = world();
    await w.plan(boatStart, at(11.2));
    expect(await w.p.save("Trip")).toBe(true);
    expect(w.p.savedAs()?.name).toBe("Trip");
    w.p.addStop(at(11.4));
    expect(await w.p.save()).toBe(true);
    expect([...w.server.values()].map((r) => [r.name, r.rev])).toEqual([["Trip", 2]]);
    expect(await w.p.save("Other")).toBe(true);
    expect(w.server.size).toBe(2);
    expect(w.notices).toEqual([]);
  });

  test("a failed save is said", async () => {
    const err = spyOn(console, "error").mockImplementation(() => {});
    const w = world();
    await w.plan(boatStart, at(11.2));
    w.setFail(true);
    expect(await w.p.save("Trip")).toBe(false);
    expect(w.notices[0]!.title).toBe("Couldn’t save route");
    err.mockRestore();
  });

  test("closed without sailing: kept, and opened again without asking", async () => {
    const w = world();
    await w.plan(boatStart, at(11.2));
    w.p.close();
    expect(w.p.last()!.title).toBe("Boat to P11.2");
    const asked = w.plans.length;
    w.p.openLast();
    expect(w.p.legs()[0]).toMatchObject({ state: "ok" });
    expect(w.p.legs()[0]!.points).toHaveLength(3);
    expect(w.plans).toHaveLength(asked);
  });
});

describe("editing", () => {
  test("opening gets the router ready, once", () => {
    const w = world();
    w.session.openBlank();
    expect(w.urls.filter((u) => u.includes("/prepare"))).toHaveLength(1);
  });

  test("a new stop is there at once, planned after; undo is instant and asks nothing", async () => {
    const w = world({ latency: 5 });
    await w.plan(boatStart, at(11.2));
    await tick(40);
    const before = w.p.legs()[0]!;
    w.p.addStop(at(11.1, 54.1), 1);
    expect(w.p.stops()).toHaveLength(3);
    expect(w.p.legs().map((l) => l.state)).toEqual(["planning", "planning"]);
    await w.ready();
    await tick(40);
    const asked = w.plans.length;
    w.p.undo();
    expect(w.p.legs()[0]).toMatchObject({ state: "ok", points: before.points });
    w.p.redo();
    expect(w.p.busy()).toBe(false);
    await tick(20);
    expect(w.plans).toHaveLength(asked);
  });

  test("a drag: frames every move, state at rest untouched, one undo step", async () => {
    const w = world({ latency: 3 });
    await w.plan(boatStart, at(11.2), at(11.4));
    const [stops, legs] = [w.p.stops(), w.p.legs()];
    const frames: (LiveFrame | null)[] = [];
    w.p.onLive((f) => frames.push(f));
    const h = w.p.beginDrag({ leg: 0, at: { lng: 11.1, lat: 54 } });
    for (let i = 1; i <= 20; i++) {
      h.move({ lng: 11.1, lat: 54 + i / 1000 });
      if (i % 5 === 0) await tick(8);
    }
    expect(w.p.stops()).toBe(stops);
    expect(w.p.legs()).toBe(legs);
    expect(frames.length).toBeGreaterThan(20);
    expect(frames.at(-1)!.into!.checked).toBe(true);
    h.end();
    expect(frames.at(-1)).toBeNull();
    // The router found nothing to go round: a point holds it.
    await w.ready();
    expect(w.p.stops()[1]).toMatchObject({ id: h.stopId, quiet: true, lat: 54.02 });
    w.p.undo();
    expect(w.p.stops()).toHaveLength(3);
  });

  test("pulled round something the leg goes round it, without a point", async () => {
    const w = world({ route: (b) => (b.around ? { around_kept: (b.around as unknown[]).map(() => true) } : {}) });
    await w.plan(boatStart, at(11.4));
    const pull = (lng: number, lat: number): void => {
      const h = w.p.beginDrag({ leg: 0, at: { lng, lat: 54 } });
      h.move({ lng, lat });
      h.end();
    };
    pull(11.3, 54.02);
    expect(w.p.legs()[0]!.points).toContainEqual({ lng: 11.3, lat: 54.02 });
    await w.ready();
    pull(11.1, 53.99);
    await w.ready();
    expect(w.p.stops()).toHaveLength(2);
    const asked = (): unknown => w.plans.filter((p) => !p.live).at(-1)!.around;
    const [first, second] = [
      { from: { lng: 11.3, lat: 54 }, to: { lng: 11.3, lat: 54.02 } },
      { from: { lng: 11.1, lat: 54 }, to: { lng: 11.1, lat: 53.99 } },
    ];
    const wire = (p: typeof first) => ({ from: { lat: p.from.lat, lon: p.from.lng }, to: { lat: p.to.lat, lon: p.to.lng } });
    expect(asked()).toEqual([wire(second), wire(first)]);
    expect(w.p.legs()[0]!.around).toEqual([second, first]);
    w.p.reverse();
    expect(w.p.legs()[0]).toMatchObject({ state: "ok", around: [first, second] });
    w.p.undo();
    w.p.dropAround(0);
    await w.ready();
    expect(w.p.legs()[0]!.around).toBeUndefined();
    w.p.undo();
    w.p.undo();
    expect(w.p.legs()[0]!.around).toEqual([first]);
    w.p.undo();
    expect(w.p.legs()[0]!.around).toBeUndefined();
  });

  test("pulled out while the router is away: a point, as good as it gets", async () => {
    const w = world({ route: (b) => (b.around ? new Error("away") : {}) });
    const quiet = spyOn(console, "error").mockImplementation(() => {});
    await w.plan(boatStart, at(11.4));
    const h = w.p.beginDrag({ leg: 0, at: { lng: 11.2, lat: 54 } });
    h.move({ lng: 11.2, lat: 54.05 });
    h.end();
    await w.ready();
    expect(w.p.stops().map((s) => s.lat)).toEqual([54, 54.05, 54]);
    quiet.mockRestore();
  });

  test("the unchecked part of a line is known during a drag too", async () => {
    const w = world({ route: () => ({ approximate_legs: [false, true] }) });
    await w.plan(boatStart, at(11.4));
    let f: LiveFrame | null = null;
    w.p.onLive((x) => (f = x ?? f));
    const h = w.p.beginDrag({ leg: 0, at: { lng: 11.3, lat: 54.005 } });
    h.move({ lng: 11.3, lat: 54.02 });
    expect([f!.into!.approximate, f!.out!.approximate]).toEqual([[false, true], [true]]);
    for (const l of [f!.into!, f!.out!]) expect(l.approximate).toHaveLength(l.points.length - 1);
    await tick(20);
    expect(f!.out!.approximate).toEqual([false, true]);
    h.cancel();
  });

  test("the mark of shallow water stays on the line from the drag to the new plan", async () => {
    const w = world({ latency: 5, route: () => ({ check_manually_legs: [false, true] }) });
    await w.plan(boatStart, at(11.4));
    let f: LiveFrame | null = null;
    w.p.onLive((x) => (f = x ?? f));
    const h = w.p.beginDrag({ stop: w.p.stops()[1]!.id });
    h.move({ lng: 11.4, lat: 54.02 });
    await tick(20);
    expect(f!.into!.checkManually).toEqual([false, true]);
    h.move({ lng: 11.41, lat: 54.02 });
    h.end();
    expect(w.p.legs()[0]).toMatchObject({ state: "planning", checkManually: [false, true] });
    await w.ready();
    expect(w.p.legs()[0]).toMatchObject({ state: "ok", checkManually: [false, true] });
  });

  test("a preview of a place, and what a stop adds", async () => {
    const w = world();
    await w.plan(boatStart, at(11.4));
    const add = await w.p.preview(at(11.2, 54.2), { kind: "add" });
    expect(add!.extraNm).toBeGreaterThan(0);
    expect(add!.nm).toBeCloseTo(w.p.summary()!.nm + add!.extraNm!, 6);
    const [old, newer] = await Promise.all([w.p.preview(at(11.25), { kind: "to" }), w.p.preview(at(11.26), { kind: "to" })]);
    expect(old).toBeNull();
    expect(newer!.points.at(-1)!.lng).toBe(11.26);
    expect(w.p.stops()).toHaveLength(2);
  });
});

test("a drag of 300 moves against a router taking 60 ms: one request at a time, under 1 ms a move", async () => {
  const w = world({ latency: 60 });
  await w.plan(boatStart, at(11.2), at(11.4));
  const h = w.p.beginDrag({ stop: w.p.stops()[1]!.id });
  let spent = 0;
  for (let i = 0; i < 300; i++) {
    const t = performance.now();
    h.move({ lng: 11.2 + i / 5000, lat: 54 + i / 5000 });
    spent += performance.now() - t;
    await tick(4);
  }
  h.end();
  expect(w.most()).toBe(1);
  expect(spent / 300).toBeLessThan(1);
  await w.ready();
});
