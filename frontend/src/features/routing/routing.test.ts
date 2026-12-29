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
      const r = await planRoute(A, B, undefined, streaming(pieces, size, asked), (p) =>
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
    await expect(planRoute(A, B, undefined, streaming(busy, 9), () => {})).rejects.toThrow(
      "busy",
    );
    const cut = [{ kind: "ways", ways: [] }];
    await expect(planRoute(A, B, undefined, streaming(cut, 9), () => {})).rejects.toThrow(
      "lost",
    );
  });

  test("a server that answers whole is fine too", async () => {
    const r = await planRoute(A, B, undefined, jsonFetch(plan), () => {});
    expect(r.waypoints).toHaveLength(3);
  });
});
