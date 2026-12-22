// The autorouting route editor: the From/Stop/To engine
// (setStop/insertStop/removeStop/reorderStops), the auto-routed "Go here"
// (`goTo`), GO/Start route, auto-save and its conflict handling, and the
// editor's commands — all driven through ./routing.ts's `planRoute`. Moved
// from the host's features/route/route.test.ts with the editor.
//
// No DOM, no map. A tap reaches the mode as plain numbers (`ModeClick`), so
// the whole of the interaction is drivable with a fake routes client and a
// fake `/api/routing/plan` fetch. `createRoutes` below is the host's routes
// feature with this editor attached — the shape the app assembles.

import { createEffect, createRoot } from "solid-js";
import { describe, expect, test } from "bun:test";
import { knotsFromMs } from "../../../frontend/src/core/cpa";
import { createSignal } from "solid-js";
import { RouteSaveError, type ActiveLeg, type Route, type RoutesClient, type Waypoint } from "../../../frontend/src/core/routes";
import type { Notice } from "../../../frontend/src/core/chrome/notices";
import type { SignalKState } from "../../../frontend/src/core/signalk";
import type { PlanFetch } from "./routing";
import { type GeoPoint, rangeNm } from "../../../frontend/src/core/chrome/geo";
import { formatDuration } from "../../../frontend/src/core/format";
import { formatCoordinate } from "../../../frontend/src/core/coordinate";
import type { ModeClick } from "../../../frontend/src/core/chrome/modes";
import { DESK, type ReadCtx } from "../../../frontend/src/core/chrome/registry";
import {
  createRoutes as createHostRoutes,
  directRoute,
  GO_HERE_ROUTE_ID,
  mintUuid,
} from "../../../frontend/src/features/route";
import { updateRouteData } from "../../../frontend/src/features/route/overlay";
import { createRouteEditor, routeFromPlan } from "./editor";
import { editorCommands as routeCommands } from "./commands";

const P = (lng: number, lat: number): GeoPoint => ({ lng, lat });

/** The host's routes feature with this editor attached, as the plugin's
 * setup wires it: `feature` is the EDITOR's (its one mode is `route-edit`),
 * `model` the host model and the editor's merged, so a test reads the drawn
 * `route()` and drives `setStop` off one object. */
function createRoutes(deps: {
  signalk: SignalKState;
  client: RoutesClient;
  mintId?: () => string;
  notify?: (n: Notice) => void;
  fetch?: PlanFetch;
}) {
  const host = createHostRoutes(deps);
  const editor = createRouteEditor({ ...deps, routes: host.model });
  host.model.attachEditor(editor.model);
  const feature = { core: { modes: [editor.mode] } };
  return { feature, host, model: { ...host.model, ...editor.model } };
}

describe("go-here (the pressed-point action)", () => {
  test("builds a boat→point route, saves it, and follows the point", async () => {
    await createRoot(async (dispose) => {
      const h = harness(); // fix at (0, 0)
      const ok = await h.model.goTo(P(2, 3), "Wreck");
      expect(ok).toBe(true);
      expect(h.client.saved).toHaveLength(1);
      const saved = h.client.saved[0];
      expect(saved.waypoints[0]).toMatchObject({ name: "Boat", lon: 0, lat: 0 });
      expect(saved.waypoints[1]).toMatchObject({ name: "Wreck", lon: 2, lat: 3 });
      expect(h.client.activeCalls.at(-1)).toEqual({
        route_id: saved.id,
        waypoint_id: saved.waypoints[1].id,
      });
      dispose();
    });
  });

  test("repeated Go here REUSES one ephemeral route, not a fresh one each tap", async () => {
    await createRoot(async (dispose) => {
      const h = harness(); // fix at (0, 0)
      await h.model.goTo(P(2, 3), "Wreck");
      await h.model.goTo(P(4, 5), "Buoy");
      // Both saves went to the SAME id (overwrite), so the list holds one
      // go-here route, not two orphans — the second tap's destination.
      const goHere = h.client.routes().filter((r) => r.id === GO_HERE_ROUTE_ID);
      expect(goHere).toHaveLength(1);
      expect(goHere[0].waypoints[1]).toMatchObject({ name: "Buoy", lon: 4, lat: 5 });
      // The second save echoed the first's rev as If-Match (rev bumped to 2 by
      // the fake), proving it overwrote rather than created.
      expect(h.client.saved).toHaveLength(2);
      expect(h.client.saved.every((r) => r.id === GO_HERE_ROUTE_ID)).toBe(true);
      // Following now points at the latest go-here destination.
      expect(h.client.activeCalls.at(-1)?.route_id).toBe(GO_HERE_ROUTE_ID);
      dispose();
    });
  });

  test("while the router works, draws the editor's provisional dashed line; then the real route", async () => {
    await createRoot(async (dispose) => {
      let answer!: () => void;
      const held = new Promise<void>((r) => (answer = r));
      const echo = echoStraightLinePlanFetch();
      const h = harness(["a", "b"], async (url, init) => {
        await held;
        return echo(url, init);
      });
      const going = h.model.goTo(P(2, 3), "Wreck");
      // Pending: boat → point, the leg flagged like `provisionalRebuild`'s —
      // the editor's dashed warning paint — and not an edit session.
      const pending = h.model.route();
      expect(pending?.waypoints.map((w) => [w.lon, w.lat, w.approximate])).toEqual([
        [0, 0, false],
        [2, 3, true],
      ]);
      expect(h.model.editing()).toBe(false);
      let kinds: string[] = [];
      const fakeMap = {
        getSource: () => ({
          setData: (fc: { features: { properties: { kind: string } }[] }) => {
            kinds = fc.features.map((f) => f.properties.kind);
          },
        }),
      };
      updateRouteData(fakeMap as unknown as Parameters<typeof updateRouteData>[0], h.model);
      expect(kinds).toContain("warn");
      answer();
      expect(await going).toBe(true);
      // Landed: the saved, followed go-here route replaces the pending line.
      expect(h.model.route()?.id).toBe(GO_HERE_ROUTE_ID);
      expect(h.model.route()?.waypoints[1]).toMatchObject({ name: "Wreck", approximate: false });
      dispose();
    });
  });

  test("a failed Go here takes its pending line down", async () => {
    await createRoot(async (dispose) => {
      const h = harness();
      h.client.save = async () => {
        throw new Error("offline");
      };
      expect(await h.model.goTo(P(2, 3))).toBe(false);
      expect(h.model.route()).toBeNull();
      dispose();
    });
  });

  test("no fix → no route built, no leg set, resolves false", async () => {
    await createRoot(async (dispose) => {
      const client = fakeClient();
      const built = createRoutes({ signalk: fakeSignalK(null), client, mintId: () => "x" });
      expect(built.model.hasFix()).toBe(false);
      const ok = await built.model.goTo(P(2, 3));
      expect(ok).toBe(false);
      expect(client.saved).toHaveLength(0);
      expect(client.activeCalls).toHaveLength(0);
      dispose();
    });
  });

  test("a real hazard-avoiding plan (a bent path) saves EVERY waypoint the router returned, named in order", async () => {
    await createRoot(async (dispose) => {
      const h = harness(
        ["a", "b", "c"],
        fixedPlanFetch({
          waypoints: [
            { lat: 0, lon: 0 },
            { lat: 1, lon: 0.5 },
            { lat: 2, lon: 1 },
          ],
          distance_nm: 12,
          warnings: [STANDING_CAVEAT],
          approximate_legs: [false, false],
        }),
      );
      const ok = await h.model.goTo(P(1, 2), "Marina");
      expect(ok).toBe(true);
      const saved = h.client.saved[0];
      expect(saved.waypoints).toHaveLength(3);
      expect(saved.waypoints[0]).toMatchObject({ id: "a", name: "Boat", lon: 0, lat: 0 });
      expect(saved.waypoints[1]).toMatchObject({ id: "b", name: "Waypoint 1", lon: 0.5, lat: 1 });
      expect(saved.waypoints[2]).toMatchObject({ id: "c", name: "Marina", lon: 1, lat: 2 });
      // Followed from "Start route"'s target — the boat sits on point 0, so
      // the first bend, not the destination (which would skip the bend).
      expect(h.client.activeCalls.at(-1)).toEqual({
        route_id: saved.id,
        waypoint_id: saved.waypoints[1].id,
      });
      // A real route was found — no "couldn't avoid a hazard" notice.
      expect(h.notices).toHaveLength(0);
      dispose();
    });
  });

  test("follows from the same target as Start route — the leg the boat is on, not the destination", async () => {
    await createRoot(async (dispose) => {
      // The boat (fix at 0,0) is already past the first bend, on leg 1→2.
      const h = harness(
        ["a", "b", "c", "d"],
        fixedPlanFetch({
          waypoints: [
            { lat: 0, lon: -2 },
            { lat: 0, lon: -1 },
            { lat: 0, lon: 1 },
            { lat: 1, lon: 1 },
          ],
          distance_nm: 200,
          warnings: [STANDING_CAVEAT],
          approximate_legs: [false, false, false],
        }),
      );
      expect(await h.model.goTo(P(1, 1), "Marina")).toBe(true);
      const saved = h.client.saved[0];
      expect(h.client.activeCalls.at(-1)?.waypoint_id).toBe(saved.waypoints[2].id);
      dispose();
    });
  });

  test("the router couldn't avoid a hazard — still routes, but surfaces why", async () => {
    await createRoot(async (dispose) => {
      const h = harness(
        ["a", "b"],
        fixedPlanFetch({
          waypoints: [
            { lat: 0, lon: 0 },
            { lat: 1, lon: 1 },
          ],
          distance_nm: 5,
          warnings: [
            "destination 1.0000, 1.0000 is itself inside charted danger " +
              "(draft 2.0m + 1.0m keel margin, 30m clearance) — routed as close " +
              "as possible, then a straight line for the rest",
            STANDING_CAVEAT,
          ],
          approximate_legs: [true],
        }),
      );
      const ok = await h.model.goTo(P(1, 1));
      expect(ok).toBe(true); // still builds and follows SOMETHING
      expect(h.notices).toHaveLength(1);
      expect(h.notices[0].title).toContain("charted danger");
      expect(h.notices[0].detail).toContain("is itself inside charted danger");
      dispose();
    });
  });

  test("an approximate END run actually reaches the map — the active-leg highlight must not paint over it", async () => {
    // Regression: reported live. `routeFromPlan` always names the LAST
    // waypoint the active one (invariant #8) — for a "Go here" route the
    // destination therefore IS the active waypoint, so `ACTIVE_LEG_LAYER`
    // (a real followed leg's bright highlight, rendered ABOVE
    // `ROUTE_WARN_LAYER`) always covers the exact same segment as the
    // last leg's dashed run whenever that leg is flagged. Confirmed
    // against a real backend: the first and last legs both came back
    // approximate, yet only the START run was ever visible on the chart
    // — because nothing else ever covers leg 0, but the active-leg
    // highlight covers the last leg unconditionally. A real (non-
    // approximate) leg sits between the two flagged ones here, so the
    // two runs stay distinct rather than merging into one.
    await createRoot(async (dispose) => {
      const h = harness(
        ["a", "b", "c", "d"],
        fixedPlanFetch({
          waypoints: [
            { lat: 0, lon: 0 },
            { lat: 1, lon: 0.5 },
            { lat: 1.5, lon: 0.7 },
            { lat: 2, lon: 1 },
          ],
          distance_nm: 5,
          warnings: [
            "start point 0.0000, 0.0000 is itself inside charted danger",
            "destination 2.0000, 1.0000 is itself inside charted danger",
            STANDING_CAVEAT,
          ],
          approximate_legs: [true, false, true],
        }),
      );
      const ok = await h.model.goTo(P(2, 1));
      expect(ok).toBe(true);
      expect(h.model.approximateLegs()).toEqual([true, false, true]);

      let pushed: { properties: { kind: string } }[] = [];
      const fakeMap = {
        getSource: () => ({
          setData: (fc: { features: { properties: { kind: string } }[] }) => {
            pushed = fc.features;
          },
        }),
      };
      updateRouteData(fakeMap as unknown as Parameters<typeof updateRouteData>[0], h.model);

      const kinds = pushed.map((f) => f.properties.kind);
      // Both runs actually reached the source...
      expect(kinds.filter((k) => k === "warn")).toHaveLength(2);
      // ...and the active-leg highlight — which for this route covers the
      // SAME last segment as the end run — must be suppressed, or it
      // paints over (hides) the dashed warning it renders above.
      expect(kinds).not.toContain("active-leg");
      dispose();
    });
  });

  test("the planning request itself fails — falls back to a straight line and says so", async () => {
    await createRoot(async (dispose) => {
      const h = harness(["a", "b"], throwingPlanFetch());
      const ok = await h.model.goTo(P(2, 3), "Wreck");
      expect(ok).toBe(true);
      const saved = h.client.saved[0];
      // Exactly `directRoute`'s shape: the old two-point fallback.
      expect(saved.waypoints).toHaveLength(2);
      expect(saved.waypoints[0]).toMatchObject({ name: "Boat", lon: 0, lat: 0 });
      expect(saved.waypoints[1]).toMatchObject({ name: "Wreck", lon: 2, lat: 3 });
      expect(h.notices).toHaveLength(1);
      expect(h.notices[0].title).toContain("router");
      dispose();
    });
  });
});

describe("setStop / insertStop / choose-on-map (the From/Stop/To autorouting engine)", () => {
  test("setStop({kind:'to'}) seeds an empty draft: a 'Boat' waypoint plus the destination, both tagged `stop`, route named after it", async () => {
    await createRoot(async (dispose) => {
      const h = harness(); // fix at (0, 0)
      h.mode.enter!(); // blank draft, mints "a"
      expect(h.model.draft()!.waypoints).toHaveLength(0);
      const ok = await h.model.setStop({ kind: "to" }, P(2, 3), "Harbourmaster");
      expect(ok).toBe(true);
      const r = h.model.draft()!;
      expect(r.name).toBe("Harbourmaster");
      expect(r.waypoints).toHaveLength(2);
      expect(r.waypoints[0]).toMatchObject({ name: "Boat", lon: 0, lat: 0, stop: true });
      expect(r.waypoints[1]).toMatchObject({ name: "Harbourmaster", lon: 2, lat: 3, stop: true });
      expect(h.model.draftStops().map((w) => w.id)).toEqual([r.waypoints[0]!.id, r.waypoints[1]!.id]);
      dispose();
    });
  });

  test("no boat fix, nothing staged: picking a destination FIRST now stages it — no failure, no notify, no route built yet", () => {
    // The old contract here was "fails, notifies, no mutation" — deliberately
    // changed: a destination is a perfectly good first move even with no fix
    // (or no From picked yet). `trySeedFromStaged` just waits for a From to
    // also become known (staged, or a fix arriving later); nothing to
    // apologise for in the meantime. `stageTo`'s network call is awaited
    // internally by `setStop`, but nothing here calls `rebuildFromStops`
    // (only one end is known), so this needs no `PlanFetch` and stays sync.
    createRoot((dispose) => {
      const client = fakeClient();
      const notices: Notice[] = [];
      const built = createRoutes({ signalk: fakeSignalK(null), client, mintId: () => "x", notify: (n) => notices.push(n) });
      const mode = built.feature.core.modes![0];
      mode.enter!();
      void built.model.setStop({ kind: "to" }, P(2, 3));
      // A real route needs a second end — not built yet, but that is not a
      // failure: the pin already shows (`previewTo`) and `toLabel` reads it.
      expect(built.model.draft()!.waypoints).toHaveLength(0);
      expect(built.model.toLabel()).not.toBeNull();
      expect(built.model.previewTo()).toMatchObject({ point: { lng: 2, lat: 3 } });
      expect(notices).toHaveLength(0);
      dispose();
    });
  });

  test("destination first, then a start point — completes the route regardless of order", async () => {
    await createRoot(async (dispose) => {
      const client = fakeClient();
      let n = 0;
      const built = createRoutes({
        signalk: fakeSignalK(null),
        client,
        mintId: () => `id${n++}`,
        fetch: echoStraightLinePlanFetch(),
      });
      const mode = built.feature.core.modes![0];
      mode.enter!();
      await built.model.setStop({ kind: "to" }, P(2, 3), "Harbourmaster");
      expect(built.model.draft()!.waypoints).toHaveLength(0); // still just staged
      const ok = await built.model.setStop({ kind: "from" }, P(0, 0), "Marina");
      expect(ok).toBe(true);
      const r = built.model.draft()!;
      expect(r.waypoints).toHaveLength(2);
      expect(r.waypoints[0]).toMatchObject({ name: "Marina", lon: 0, lat: 0, stop: true });
      expect(r.waypoints[1]).toMatchObject({ name: "Harbourmaster", lon: 2, lat: 3, stop: true });
      dispose();
    });
  });

  test("previewFrom defaults to the boat's live position the moment the editor opens — a fix, with NOTHING picked yet", () => {
    createRoot((dispose) => {
      const h = harness(); // fixed at (0, 0)
      h.mode.enter!();
      expect(h.model.draft()!.waypoints).toHaveLength(0);
      expect(h.model.previewFrom()).toEqual({ point: { lng: 0, lat: 0 }, label: "Boat" });
      expect(h.model.previewTo()).toBeNull(); // no default destination to show
      dispose();
    });
  });

  test("previewFrom is null outside the editor — no route ring sitting on the boat", () => {
    createRoot((dispose) => {
      const h = harness(); // fixed at (0, 0), editor never entered
      expect(h.model.previewFrom()).toBeNull();
      h.mode.enter!();
      expect(h.model.previewFrom()).not.toBeNull();
      h.mode.leave!();
      expect(h.model.previewFrom()).toBeNull();
      dispose();
    });
  });

  test("previewFrom is null with no fix and nothing staged — nothing sensible to show yet", () => {
    createRoot((dispose) => {
      const client = fakeClient();
      const built = createRoutes({ signalk: fakeSignalK(null), client, mintId: () => "x" });
      const mode = built.feature.core.modes![0];
      mode.enter!();
      expect(built.model.previewFrom()).toBeNull();
      dispose();
    });
  });

  test("previewFrom/previewTo track a staged pick, and go null once a real route exists", async () => {
    await createRoot(async (dispose) => {
      const h = harness();
      h.mode.enter!();
      h.model.setFromPoint(P(5, 6), "Marina");
      expect(h.model.previewFrom()).toEqual({ point: { lng: 5, lat: 6 }, label: "Marina" });
      await h.model.setStop({ kind: "to" }, P(2, 3), "Fuel dock");
      // A real route exists now — the preview pins step aside for the real ones.
      expect(h.model.previewFrom()).toBeNull();
      expect(h.model.previewTo()).toBeNull();
      dispose();
    });
  });

  test("setToBoat stages the boat as the DESTINATION, and refuses gracefully with no fix", () => {
    createRoot((dispose) => {
      const h = harness(); // fixed at (0, 0)
      h.mode.enter!();
      h.model.setToBoat();
      expect(h.model.toLabel()).toBe("Boat");
      expect(h.model.previewTo()).toEqual({ point: { lng: 0, lat: 0 }, label: "Boat" });
      dispose();
    });

    createRoot((dispose) => {
      const client = fakeClient();
      const notices: Notice[] = [];
      const built = createRoutes({
        signalk: fakeSignalK(null),
        client,
        mintId: () => "x",
        notify: (n) => notices.push(n),
      });
      built.feature.core.modes![0].enter!();
      built.model.setToBoat();
      expect(built.model.toLabel()).toBeNull();
      expect(notices).toHaveLength(1);
      expect(notices[0].title).toContain("No boat position");
      dispose();
    });
  });

  test("setStop({kind:'to'}) on a route that already has one REPLACES it, re-planning the leg into it — it does not append", async () => {
    await createRoot(async (dispose) => {
      const h = harness();
      h.mode.enter!();
      await h.model.setStop({ kind: "to" }, P(2, 3), "Fuel dock");
      const named = h.model.draft()!.name;
      const ok = await h.model.setStop({ kind: "to" }, P(5, 6), "Harbourmaster");
      expect(ok).toBe(true);
      const r = h.model.draft()!;
      expect(r.name).toBe(named); // re-setting To doesn't rename the route
      expect(r.waypoints).toHaveLength(2); // still From + To — Fuel dock is GONE
      expect(r.waypoints[0]).toMatchObject({ name: "Boat", lon: 0, lat: 0 });
      expect(r.waypoints[1]).toMatchObject({ name: "Harbourmaster", lon: 5, lat: 6 });
      dispose();
    });
  });

  test("insertStop puts a new stop immediately BEFORE the given id, re-planning both legs it splits — this is what '+ Add a stop' calls, passing the current To's id", async () => {
    await createRoot(async (dispose) => {
      const h = harness();
      h.mode.enter!();
      await h.model.setStop({ kind: "to" }, P(5, 6), "Harbourmaster");
      const toId = h.model.draftStops().at(-1)!.id;
      const ok = await h.model.insertStop(toId, P(2, 3), "Fuel dock");
      expect(ok).toBe(true);
      const stops = h.model.draftStops();
      expect(stops.map((s) => s.name)).toEqual(["Boat", "Fuel dock", "Harbourmaster"]);
      expect(stops[2]!.id).toBe(toId); // the old To keeps its identity
      // Every waypoint between the three stops is `stop: true` here (the
      // harness's default fetch echoes a direct two-point leg, no bends).
      expect(h.model.draft()!.waypoints).toHaveLength(3);
      dispose();
    });
  });

  test("a bent (hazard-avoiding) plan names the middle points plainly, untagged `stop`, and stamps `approximate` per waypoint", async () => {
    await createRoot(async (dispose) => {
      const h = harness(
        ["a", "b", "c"],
        fixedPlanFetch({
          waypoints: [
            { lat: 0, lon: 0 },
            { lat: 1, lon: 0.5 },
            { lat: 2, lon: 1 },
          ],
          distance_nm: 12,
          warnings: [STANDING_CAVEAT],
          approximate_legs: [false, true],
        }),
      );
      h.mode.enter!();
      const ok = await h.model.setStop({ kind: "to" }, P(1, 2), "Marina");
      expect(ok).toBe(true);
      const r = h.model.draft()!;
      expect(r.waypoints).toHaveLength(3);
      expect(r.waypoints[0]).toMatchObject({ name: "Boat", approximate: false, stop: true });
      expect(r.waypoints[1]).toMatchObject({ name: "Waypoint", approximate: false, stop: false });
      expect(r.waypoints[2]).toMatchObject({ name: "Marina", approximate: true, stop: true });
      expect(h.model.draftStops().map((w) => w.id)).toEqual([r.waypoints[0]!.id, r.waypoints[2]!.id]);
      dispose();
    });
  });

  test("the planning request itself fails — falls back to a straight line into the draft and says so", async () => {
    await createRoot(async (dispose) => {
      const h = harness(["a", "b"], throwingPlanFetch());
      h.mode.enter!();
      const ok = await h.model.setStop({ kind: "to" }, P(2, 3), "Wreck");
      expect(ok).toBe(true);
      const r = h.model.draft()!;
      expect(r.waypoints).toHaveLength(2);
      expect(r.waypoints[1]).toMatchObject({ name: "Wreck", approximate: false });
      expect(h.notices).toHaveLength(1);
      expect(h.notices[0].title).toContain("router");
      dispose();
    });
  });

  test("'Choose on map' (To): arms pickingOnMap({kind:'to'}), and the NEXT click resolves it — a further unarmed click is now INERT, not an append", async () => {
    await createRoot(async (dispose) => {
      const h = harness();
      h.mode.enter!();
      expect(h.model.pickingOnMap()).toBeNull();
      h.model.beginPickOnMap({ kind: "to" });
      expect(h.model.pickingOnMap()).toEqual({ kind: "to" });

      // The click resolves the pick (an async setStop), not a plain waypoint
      // append — and disarms immediately so a SECOND, later click goes back
      // to being inert.
      h.mode.onClick!(clickAt(2, 3));
      expect(h.model.pickingOnMap()).toBeNull();
      await new Promise((r) => setTimeout(r, 0)); // let the async setStop settle
      const r = h.model.draft()!;
      expect(r.waypoints).toHaveLength(2);
      expect(r.waypoints[1]).toMatchObject({ lon: 2, lat: 3 });

      // A further click, unarmed, does nothing — no more freeform tap-to-add.
      h.mode.onClick!(clickAt(9, 9));
      expect(h.model.draft()!.waypoints).toHaveLength(2);
      dispose();
    });
  });

  test("beginPickOnMap defaults to {kind:'to'}", () => {
    createRoot((dispose) => {
      const h = harness();
      h.mode.enter!();
      h.model.beginPickOnMap();
      expect(h.model.pickingOnMap()).toEqual({ kind: "to" });
      dispose();
    });
  });

  test("cancelPickOnMap backs out without touching the draft", () => {
    createRoot((dispose) => {
      const h = harness();
      h.mode.enter!();
      h.model.beginPickOnMap({ kind: "to" });
      h.model.cancelPickOnMap();
      expect(h.model.pickingOnMap()).toBeNull();
      h.mode.onClick!(clickAt(9, 9));
      // The un-armed click does nothing.
      expect(h.model.draft()!.waypoints).toHaveLength(0);
      dispose();
    });
  });

  test("leaving the editor drops an armed pick — a later reopen starts unarmed", () => {
    createRoot((dispose) => {
      const h = harness();
      h.model.bindExit(() => h.mode.leave!());
      h.mode.enter!();
      h.model.beginPickOnMap({ kind: "to" });
      h.model.exitEditor();
      h.mode.enter!();
      expect(h.model.pickingOnMap()).toBeNull();
      dispose();
    });
  });
});

// The optimistic-placement + "planning" indicator: what a stop mutator shows
// BEFORE its real re-plan (`rebuildFromStops`, a network round trip per leg)
// resolves. Needs a fetch the test can hold open, unlike the harness default
// (`echoStraightLinePlanFetch`, which settles on the same tick) — mirrors the
// "gated" pattern `#RT-ADDRACE` already uses for save races.
/** The router's answer with a second way: by (5, 5), or round by (9, 0) and (9, 9). */
function twoWaysPlanFetch(): PlanFetch {
  return async (url, init) => {
    if (!url.endsWith("/routing/plan")) return new Response("null", { status: 404 });
    const { from, to } = JSON.parse(String(init?.body));
    const way = (bends: [number, number][], nm: number) => ({
      waypoints: [from, ...bends.map(([lon, lat]) => ({ lat, lon })), to],
      distance_nm: nm,
      warnings: [STANDING_CAVEAT],
      approximate_legs: Array(bends.length + 1).fill(false),
      check_manually_legs: Array(bends.length + 1).fill(false),
    });
    const other = way([[9, 0], [9, 9]], 326.2);
    return new Response(JSON.stringify({ ...way([[5, 5]], 265.4), alternatives: [other] }));
  };
}

describe("getting the router ready", () => {
  test("opening the editor says where, once; a server that cannot answer changes nothing", () => {
    createRoot((dispose) => {
      const asked: unknown[] = [];
      const h = harness(undefined, async (url, init) => {
        asked.push([url, JSON.parse(String(init?.body))]);
        throw new Error("network down");
      });
      h.mode.enter?.();
      expect(asked).toEqual([["/api/routing/prepare", { at: { lat: 0, lon: 0 } }]]);
      expect(h.model.editing()).toBe(true);
      expect(h.notices).toEqual([]);
      dispose();
    });
  });
});

describe("choosing between ways", () => {
  const at = (r: Route | null | undefined) => r?.waypoints.map((w) => [w.lon, w.lat]);
  const ids = Array.from({ length: 40 }, (_, i) => `id${i}`);

  test("a second way is offered, drawn faintly, and swaps in on choosing it", async () => {
    await createRoot(async (dispose) => {
      const h = harness(ids, twoWaysPlanFetch());
      h.mode.enter?.();
      await h.model.setStop({ kind: "to" }, P(10, 10), "Esbjerg");
      const [choice] = h.model.wayChoices();
      expect(choice!.ways.map((w) => w.distanceNm)).toEqual([265.4, 326.2]);
      expect(choice!.chosen).toBe(0);
      expect(h.host.model.otherWays!()).toEqual([[P(0, 0), P(9, 0), P(9, 9), P(10, 10)]]);

      const [from, to] = h.model.draftStops();
      await h.model.chooseWay(choice!.fromId, 1);
      expect(at(h.model.draft())).toEqual([[0, 0], [9, 0], [9, 9], [10, 10]]);
      expect(h.model.draftStops().map((s) => s.id)).toEqual([from!.id, to!.id]);
      expect(h.model.wayChoices()[0]!.chosen).toBe(1);
      expect(h.host.model.otherWays!()).toEqual([[P(0, 0), P(5, 5), P(10, 10)]]);

      await h.model.chooseWay(choice!.fromId, 0);
      expect(at(h.model.draft())).toEqual([[0, 0], [5, 5], [10, 10]]);
      dispose();
    });
  });

  test("each leg has its own choice, and a flipped route keeps them", async () => {
    await createRoot(async (dispose) => {
      const h = harness(ids, twoWaysPlanFetch());
      h.mode.enter?.();
      await h.model.setStop({ kind: "to" }, P(10, 10), "Esbjerg");
      await h.model.insertStop(h.model.draftStops()[1]!.id, P(6, 6), "Hals");
      expect(h.model.wayChoices()).toHaveLength(2);
      await h.model.chooseWay(h.model.draftStops()[1]!.id, 1);
      expect(at(h.model.draft())).toEqual([[0, 0], [5, 5], [6, 6], [9, 0], [9, 9], [10, 10]]);

      h.model.reverseDraft();
      expect(h.model.wayChoices().map((c) => c.chosen)).toEqual([1, 0]);
      await h.model.chooseWay(h.model.draftStops()[0]!.id, 0);
      expect(at(h.model.draft())).toEqual([[10, 10], [5, 5], [6, 6], [5, 5], [0, 0]]);
      dispose();
    });
  });

  test("moving a stop drops the choice until the new plan is in", async () => {
    await createRoot(async (dispose) => {
      const h = harness(ids, twoWaysPlanFetch());
      h.mode.enter?.();
      await h.model.setStop({ kind: "to" }, P(10, 10), "Esbjerg");
      const done = h.model.setStop({ kind: "to" }, P(8, 8), "Ribe");
      expect(h.model.wayChoices()).toEqual([]);
      await done;
      expect(h.model.wayChoices()).toHaveLength(1);
      dispose();
    });
  });

  test("Go here follows the best way, and Compare opens the choice; choosing keeps it followed", async () => {
    await createRoot(async (dispose) => {
      const h = harness(ids, twoWaysPlanFetch());
      h.model.bindEnter(() => h.mode.enter?.());
      await h.model.goTo(P(10, 10), "Esbjerg");
      expect(at(h.client.saved.at(-1))).toEqual([[0, 0], [5, 5], [10, 10]]);
      const notice = h.notices.find((n) => n.id === "go-here-ways")!;
      expect(notice.detail).toBe("Following 265 nm. Also: 326 nm.");
      expect(h.model.wayChoices()).toEqual([]); // nothing open to choose in

      notice.action!.run();
      const [choice] = h.model.wayChoices();
      await h.model.chooseWay(choice!.fromId, 1);
      const saved = h.client.saved.at(-1)!;
      expect(at(saved)).toEqual([[0, 0], [9, 0], [9, 9], [10, 10]]);
      const leg = h.client.active()!;
      expect(leg.route_id).toBe(GO_HERE_ROUTE_ID);
      expect(saved.waypoints.some((w) => w.id === leg.waypoint_id)).toBe(true);
      dispose();
    });
  });
});

describe("optimistic placement + the `planning` indicator", () => {
  /** Parks every `/api/routing/plan` call until `release()` is called — lets
   * a test inspect the draft mid-flight, between the instant provisional
   * patch and the real one. */
  function gatedPlanFetch(): { fetch: PlanFetch; release: () => void; calls: number } {
    const gates: Array<() => void> = [];
    return {
      fetch: async (_url, init) => {
        await new Promise<void>((res) => gates.push(res));
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          from: { lat: number; lon: number };
          to: { lat: number; lon: number };
        };
        return new Response(
          JSON.stringify({ waypoints: [body.from, body.to], distance_nm: 1, warnings: [], approximate_legs: [false] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
      release: () => gates.splice(0).forEach((g) => g()),
      get calls() {
        return gates.length;
      },
    };
  }

  test("a new stop appears IMMEDIATELY with a straight line and its coordinates as the name, before the real plan resolves", async () => {
    await createRoot(async (dispose) => {
      const gated = gatedPlanFetch();
      const h = harness(["a", "b", "c"], gated.fetch);
      h.mode.enter!();
      const pending = h.model.setStop({ kind: "to" }, P(2, 3)); // no label — a bare map tap

      // Synchronous: the provisional patch lands before ANY await in the
      // caller, i.e. before this line even runs.
      const provisional = h.model.draft()!;
      expect(provisional.waypoints).toHaveLength(2);
      expect(provisional.waypoints[0]).toMatchObject({ name: "Boat", stop: true, approximate: false });
      expect(provisional.waypoints[1]).toMatchObject({
        name: formatCoordinate(3, 2),
        lon: 2,
        lat: 3,
        stop: true,
        approximate: true, // a provisional leg reuses the "not yet verified" dashed paint
      });
      expect(h.model.planning()).toBe(true);

      gated.release();
      await pending;
      expect(h.model.planning()).toBe(false);
      dispose();
    });
  });

  test("removeStop shows the collapsed straight line immediately, before its own re-plan resolves", async () => {
    await createRoot(async (dispose) => {
      // A fetch that passes through instantly UNTIL armed — lets the test
      // build up a 3-stop route at full speed, then gate only the ONE call
      // under test (`removeStop`'s own re-plan).
      let holding: Array<() => void> | null = null;
      const fetchImpl: PlanFetch = async (_url, init) => {
        if (holding) await new Promise<void>((res) => holding!.push(res));
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          from: { lat: number; lon: number };
          to: { lat: number; lon: number };
        };
        return new Response(
          JSON.stringify({ waypoints: [body.from, body.to], distance_nm: 1, warnings: [], approximate_legs: [false] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      };
      const h = harness(["a", "b", "c"], fetchImpl);
      h.mode.enter!();
      await h.model.setStop({ kind: "to" }, P(5, 6), "Harbourmaster");
      const toId = h.model.draftStops().at(-1)!.id;
      await h.model.insertStop(toId, P(2, 3), "Fuel dock");
      const fuelDockId = h.model.draftStops().find((s) => s.name === "Fuel dock")!.id;

      holding = [];
      const pending = h.model.removeStop(fuelDockId);
      const mid = h.model.draft()!;
      // Collapsed straight back to Boat → Harbourmaster, the moment the
      // removal is asked for — not after the network round trip.
      expect(mid.waypoints.map((w) => w.name)).toEqual(["Boat", "Harbourmaster"]);
      expect(h.model.planning()).toBe(true);

      holding.splice(0).forEach((g) => g());
      await pending;
      expect(h.model.planning()).toBe(false);
      dispose();
    });
  });

  test("a bare map-tap stop is renamed to a nearby charted place once the lookup resolves", async () => {
    await createRoot(async (dispose) => {
      const fetchImpl: PlanFetch = async (url, init) => {
        if (String(url).includes("/api/search")) {
          return new Response(
            JSON.stringify({ results: [{ title: "Aarhus Harbour", lat: 3.0001, lon: 2.0001 }] }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          from: { lat: number; lon: number };
          to: { lat: number; lon: number };
        };
        return new Response(
          JSON.stringify({ waypoints: [body.from, body.to], distance_nm: 1, warnings: [], approximate_legs: [false] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      };
      const h = harness(["a", "b"], fetchImpl);
      h.mode.enter!();
      const ok = await h.model.setStop({ kind: "to" }, P(2, 3)); // no label
      expect(ok).toBe(true);
      const r = h.model.draft()!;
      expect(r.waypoints[1]!.name).toBe("Aarhus Harbour");
      expect(r.name).toBe("Aarhus Harbour"); // seeding a route also names it after the destination
      dispose();
    });
  });

  test("a search-picked stop (already named) skips the nearby-place lookup entirely", async () => {
    await createRoot(async (dispose) => {
      let searchCalls = 0;
      const fetchImpl: PlanFetch = async (url, init) => {
        if (String(url).includes("/api/search")) {
          searchCalls++;
          return new Response(JSON.stringify({ results: [] }), { status: 200 });
        }
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          from: { lat: number; lon: number };
          to: { lat: number; lon: number };
        };
        return new Response(
          JSON.stringify({ waypoints: [body.from, body.to], distance_nm: 1, warnings: [], approximate_legs: [false] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      };
      const h = harness(["a", "b"], fetchImpl);
      h.mode.enter!();
      await h.model.setStop({ kind: "to" }, P(2, 3), "Harbourmaster"); // a real, given label
      expect(searchCalls).toBe(0);
      dispose();
    });
  });
});

describe("editable From", () => {
  test("defaults to 'Boat' with nothing staged", () => {
    createRoot((dispose) => {
      const h = harness();
      h.mode.enter!();
      expect(h.model.fromLabel()).toBe("Boat");
      dispose();
    });
  });

  test("setFromPoint on an empty draft stages a custom start — the seed plans FROM IT, not the boat, and names waypoint 0 after it", async () => {
    await createRoot(async (dispose) => {
      const h = harness(); // fix at (0, 0) — a wrong `from` would show up here
      h.mode.enter!();
      h.model.setFromPoint(P(5, 5), "Marina");
      expect(h.model.fromLabel()).toBe("Marina");
      const ok = await h.model.setStop({ kind: "to" }, P(2, 3), "Wreck");
      expect(ok).toBe(true);
      const r = h.model.draft()!;
      expect(r.waypoints[0]).toMatchObject({ name: "Marina", lon: 5, lat: 5 });
      expect(r.waypoints[1]).toMatchObject({ name: "Wreck", lon: 2, lat: 3 });
      dispose();
    });
  });

  test("a staged From needs no boat fix at all", async () => {
    await createRoot(async (dispose) => {
      const client = fakeClient();
      const built = createRoutes({ signalk: fakeSignalK(null), client, mintId: () => "x" });
      const mode = built.feature.core.modes![0];
      mode.enter!();
      built.model.setFromPoint(P(5, 5), "Marina");
      const ok = await built.model.setStop({ kind: "to" }, P(2, 3), "Wreck");
      expect(ok).toBe(true);
      expect(built.model.hasFix()).toBe(false); // the gap this closes
      dispose();
    });
  });

  test("blank/omitted label falls back to the point's own coordinates, not a generic name", () => {
    createRoot((dispose) => {
      const h = harness();
      h.mode.enter!();
      h.model.setFromPoint(P(5, 5), "   ");
      expect(h.model.fromLabel()).toBe(formatCoordinate(5, 5));
      dispose();
    });
  });

  test("setFromBoat resets a staged From back to the default (empty draft)", () => {
    createRoot((dispose) => {
      const h = harness();
      h.mode.enter!();
      h.model.setFromPoint(P(5, 5), "Marina");
      h.model.setFromBoat();
      expect(h.model.fromLabel()).toBe("Boat");
      dispose();
    });
  });

  test("the staged From is consumed once it seeds a draft — a later blank draft starts back at Boat", async () => {
    await createRoot(async (dispose) => {
      const h = harness();
      h.model.bindExit(() => h.mode.leave!());
      h.mode.enter!();
      h.model.setFromPoint(P(5, 5), "Marina");
      await h.model.setStop({ kind: "to" }, P(2, 3), "Wreck");
      expect(h.model.fromLabel()).toBe("Boat"); // consumed by the seed above
      h.model.exitEditor();
      h.mode.enter!();
      expect(h.model.fromLabel()).toBe("Boat");
      dispose();
    });
  });

  test("'Choose on map' (From): arms pickingOnMap({kind:'from'}), and the next click STAGES the point on an empty draft — it does not build anything yet", () => {
    createRoot((dispose) => {
      const h = harness();
      h.mode.enter!();
      h.model.beginPickOnMap({ kind: "from" });
      expect(h.model.pickingOnMap()).toEqual({ kind: "from" });
      h.mode.onClick!(clickAt(7, 8));
      expect(h.model.pickingOnMap()).toBeNull();
      // Staged, not built: no waypoint exists yet.
      expect(h.model.draft()!.waypoints).toHaveLength(0);
      expect(h.model.fromLabel()).toBe(formatCoordinate(8, 7)); // clickAt(lng, lat) = (7, 8)
      dispose();
    });
  });

  test("editing From on a route that already has stops is a REAL edit — replans the leg into it, keeps the rest, and re-plans immediately rather than staging", async () => {
    await createRoot(async (dispose) => {
      const h = harness();
      h.mode.enter!();
      await h.model.setStop({ kind: "to" }, P(2, 3), "Fuel dock");
      h.model.setFromPoint(P(99, 99), "Somewhere else"); // NOT staged — the draft already has stops
      await new Promise((r) => setTimeout(r, 0)); // let the fire-and-forget re-plan settle
      const r = h.model.draft()!;
      expect(r.waypoints).toHaveLength(2); // still just From + To
      expect(r.waypoints[0]).toMatchObject({ name: "Somewhere else", lon: 99, lat: 99 });
      expect(r.waypoints[1]).toMatchObject({ name: "Fuel dock", lon: 2, lat: 3 });
      dispose();
    });
  });

  test("setFromBoat on a route that already has stops replaces the From stop with the boat's current fix", async () => {
    await createRoot(async (dispose) => {
      const h = harness(); // fix at (0, 0)
      h.mode.enter!();
      h.model.setFromPoint(P(9, 9), "Elsewhere");
      await h.model.setStop({ kind: "to" }, P(2, 3), "Fuel dock");
      h.model.setFromBoat();
      await new Promise((r) => setTimeout(r, 0));
      const r = h.model.draft()!;
      expect(r.waypoints[0]).toMatchObject({ name: "Boat", lon: 0, lat: 0 });
      dispose();
    });
  });
});

describe("routeFromPlan", () => {
  test("waypoint 0 is the boat, the LAST is the destination named as the leg, the rest are plain", () => {
    const { route, activeWaypointId } = routeFromPlan(
      [P(10, 55), P(10.5, 55.5), P(11, 56)],
      { route: "r", waypointIds: ["a", "b", "c"] },
      "Marina",
    );
    expect(route.id).toBe("r");
    expect(route.name).toBe("Marina");
    expect(route.waypoints).toHaveLength(3);
    expect(route.waypoints[0]).toMatchObject({ id: "a", name: "Boat", lon: 10, lat: 55 });
    expect(route.waypoints[1]).toMatchObject({ id: "b", name: "Waypoint 1", lon: 10.5, lat: 55.5 });
    expect(route.waypoints[2]).toMatchObject({ id: "c", name: "Marina", lon: 11, lat: 56 });
    expect(activeWaypointId).toBe("c");
  });

  test("a direct (unbent) plan is the same two-waypoint shape directRoute produces", () => {
    const { route, activeWaypointId } = routeFromPlan(
      [P(10, 55), P(11, 56)],
      { route: "r", waypointIds: ["a", "b"] },
      "Buoy",
    );
    expect(route.waypoints).toHaveLength(2);
    expect(route.waypoints[0]).toMatchObject({ name: "Boat" });
    expect(route.waypoints[1]).toMatchObject({ name: "Buoy" });
    expect(activeWaypointId).toBe("b");
  });

  test("falls back to a default name when none/blank is given", () => {
    for (const name of [undefined, "  "]) {
      const { route } = routeFromPlan([P(0, 0), P(1, 1)], { route: "r", waypointIds: ["a", "b"] }, name);
      expect(route.name).toBe("Go here");
      expect(route.waypoints[1].name).toBe("Go here");
    }
  });

  test("stamps each waypoint's own `approximate` from the INCOMING leg's flag (#owqqcdqe)", () => {
    // 4 waypoints, 3 legs: leg 0 (0->1) real, leg 1 (1->2) a guess, leg 2
    // (2->3) real again — waypoint i's own flag is leg (i-1)'s.
    const { route } = routeFromPlan(
      [P(0, 0), P(1, 1), P(2, 2), P(3, 3)],
      { route: "r", waypointIds: ["a", "b", "c", "d"] },
      "Reef",
      [false, true, false],
    );
    expect(route.waypoints.map((w) => w.approximate)).toEqual([false, false, true, false]);
  });

  test("every waypoint is `approximate: false` when no flags are given at all", () => {
    const { route } = routeFromPlan([P(0, 0), P(1, 1)], { route: "r", waypointIds: ["a", "b"] }, "Buoy");
    expect(route.waypoints.map((w) => w.approximate)).toEqual([false, false]);
  });
});

// ── The tap classification ───────────────────────────────────────────────────

// `course` defaults to `null` — no SignalK course reported — so every
// existing caller keeps the old "purely local" behaviour; the target-mode
// tests below pass one explicitly to drive the yellow cue.
const fakeSignalK = (
  self: { lng: number; lat: number; sogMs?: number } | null,
  course: { nextLat: number; nextLng: number; prevLat?: number; prevLng?: number } | null = null,
): SignalKState => ({ self: () => self, course: () => course }) as unknown as SignalKState;

function fakeClient(): RoutesClient & {
  saved: Route[];
  activeCalls: (ActiveLeg | null)[];
  removed: { id: string; rev: number }[];
} {
  const [routes, setRoutes] = createSignal<Route[]>([]);
  const [active, setActive] = createSignal<ActiveLeg | null>(null);
  const saved: Route[] = [];
  const activeCalls: (ActiveLeg | null)[] = [];
  const removed: { id: string; rev: number }[] = [];
  return {
    routes,
    active,
    refresh: async () => {},
    save: async (r) => {
      const withRev = { ...r, rev: r.rev + 1 };
      saved.push(withRev);
      setRoutes((rs) => [withRev, ...rs.filter((x) => x.id !== r.id)]);
      return withRev;
    },
    remove: async (id, rev) => {
      removed.push({ id, rev });
      setRoutes((rs) => rs.filter((r) => r.id !== id));
    },
    setActive: async (leg) => {
      activeCalls.push(leg);
      setActive(leg);
    },
    saved,
    activeCalls,
    removed,
  };
}

/** A tap whose `pick` answers from a fixed map: layer id → feature ids under it. */
const clickAt = (lng: number, lat: number, hits: Record<string, string[]> = {}): ModeClick => ({
  point: { x: 0, y: 0 },
  lngLat: { lng, lat },
  radius: 8,
  pick: (layers) => layers.flatMap((l) => hits[l] ?? []),
});

/** A fake `/api/routing/plan` that echoes the request's own `from`/`to` back
 * as a plain two-point line — the real backend's "nothing in the way"
 * answer. `harness`'s default, so a "go-here" test not explicitly testing
 * the planning call still exercises the REAL `goTo` → `planRoute` path
 * (not an accidental fallback from the test env's `fetch` failing on a
 * relative URL — that failure mode gets its own dedicated test below). */
function echoStraightLinePlanFetch(warnings: string[] = [STANDING_CAVEAT]): PlanFetch {
  return async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      from: { lat: number; lon: number };
      to: { lat: number; lon: number };
    };
    return new Response(
      JSON.stringify({ waypoints: [body.from, body.to], distance_nm: 1, warnings, approximate_legs: [false] }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };
}

/** A fake `/api/routing/plan` returning a fixed body regardless of the
 * request — for a test that only cares about the response shape (a bent
 * route, an unreachable reason), not round-tripping the tapped point. */
function fixedPlanFetch(body: unknown, status = 200): PlanFetch {
  return async () =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

/** A fake `/api/routing/plan` that always fails at the network/fetch level
 * — the case `goTo` falls back to `directRoute` for. */
function throwingPlanFetch(): PlanFetch {
  return async () => {
    throw new Error("network down");
  };
}

/** The standing "no rules stage yet" caveat a found route always carries
 * (`mivnav.features.routing.routes._NO_RULES_WARNING`) — matched loosely
 * (`planIsUnreachable` only cares about the OTHER wording), so tests that
 * don't care about the exact copy can share this one constant. */
const STANDING_CAVEAT =
  "hazard-avoiding route only: traffic-lane crossing angle and buoyage/" +
  "cardinal-mark side are not checked yet — verify manually before following";

function harness(mintIds = ["a", "b", "c", "d", "e"], planFetch: PlanFetch = echoStraightLinePlanFetch()) {
  let i = 0;
  const client = fakeClient();
  const notices: Notice[] = [];
  const built = createRoutes({
    signalk: fakeSignalK({ lng: 0, lat: 0, sogMs: 3 }),
    client,
    mintId: () => mintIds[i++] ?? `x${i}`,
    notify: (n) => notices.push(n),
    fetch: planFetch,
  });
  const mode = built.feature.core.modes[0]!;
  return { ...built, client, mode, notices };
}


/** A planner that answers in pieces, each when the test says so. */
function piecemeal() {
  let out: ReadableStreamDefaultController<Uint8Array>;
  const wire = (ps: readonly GeoPoint[]) => ps.map((p) => ({ lat: p.lat, lon: p.lng }));
  const say = async (piece: object) => {
    out.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(piece)}\n\n`));
    await wait(5);
  };
  return {
    fetch: (async (url) =>
      url.endsWith("/plan")
        ? new Response(new ReadableStream<Uint8Array>({ start: (c) => void (out = c) }), {
            headers: { "Content-Type": "text/event-stream" },
          })
        : new Response("{}")) as PlanFetch,
    ways: (...ways: [boolean, ...GeoPoint[]][]) =>
      say({
        kind: "ways",
        ways: ways.map(([checked, ...ps]) => ({ waypoints: wire(ps), checked })),
      }),
    done: (...ps: GeoPoint[]) =>
      say({
        kind: "done",
        plan: {
          waypoints: wire(ps),
          distance_nm: 1,
          warnings: [],
          approximate_legs: ps.slice(1).map(() => false),
          check_manually_legs: [],
        },
      }),
  };
}

describe("a plan is shown while it is made", () => {
  const line = (r: Route | null) => r?.waypoints.map((w) => [w.lon, w.lat, w.approximate ?? false]);

  test("in the editor: unchecked, then checked, and only drawn", async () => {
    await createRoot(async (dispose) => {
      const planner = piecemeal();
      const h = harness(undefined, planner.fetch);
      h.mode.enter!();
      const set = h.model.setStop({ kind: "to" }, P(10, 10), "End");
      await wait(5);
      expect(h.host.model.sketching!()).toBe(false);

      const other = [P(0, 0), P(0, 9), P(10, 10)];
      await planner.ways([false, P(0, 0), P(4, 0), P(10, 10)], [false, ...other]);
      expect(h.host.model.sketching!()).toBe(true);
      expect(h.host.model.uncheckedWays!()).toEqual([other]);
      expect(h.host.model.otherWays!()).toEqual([]);
      expect(line(h.host.model.route())).toEqual([[0, 0, false], [4, 0, true], [10, 10, true]]);
      // The draft knows nothing of it: it cannot be saved, or followed.
      expect(h.model.draft()!.waypoints).toHaveLength(2);
      h.model.renameDraft("Mine");
      await h.model.saveAndFollow();
      await wait(SETTLE_MS);
      expect(h.client.saved).toEqual([]);
      expect(h.client.activeCalls).toEqual([]);

      await planner.ways([true, P(0, 0), P(5, 0), P(10, 10)], [false, ...other]);
      expect(line(h.host.model.route())).toEqual([[0, 0, false], [5, 0, false], [10, 10, false]]);
      expect(h.host.model.uncheckedWays!()).toEqual([other]);
      await planner.ways([true, P(0, 0), P(5, 0), P(10, 10)], [true, ...other]);
      expect(h.host.model.uncheckedWays!()).toEqual([]);
      expect(h.host.model.otherWays!()).toEqual([other]);

      await planner.ways(); // they led nowhere
      expect(line(h.host.model.route())).toEqual([[0, 0, false], [10, 10, true]]);

      await planner.done(P(0, 0), P(6, 0), P(10, 10));
      await set;
      expect(h.host.model.sketching!()).toBe(false);
      expect(h.model.draft()!.waypoints.map((w) => w.lon)).toEqual([0, 6, 10]);
      await wait(SETTLE_MS);
      expect(h.client.saved.at(-1)!.waypoints).toHaveLength(3);
      dispose();
    });
  });

  test('"Go here" shows it too, and follows the finished route', async () => {
    await createRoot(async (dispose) => {
      const planner = piecemeal();
      const h = harness(undefined, planner.fetch);
      const go = h.model.goTo(P(10, 10));
      await wait(5);
      await planner.ways([false, P(0, 0), P(4, 0), P(10, 10)]);
      expect(line(h.host.model.route())).toEqual([[0, 0, false], [4, 0, true], [10, 10, true]]);
      expect(h.client.saved).toEqual([]);
      await planner.done(P(0, 0), P(6, 0), P(10, 10));
      expect(await go).toBe(true);
      expect(h.host.model.sketching!()).toBe(false);
      expect(h.client.saved.at(-1)!.waypoints.map((w) => w.lon)).toEqual([0, 6, 10]);
      dispose();
    });
  });
});

// A plain tap inside the editor is INERT unless a "choose on map" pick is
// armed — the redesign's whole point (#RT-TAP-ADD/#RT-GEST are gone: no more
// freeform tap-to-add, no more tap-to-select, no more deliberate-gesture
// reveal-×). See "setStop / insertStop / choose-on-map" above for the ARMED
// case.
describe("a plain chart tap in the editor", () => {
  test("outside the editor: inert, consumes nothing", () =>
    createRoot((dispose) => {
      const h = harness();
      expect(h.model.editing()).toBe(false);
      expect(h.mode.onClick!(clickAt(1, 1))).toBe(false);
      expect(h.model.route()).toBeNull();
      dispose();
    }));

  test("inside the editor, nothing armed: inert, mutates nothing", () =>
    createRoot((dispose) => {
      const h = harness();
      h.mode.enter!();
      expect(h.mode.onClick!(clickAt(1, 1))).toBe(false);
      expect(h.model.draft()!.waypoints).toHaveLength(0);
      dispose();
    }));
});

// ── GO (saveAndFollow) — the peek's smart GO: nearest-waypoint, or first ────
describe("GO (saveAndFollow)", () => {
  test("saves the draft, targets the waypoint NEAREST the boat, and exits", async () => {
    await createRoot(async (dispose) => {
      const h = harness(); // fix at (0, 0)
      const exit = { called: false };
      h.model.bindExit(() => (exit.called = true));
      h.mode.enter!();
      // Seed [Boat(0,0), Far(9,9)] — the boat itself is wp0, the nearest.
      await h.model.setStop({ kind: "to" }, P(9, 9), "Far");
      const wp0 = h.model.draftStops()[0]!.id;
      await h.model.saveAndFollow();
      expect(h.client.saved).toHaveLength(1);
      expect(h.client.activeCalls.at(-1)).toEqual({ route_id: h.client.saved[0].id, waypoint_id: wp0 });
      expect(exit.called).toBe(true);
      dispose();
    });
  });

  test("does nothing until the draft has a waypoint", async () => {
    await createRoot(async (dispose) => {
      const h = harness();
      h.mode.enter!();
      await h.model.saveAndFollow(); // empty draft → nothing persisted or followed
      expect(h.client.saved).toHaveLength(0);
      expect(h.client.activeCalls).toHaveLength(0);
      await h.model.setStop({ kind: "to" }, P(1, 1), "X");
      await h.model.saveAndFollow();
      expect(h.client.saved).toHaveLength(1);
      expect(h.client.activeCalls).toHaveLength(1);
      dispose();
    });
  });

  test("with no fix, begins the route at the FIRST waypoint", async () => {
    await createRoot(async (dispose) => {
      const client = fakeClient();
      const built = createRoutes({ signalk: fakeSignalK(null), client, mintId: mintUuid });
      built.feature.core.modes![0].enter!();
      built.model.setFromPoint(P(5, 5), "Start"); // stage — no fix to seed from
      await built.model.setStop({ kind: "to" }, P(1, 1), "End");
      const first = built.model.draftStops()[0]!.id;
      await built.model.saveAndFollow();
      expect(client.activeCalls.at(-1)?.waypoint_id).toBe(first);
      dispose();
    });
  });
});

// ── "Start route" (#RT-GONAV) — the drawer's explicit closest-next start ────
//
// A real route-follow (save + set the active leg + leave), NOT the direct
// single-leg `goTo`. "Go to selected waypoint" is gone with the selection
// concept the redesign drops — the drawer's Navigate section is `startRoute`
// alone now.
describe("Start route (#RT-GONAV)", () => {
  test("joins at the CLOSEST-NEXT leg's arrival waypoint", async () => {
    await createRoot(async (dispose) => {
      const h = harness(); // fix at (0, 0)
      h.mode.enter!();
      // North(0,2) → South(0,-2) → East(5,-2): the boat at (0,0) sits ON the
      // first leg, so the closest-next join is South, leg 0's arrival.
      h.model.setFromPoint(P(0, 2), "North");
      await h.model.setStop({ kind: "to" }, P(5, -2), "East");
      const eastId = h.model.draftStops().at(-1)!.id;
      await h.model.insertStop(eastId, P(0, -2), "South");
      const south = h.model.draftStops()[1]!;
      await h.model.startRoute();
      expect(h.client.activeCalls.at(-1)?.waypoint_id).toBe(south.id);
      dispose();
    });
  });

  test("with no fix, begins at the FIRST waypoint", async () => {
    await createRoot(async (dispose) => {
      const client = fakeClient();
      const built = createRoutes({ signalk: fakeSignalK(null), client, mintId: mintUuid });
      built.feature.core.modes![0].enter!();
      built.model.setFromPoint(P(5, 5), "Start");
      await built.model.setStop({ kind: "to" }, P(1, 1), "End");
      const first = built.model.draftStops()[0]!.id;
      await built.model.startRoute();
      expect(client.activeCalls.at(-1)?.waypoint_id).toBe(first);
      dispose();
    });
  });
});

const W = (id: string, lat: number, lon: number): Waypoint => ({ id, name: "", lat, lon });

// ── Auto-save: every edit debounce-persists; there is no Save/Discard ─────────
//
// The debounce is a real 500ms trailing timer, so these await just past it. The
// fake client's `save` pushes synchronously, so a flush (leave/GO) needs no wait.
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const SETTLE_MS = 600; // > the model's 500ms debounce

describe("auto-save", () => {
  test("an edit persists after the debounce, not on the frame", async () => {
    await createRoot(async (dispose) => {
      const h = harness();
      h.mode.enter!();
      await h.model.setStop({ kind: "to" }, P(1, 1)); // seeds → schedules a save
      expect(h.client.saved).toHaveLength(0); // debounced: nothing yet
      await wait(SETTLE_MS);
      expect(h.client.saved).toHaveLength(1); // the trailing save fired
      expect(h.client.saved[0].waypoints).toHaveLength(2);
      dispose();
    });
  });

  test("a drag is ONE trailing save, not one per move", async () => {
    await createRoot(async (dispose) => {
      const h = harness();
      h.mode.enter!();
      await h.model.setStop({ kind: "to" }, P(1, 1)); // seeds [Boat, wp1]
      const [wp0] = h.model.route()!.waypoints.map((w) => w.id);
      // A drag: many moves in quick succession, all inside the debounce window.
      h.model.moveWaypoint(wp0, { lng: 2, lat: 2 });
      h.model.moveWaypoint(wp0, { lng: 3, lat: 3 });
      h.model.moveWaypoint(wp0, { lng: 4, lat: 4 });
      await wait(SETTLE_MS);
      // The seed's save + the whole drag coalesced into a single trailing save.
      expect(h.client.saved).toHaveLength(1);
      expect(h.client.saved[0].waypoints[0].lon).toBe(4);
      dispose();
    });
  });

  test("a brand-new EMPTY route never persists — not on a tick, not on close", async () => {
    await createRoot(async (dispose) => {
      const h = harness();
      h.mode.enter!(); // fresh empty draft, no edit
      await wait(SETTLE_MS);
      expect(h.client.saved).toHaveLength(0); // nothing scheduled → nothing saved
      h.mode.leave!(); // closing an untouched new route
      await wait(0);
      expect(h.client.saved).toHaveLength(0); // saves nothing
      dispose();
    });
  });

  test("closing flushes an edit still inside the debounce window", async () => {
    await createRoot(async (dispose) => {
      const h = harness();
      h.mode.enter!();
      await h.model.setStop({ kind: "to" }, P(1, 1)); // scheduled, not yet saved
      expect(h.client.saved).toHaveLength(0);
      h.mode.leave!(); // the X: flushes the pending save before dropping the draft
      await wait(0);
      expect(h.client.saved).toHaveLength(1);
      dispose();
    });
  });

  test("GO follows the (already-saved) route and exits — no discard confirm to clear", async () => {
    await createRoot(async (dispose) => {
      const h = harness();
      let exited = 0;
      h.model.bindExit(() => exited++);
      h.mode.enter!();
      await h.model.setStop({ kind: "to" }, P(2, 0));
      await h.model.saveAndFollow();
      expect(h.client.saved).toHaveLength(1);
      expect(h.client.activeCalls).toHaveLength(1);
      expect(exited).toBe(1); // GO left once, cleanly
      dispose();
    });
  });
});

// ── Save-failure surfacing: a save that fails must be VISIBLE ──────────────────
//
// The silent 409 was a real defect: another cockpit device saving the same route
// first left our optimistic save throwing to `console.error` only — invisible to
// the user, and worse, re-POSTing the same stale rev on the next edit forever.
// These pin the fix: a 409 fires a user-visible notice, refreshes to the server's
// version, and reseats the draft so no silent loop is possible; a plain failure
// fires a notice too rather than vanishing.
describe("save-failure surfacing", () => {
  test("a 409 conflict fires a notice and refreshes to the server version — no silent loop", async () => {
    await createRoot(async (dispose) => {
      const notices: Notice[] = [];
      let refreshCalls = 0;
      let saveCalls = 0;
      const [routes, setRoutes] = createSignal<Route[]>([]);
      const [active] = createSignal<ActiveLeg | null>(null);
      // What the OTHER device already saved — a different geometry at a higher rev.
      const serverVersion: Route = {
        id: "R",
        name: "edited elsewhere",
        waypoints: [W("s1", 5, 5), W("s2", 6, 6)],
        plan_speed_kn: 5,
        rev: 9,
        updated: 1,
      };
      const client: RoutesClient = {
        routes,
        active,
        // A refresh pulls in the server's winning version (as the real poll would).
        refresh: async () => {
          refreshCalls++;
          setRoutes([serverVersion]);
        },
        // Every save loses the race — a stale `If-Match` rev → 409.
        save: async () => {
          saveCalls++;
          throw new RouteSaveError(409, "rev conflict");
        },
        remove: async () => {},
        setActive: async () => {},
      };
      const built = createRoutes({
        signalk: fakeSignalK({ lng: 0, lat: 0, sogMs: 3 }),
        client,
        mintId: () => "R", // the fresh draft's id == the server route's id
        notify: (n) => notices.push(n),
        fetch: echoStraightLinePlanFetch(), // a clean plan, so only the SAVE fails
      });
      const mode = built.feature.core.modes![0];
      mode.enter!();
      await built.model.setStop({ kind: "to" }, P(1, 1)); // an edit → schedules a save
      await wait(SETTLE_MS); // the debounce fires persist → 409

      expect(saveCalls).toBe(1);
      expect(refreshCalls).toBe(1); // pulled the server's version
      expect(notices).toHaveLength(1); // and TOLD the user
      expect(notices[0].title).toMatch(/another device/i);
      // The draft is reseated on the server's version (last-writer-refresh), so a
      // FURTHER edit saves against the fresh rev — the stale-rev loop is broken.
      expect(built.model.draft()!.rev).toBe(9);
      expect(built.model.draft()!.waypoints.map((w) => w.id)).toEqual(["s1", "s2"]);
      dispose();
    });
  });

  test("a plain (non-409) save failure still fires a user-visible notice", async () => {
    await createRoot(async (dispose) => {
      const notices: Notice[] = [];
      const [routes] = createSignal<Route[]>([]);
      const [active] = createSignal<ActiveLeg | null>(null);
      const client: RoutesClient = {
        routes,
        active,
        refresh: async () => {},
        save: async () => {
          throw new RouteSaveError(500, "server error");
        },
        remove: async () => {},
        setActive: async () => {},
      };
      const built = createRoutes({
        signalk: fakeSignalK({ lng: 0, lat: 0, sogMs: 3 }),
        client,
        mintId: () => "R",
        notify: (n) => notices.push(n),
        fetch: echoStraightLinePlanFetch(), // a clean plan, so only the SAVE fails
      });
      const mode = built.feature.core.modes![0];
      mode.enter!();
      await built.model.setStop({ kind: "to" }, P(1, 1));
      await wait(SETTLE_MS);

      expect(notices).toHaveLength(1);
      expect(notices[0].title).toMatch(/save/i);
      dispose();
    });
  });
});

// ── rev is server SYNC state, read fresh at every persist ──────────────────────
//
// The optimistic save bumps the server `rev` on every write; the client tracks
// the latest. `persist` always reads the LIVE draft's rev (never a captured
// snapshot's), so two sequential edits each carry the fresh rev the previous
// save's ack reseated — no self-inflicted 409 — while a GENUINE cross-device
// write (the server rev advancing out from under us) still 409s for real and
// is handled: refresh, notify, reseat on the server's winning version.
describe("save conflicts: only a genuine cross-device write 409s", () => {
  const seedRoute: Route = {
    id: "R",
    name: "Passage",
    waypoints: [W("a", 0, 0), W("b", 1, 0)], // b at lat 1, lon 0
    plan_speed_kn: 5,
    rev: 1,
    updated: 0,
  };

  // A stateful fake that enforces `If-Match` exactly as the backend does: a save
  // whose rev != the server's current rev is a 409.
  function statefulClient(initial: Route) {
    const [routes, setRoutes] = createSignal<Route[]>([initial]);
    const [active] = createSignal<ActiveLeg | null>(null);
    const server = new Map<string, Route>([[initial.id, initial]]);
    const saveCalls: { ifMatch: number; ok: boolean }[] = [];
    const state = { refreshCalls: 0 };
    const client: RoutesClient = {
      routes,
      active,
      refresh: async () => {
        state.refreshCalls++;
        setRoutes([...server.values()]);
      },
      save: async (r) => {
        const cur = server.get(r.id);
        if (cur && r.rev > 0 && r.rev !== cur.rev) {
          saveCalls.push({ ifMatch: r.rev, ok: false });
          throw new RouteSaveError(409, `If-Match ${r.rev} != server ${cur.rev}`);
        }
        const saved = { ...r, rev: (cur?.rev ?? 0) + 1 };
        server.set(r.id, saved);
        setRoutes((rs) => [saved, ...rs.filter((x) => x.id !== r.id)]);
        saveCalls.push({ ifMatch: r.rev, ok: true });
        return saved;
      },
      remove: async () => {},
      setActive: async () => {},
    };
    // Simulate a DIFFERENT cockpit device saving first: the server rev advances
    // out from under us, and our live rev never learns of it.
    const externalWrite = (patch: Partial<Route>) => {
      const cur = server.get(initial.id)!;
      server.set(initial.id, { ...cur, ...patch, rev: cur.rev + 1 });
    };
    return { client, saveCalls, state, externalWrite };
  }

  const build = (client: RoutesClient, notices: Notice[]) => {
    const built = createRoutes({
      signalk: fakeSignalK({ lng: 0, lat: 0, sogMs: 3 }),
      client,
      mintId: () => "R",
      notify: (n) => notices.push(n),
    });
    built.model.bindEnter(() => built.feature.core.modes![0].enter!());
    return built;
  };

  test("two sequential edits each carry the FRESH rev — no self-inflicted 409", async () => {
    await createRoot(async (dispose) => {
      const notices: Notice[] = [];
      const { client, saveCalls, state } = statefulClient(seedRoute);
      const built = build(client, notices);
      built.model.editRoute(seedRoute); // draft rev 1

      const wpB = built.model.route()!.waypoints[1].id;
      built.model.moveWaypoint(wpB, { lng: 9, lat: 9 });
      await wait(SETTLE_MS); // save #1: If-Match 1 OK → server rev 2, draft rev 2

      built.model.moveWaypoint(wpB, { lng: 4, lat: 4 });
      await wait(SETTLE_MS); // save #2: must carry the LIVE rev (2), not the stale 1

      expect(state.refreshCalls).toBe(0);
      expect(notices).toHaveLength(0);
      expect(saveCalls.every((c) => c.ok)).toBe(true); // neither save 409'd
      expect(saveCalls.map((c) => c.ifMatch)).toEqual([1, 2]); // fresh rev each time
      dispose();
    });
  });

  test("a GENUINE cross-device 409 (another writer advanced the server) still refreshes + notifies", async () => {
    await createRoot(async (dispose) => {
      const notices: Notice[] = [];
      const { client, state, externalWrite } = statefulClient(seedRoute);
      const built = build(client, notices);
      built.model.editRoute(seedRoute); // draft rev 1

      // Another cockpit device saves first: the server jumps to rev 2 with new
      // geometry; our live rev (1) is now genuinely stale.
      externalWrite({ waypoints: [W("s1", 5, 5), W("s2", 6, 6)] });

      const wpB = built.model.route()!.waypoints[1].id;
      built.model.moveWaypoint(wpB, { lng: 9, lat: 9 }); // our edit, on stale rev 1
      await wait(SETTLE_MS); // save: If-Match 1 != server 2 → real 409

      expect(state.refreshCalls).toBe(1);
      expect(notices).toHaveLength(1);
      expect(notices[0].title).toMatch(/another device/i);
      // Reseated on the server's winning version — the real-conflict path intact.
      expect(built.model.draft()!.rev).toBe(2);
      expect(built.model.draft()!.waypoints.map((w) => w.id)).toEqual(["s1", "s2"]);
      dispose();
    });
  });
});

// ── #RT-ADDRACE: a save response must not clobber the LIVE draft geometry ──────
//
// The optimistic save echoes the route it SENT (older, minus anything added during
// the network window). The old success branch reseated the whole draft on that
// echo, so a waypoint added while the save was in flight vanished (blink-then-gone)
// and the sheet re-rendered (the blip). The fix reseats ONLY `rev` — server sync
// state, never the editable document — and serializes saves so an immediate-persist
// path can't dispatch a second `client.save` with a stale `If-Match` while a
// debounced one is still in flight.
describe("a save response updates only rev, never the live draft geometry (#RT-ADDRACE)", () => {
  const seed: Route = {
    id: "R",
    name: "Passage",
    waypoints: [W("a", 0, 0), W("b", 1, 1)], // two waypoints, rev 1
    plan_speed_kn: 5,
    rev: 1,
    updated: 0,
  };

  // Stateful + If-Match-enforcing like the describe above, but each `save` PARKS
  // on a gate until `releaseNext()` — so a save can be held "in flight" while the
  // draft is edited underneath it, which is the whole point of the race.
  function gatedClient(initial: Route) {
    const [routes, setRoutes] = createSignal<Route[]>([initial]);
    const [active] = createSignal<ActiveLeg | null>(null);
    const server = new Map<string, Route>([[initial.id, initial]]);
    const saveCalls: { ifMatch: number; ok: boolean }[] = [];
    const gates: Array<() => void> = [];
    const client: RoutesClient = {
      routes,
      active,
      refresh: async () => setRoutes([...server.values()]),
      save: async (r) => {
        await new Promise<void>((res) => gates.push(res)); // park until released
        const cur = server.get(r.id);
        if (cur && r.rev > 0 && r.rev !== cur.rev) {
          saveCalls.push({ ifMatch: r.rev, ok: false });
          throw new RouteSaveError(409, `If-Match ${r.rev} != server ${cur.rev}`);
        }
        const saved = { ...r, rev: (cur?.rev ?? 0) + 1 };
        server.set(r.id, saved);
        setRoutes((rs) => [saved, ...rs.filter((x) => x.id !== r.id)]);
        saveCalls.push({ ifMatch: r.rev, ok: true });
        return saved;
      },
      remove: async () => {},
      setActive: async () => {},
    };
    return {
      client,
      saveCalls,
      server,
      inFlight: () => gates.length,
      releaseNext: () => gates.shift()?.(),
    };
  }

  const build = (client: RoutesClient, notices: Notice[]) => {
    const built = createRoutes({
      signalk: fakeSignalK({ lng: 0, lat: 0, sogMs: 3 }),
      client,
      mintId: () => "b",
      notify: (n) => notices.push(n),
    });
    built.model.bindEnter(() => built.feature.core.modes![0].enter!());
    return built;
  };

  test("a waypoint moved while a save is in flight survives; only rev advances", async () => {
    await createRoot(async (dispose) => {
      const notices: Notice[] = [];
      const { client, inFlight, releaseNext } = gatedClient(seed);
      const built = build(client, notices);
      built.model.editRoute(seed); // draft [A, B] @ rev 1

      built.model.moveWaypoint("a", { lng: 0, lat: 0.5 }); // an edit → schedules save#1
      await wait(SETTLE_MS); // the debounce fires → client.save([A,B])@1, now PARKED
      expect(inFlight()).toBe(1);

      // The user drags B while save#1 is still on the wire — a SYNCHRONOUS edit
      // (moveWaypoint patches directly; it doesn't wait on the planner).
      built.model.moveWaypoint("b", { lng: 9, lat: 9 });
      expect(built.model.route()!.waypoints[1]).toMatchObject({ lon: 9, lat: 9 });

      releaseNext(); // save#1 resolves with the echo [A,B]@1 → rev 2
      await wait(0); // let the success branch run

      // B's move MUST still be there (the bug dropped a mid-flight edit), and rev
      // must have advanced to 2.
      expect(built.model.route()!.waypoints[1]).toMatchObject({ lon: 9, lat: 9 });
      expect(built.model.route()!.rev).toBe(2);
      expect(notices).toHaveLength(0); // no self-inflicted conflict
      dispose();
    });
  });

  test("an immediate-persist path can't overlap a debounced save → no self-409", async () => {
    await createRoot(async (dispose) => {
      const notices: Notice[] = [];
      const { client, saveCalls, inFlight, releaseNext, server } = gatedClient(seed);
      const built = build(client, notices);
      built.model.editRoute(seed); // draft [A, B] @ rev 1

      built.model.moveWaypoint("a", { lng: 0, lat: 0.5 }); // schedules save#1
      await wait(SETTLE_MS); // save#1 dispatched [A,B]@1 and PARKED
      expect(inFlight()).toBe(1);

      built.model.moveWaypoint("b", { lng: 9, lat: 9 }); // a further edit mid-flight
      // An immediate-persist path (GO) fires while save#1 is still in flight. It
      // must NOT dispatch a second save yet — serialization holds it behind save#1.
      const goP = built.model.saveAndFollow(); // go(): an immediate-persist path
      await wait(0);
      expect(inFlight()).toBe(1); // still only save#1 on the wire — no overlap

      releaseNext(); // save#1 resolves → server rev 2, draft reseats rev only
      await wait(0);
      expect(inFlight()).toBe(1); // NOW GO's save dispatches — with the FRESH rev 2

      releaseNext(); // GO's save resolves → server rev 3
      await goP;

      expect(saveCalls.every((c) => c.ok)).toBe(true); // no save 409'd
      expect(saveCalls.map((c) => c.ifMatch)).toEqual([1, 2]); // serialized: fresh rev each
      expect(server.get("R")!.waypoints[1]).toMatchObject({ lon: 9, lat: 9 }); // B's move persisted
      expect(notices).toHaveLength(0);
      dispose();
    });
  });
});

// removeStop/reorderStops — the list's own × and drag-reorder, replacing the
// old select-on-chart + delete-× + undo/redo correction flow entirely.
describe("removeStop / reorderStops", () => {
  test("removing a MIDDLE stop re-plans the leg across the gap it leaves, keeping From/To", async () => {
    await createRoot(async (dispose) => {
      const h = harness(); // fix at (0, 0)
      h.mode.enter!();
      await h.model.setStop({ kind: "to" }, P(9, 9), "End"); // [Boat, End]
      const endId = h.model.draftStops().at(-1)!.id;
      await h.model.insertStop(endId, P(2, 3), "Middle"); // [Boat, Middle, End]
      const [boat, middle, end] = h.model.draftStops();
      await h.model.removeStop(middle!.id);
      const stops = h.model.draftStops();
      expect(stops.map((s) => s.id)).toEqual([boat!.id, end!.id]);
      expect(h.model.draft()!.waypoints).toHaveLength(2); // the leg through it collapsed to one
      dispose();
    });
  });

  test("removing down to ONE remaining stop leaves it as the draft's sole waypoint — no leg to plan", async () => {
    await createRoot(async (dispose) => {
      const h = harness();
      h.mode.enter!();
      await h.model.setStop({ kind: "to" }, P(9, 9), "End");
      const [boat, end] = h.model.draftStops();
      await h.model.removeStop(end!.id);
      const stops = h.model.draftStops();
      expect(stops).toHaveLength(1);
      expect(stops[0]!.id).toBe(boat!.id);
      expect(h.model.draft()!.waypoints).toHaveLength(1);
      dispose();
    });
  });

  test("reorderStops moves a stop to a new position, re-planning the legs around it", async () => {
    await createRoot(async (dispose) => {
      const h = harness();
      h.mode.enter!();
      await h.model.setStop({ kind: "to" }, P(9, 9), "C");
      const cId = h.model.draftStops().at(-1)!.id;
      await h.model.insertStop(cId, P(2, 2), "B"); // [Boat, B, C]
      await h.model.reorderStops(1, 2); // swap B and C → [Boat, C, B]
      expect(h.model.draftStops().map((s) => s.name)).toEqual(["Boat", "C", "B"]);
      dispose();
    });
  });

  test("reorderStops is a no-op with an out-of-range index", async () => {
    await createRoot(async (dispose) => {
      const h = harness();
      h.mode.enter!();
      await h.model.setStop({ kind: "to" }, P(9, 9), "End");
      const before = h.model.draftStops().map((s) => s.id);
      await h.model.reorderStops(0, 5);
      expect(h.model.draftStops().map((s) => s.id)).toEqual(before);
      dispose();
    });
  });
});

describe("opening and starting routes in the editor", () => {
  const route = (id: string, rev = 1): Route => ({
    id,
    name: id,
    waypoints: [W("a", 0, 0), W("b", 1, 0)],
    plan_speed_kn: 5,
    rev,
    updated: 0,
  });

  test("editRoute enters the editor seeded with a COPY", async () => {
    await createRoot(async (dispose) => {
      const h = harness();
      // App wires bindEnter → modes.enter → mode.enter; mirror that here.
      h.model.bindEnter(() => h.mode.enter!());
      const r: Route = {
        id: "R",
        name: "R",
        waypoints: [
          { ...W("a", 0, 0), stop: true },
          { ...W("b", 1, 0), stop: true },
        ],
        plan_speed_kn: 5,
        rev: 2,
        updated: 0,
      };
      h.model.editRoute(r);
      expect(h.model.route()!.id).toBe("R");
      expect(h.model.route()!.waypoints).toHaveLength(2);
      // A copy: editing the draft must not touch the passed route.
      await h.model.insertStop("b", P(5, 5), "New");
      expect(h.model.route()!.waypoints).toHaveLength(3);
      expect(r.waypoints).toHaveLength(2);
      dispose();
    });
  });

  // #RT-NEW: starting a new route while FOLLOWING must seed a blank draft and NOT
  // disturb the followed route — the autopilot keeps tracking it, the new draft is
  // a separate route until GO.
  test("newRoute seeds a BLANK draft while following, leaving the followed route active", async () => {
    await createRoot(async (dispose) => {
      const h = harness();
      h.model.bindEnter(() => h.mode.enter!());
      // Follow a saved route.
      const r = route("R", 1);
      await h.client.save(r);
      await h.client.setActive({ route_id: "R", waypoint_id: "b" });
      expect(h.model.editing()).toBe(false);
      expect(h.model.activeRouteId()).toBe("R");
      const activeCallsBefore = h.client.activeCalls.length;

      // New route while following.
      h.model.newRoute();

      // A blank draft was seeded — NOT the followed route.
      expect(h.model.editing()).toBe(true);
      expect(h.model.draft()!.id).not.toBe("R");
      expect(h.model.draft()!.waypoints).toHaveLength(0);
      // The followed route is untouched: still active, and no setActive/stop fired.
      expect(h.model.activeRouteId()).toBe("R");
      expect(h.model.following()).toBe(true);
      expect(h.client.activeCalls.length).toBe(activeCallsBefore);
      // The new draft is a separate route, not the followed one.
      expect(h.model.followingDraft()).toBe(false);
      dispose();
    });
  });

  // The chart-gesture entry (a hold/double-click on the followed route's own
  // handle/line, outside the editor) is GONE with the redesign: the one way
  // in from outside now is the info panel's tap → "Edit route" action
  // (`provider.ts`'s `createRouteProvider`, exercised in provider.test.ts),
  // which just calls this same `editRoute`.
});

// ── The route commands (launcher + in-editor Undo / GO) ──────────────────────
//
// `routeCommands` closes over the model; the launcher toggles the mode, and
// Undo/GO drive the SAME `undo`/`saveAndFollow` the sheet does and are enabled
// only while route-edit is the active mode.
describe("the route commands", () => {
  /** A minimal CommandDeps: routeCommands reads `activeMode`, and the launcher
   * writes the mode through `toggleMode`. */
  function deps(mode: string | null): CommandDeps {
    return {
      activeMode: () => mode,
      toggleMode: () => {},
    } as unknown as CommandDeps;
  }
  const find = (cmds: ReturnType<typeof routeCommands>, id: string) => {
    const c = cmds.find((x) => x.id === id);
    if (!c) throw new Error(`no command ${id}`);
    return c;
  };

  test("mode-route labels itself by the active mode", () =>
    createRoot((dispose) => {
      const h = harness();
      expect(find(routeCommands(deps(null), h.model), "mode-route").label).toBe("Edit route");
      expect(find(routeCommands(deps("route-edit"), h.model), "mode-route").label).toBe(
        "Close route editor",
      );
      dispose();
    }));

  // route-undo/route-redo are gone with the redesign — Undo/Redo are no
  // longer part of the route editor at all (list actions replace them).

  test("go runs saveAndFollow (sets the active leg) and carries no keybinding", async () => {
    await createRoot(async (dispose) => {
      const h = harness(); // fix at (0,0)
      h.mode.enter!();
      await h.model.setStop({ kind: "to" }, P(2, 0));
      const go = find(routeCommands(deps("route-edit"), h.model), "route-go");
      expect(go.keybinding).toBeUndefined();
      expect(go.enabled!()).toBe(true);
      go.run({ close: () => {}, prompt: () => {} });
      await wait(SETTLE_MS);
      expect(h.client.activeCalls.length).toBeGreaterThan(0); // GO named the active leg
      dispose();
    });
  });
});

// Regression: the boat runs over plain HTTP off localhost, a NON-secure context
// where `crypto.randomUUID` is undefined. The default id-minter must not depend
// on it, or entering the editor throws and the sheet never opens (#RT-CRYPTO).
describe("id-minting works in a non-secure context (no crypto.randomUUID)", () => {
  // Simulate the boat's plain-HTTP origin: randomUUID gone, getRandomValues kept.
  function withoutRandomUUID<T>(fn: () => T): T {
    const orig = globalThis.crypto.randomUUID;
    (globalThis.crypto as { randomUUID?: unknown }).randomUUID = undefined;
    try {
      return fn();
    } finally {
      (globalThis.crypto as { randomUUID?: unknown }).randomUUID = orig;
    }
  }

  test("the DEFAULT mintId still opens the editor with a valid waypoint id", () =>
    createRoot((dispose) => {
      withoutRandomUUID(() => {
        // No deps.mintId → exercises the real default path that threw on the boat.
        const built = createRoutes({ signalk: fakeSignalK({ lng: 0, lat: 0, sogMs: 3 }), client: fakeClient() });
        const mode = built.feature.core.modes![0];
        mode.enter!(); // seedDraft → newRoute(mintId): threw here before the fix
        expect(built.model.editing()).toBe(true);
        expect(built.model.route()).not.toBeNull();
        expect(built.model.route()!.id).toBeTruthy();
      });
      dispose();
    }));
});
