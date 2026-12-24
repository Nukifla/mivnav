// SPDX-License-Identifier: GPL-2.0-only
import { describe, expect, test } from "bun:test";
import { planIsUnreachable, planRoute, uncheckedTitle, type PlanFetch, type PlanProgress } from "./routing";

const jsonFetch =
  (body: unknown): PlanFetch =>
  async () =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });

describe("planIsUnreachable", () => {
  test("false when no leg is approximate", () => {
    expect(planIsUnreachable({ approximateLegs: [false, false, false] })).toBe(false);
  });
  test("true when any leg is approximate — start, end, or the middle", () => {
    expect(planIsUnreachable({ approximateLegs: [true, false, false] })).toBe(true);
    expect(planIsUnreachable({ approximateLegs: [false, false, true] })).toBe(true);
    expect(planIsUnreachable({ approximateLegs: [false, true, false] })).toBe(true);
  });
  test("false with no legs at all", () => {
    expect(planIsUnreachable({ approximateLegs: [] })).toBe(false);
  });
});

describe("uncheckedTitle", () => {
  const title = (...approximateLegs: boolean[]) => uncheckedTitle({ approximateLegs });
  test("a route to the water nearest an end is a route", () => {
    for (const t of [title(false, true), title(true, false), title(true, false, false, true)])
      expect(t).toBe("Route isn’t checked all the way");
  });
  test("a guess is a guess", () => {
    for (const t of [title(true), title(true, true), title(false, true, false)])
      expect(t).toBe("Route may cross charted danger");
  });
});

describe("planRoute — debug_legs parsing", () => {
  const A = { lng: 10.5, lat: 55.9 };
  const B = { lng: 10.63, lat: 55.95 };

  test("the raster / direct shape: bbox + hazard_rings", async () => {
    const r = await planRoute(
      A,
      B,
      undefined,
      jsonFetch({
        waypoints: [
          { lat: 55.9, lon: 10.5 },
          { lat: 55.95, lon: 10.63 },
        ],
        distance_nm: 3,
        warnings: ["x"],
        approximate_legs: [false],
        debug_legs: [
          {
            bbox: [10, 55, 11, 56],
            hazard_rings: [
              [
                [10.1, 55.1],
                [10.2, 55.1],
                [10.2, 55.2],
              ],
            ],
          },
        ],
      }),
      true,
    );
    expect(r.debugLegs).toHaveLength(1);
    const leg = r.debugLegs![0]!;
    expect(leg.bbox).toEqual([10, 55, 11, 56]);
    expect(leg.hazardRings![0]![0]).toEqual({ lng: 10.1, lat: 55.1 });
    expect(leg.reason).toBeUndefined();
    expect(leg.field).toBeUndefined();
  });

  test("the find_artifact_route_debug shape: reason, constraint rings, base64 grid", async () => {
    // A 2x2 grid, codes [open, hard, unknown-blocked, unknown-graced] = [0,1,2,3].
    const codesB64 = btoa(String.fromCharCode(0, 1, 2, 3));
    const r = await planRoute(
      A,
      B,
      undefined,
      jsonFetch({
        waypoints: [
          { lat: 55.9, lon: 10.5 },
          { lat: 55.95, lon: 10.63 },
        ],
        distance_nm: 3,
        warnings: ["coarse route found but a leg was rejected", "caveat"],
        approximate_legs: [true],
        debug_legs: [
          {
            reason: "severed",
            start_snap_m: 0,
            goal_snap_m: null,
            from: [10.5, 55.9],
            to: [10.63, 55.95],
            constraint_rings: {
              hard: [
                [
                  [10.5, 55.9],
                  [10.6, 55.9],
                  [10.6, 55.95],
                ],
              ],
              charted_depth: [],
            },
            field: {
              cols: 2,
              rows: 2,
              cell_size_m: 40,
              corners: [
                [10, 56],
                [11, 56],
                [11, 55],
                [10, 55],
              ],
              codes_b64: codesB64,
              start_cell: [0, 0],
              goal_cell: null,
            },
          },
        ],
      }),
      true,
    );
    const leg = r.debugLegs![0]!;
    expect(leg.reason).toBe("severed");
    expect(leg.from).toEqual({ lng: 10.5, lat: 55.9 });
    // A real regression: these two were in the wire payload
    // (`find_artifact_route_debug`, backend) from the start but never
    // reached `DebugLeg` at all — `start_snap_m`/`goal_snap_m` were absent
    // from `planRoute`'s response body type, so they were silently
    // dropped rather than parsed.
    expect(leg.startSnapM).toBe(0);
    expect(leg.goalSnapM).toBeNull();
    expect(leg.constraintRings!.hard![0]![1]).toEqual({ lng: 10.6, lat: 55.9 });
    expect(leg.constraintRings!.charted_depth).toEqual([]);
    expect(leg.bbox).toBeUndefined();
    expect(leg.hazardRings).toBeUndefined();
    expect(leg.field!.cols).toBe(2);
    expect(Array.from(leg.field!.codes)).toEqual([0, 1, 2, 3]);
    expect(leg.field!.startCell).toEqual([0, 0]);
    expect(leg.field!.goalCell).toBeNull();
  });
});

describe("planRoute — watched", () => {
  const A = { lng: 10, lat: 55 };
  const B = { lng: 11, lat: 56 };
  const M = { lng: 10.5, lat: 55.2 };
  const wire = (...ps: (typeof A)[]) => ps.map((p) => ({ lat: p.lat, lon: p.lng }));
  const plan = {
    waypoints: wire(A, M, B),
    distance_nm: 3,
    warnings: [],
    approximate_legs: [false, false],
    check_manually_legs: [false, false],
  };
  /** The events, cut into chunks of `size` bytes: the network does as it likes. */
  const streaming =
    (pieces: unknown[], size: number, asked: RequestInit[] = []): PlanFetch =>
    async (_url, init) => {
      asked.push(init!);
      const bytes = new TextEncoder().encode(
        pieces.map((p) => `data: ${JSON.stringify(p)}\n\n`).join(""),
      );
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          for (let i = 0; i < bytes.length; i += size) c.enqueue(bytes.slice(i, i + size));
          c.close();
        },
      });
      return new Response(body, { headers: { "Content-Type": "text/event-stream; charset=utf-8" } });
    };

  test("tells how it gets on, however the pieces are cut, and gives the plan", async () => {
    const pieces = [
      { kind: "ways", ways: [{ waypoints: wire(A, B), checked: false }] },
      {
        kind: "ways",
        ways: [
          { waypoints: wire(A, M, B), checked: true },
          { waypoints: wire(A, B), checked: false },
        ],
      },
      { kind: "ways", ways: [] },
      { kind: "done", plan },
    ];
    for (const size of [1, 7, 100_000]) {
      const seen: PlanProgress[] = [];
      const asked: RequestInit[] = [];
      const r = await planRoute(A, B, undefined, streaming(pieces, size, asked), false, (p) =>
        seen.push(p),
      );
      expect(new Headers(asked[0]!.headers).get("Accept")).toBe("text/event-stream");
      expect(seen).toEqual([
        { ways: [{ waypoints: [A, B], checked: false }] },
        {
          ways: [
            { waypoints: [A, M, B], checked: true },
            { waypoints: [A, B], checked: false },
          ],
        },
        { ways: [] },
      ]);
      expect(r.waypoints).toEqual([A, M, B]);
    }
  });

  test("throws what went wrong, and when the stream just ends", async () => {
    const busy = [{ kind: "error", status: 503, detail: "busy" }];
    await expect(planRoute(A, B, undefined, streaming(busy, 9), false, () => {})).rejects.toThrow(
      "busy",
    );
    const cut = [{ kind: "ways", ways: [] }];
    await expect(planRoute(A, B, undefined, streaming(cut, 9), false, () => {})).rejects.toThrow(
      "lost",
    );
  });

  test("a server that answers whole is fine too", async () => {
    const r = await planRoute(A, B, undefined, jsonFetch(plan), false, () => {});
    expect(r.waypoints).toHaveLength(3);
  });
});
