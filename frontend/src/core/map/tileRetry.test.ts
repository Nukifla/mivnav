import { expect, jest, test } from "bun:test";
import { retryTiles, TILE_HUNG_MS, TILE_RETRY_MIN_MS } from "./tileRetry";

function fakeMap() {
  const tiles = new Map<string, { state: string }>();
  let onError: (e: unknown) => void = () => {};
  let updates = 0;
  const map = {
    on: (_t: string, fn: typeof onError) => void (onError = fn),
    off: () => {},
    _update: () => void updates++,
    style: {
      tileManagers: {
        enc: {
          _source: { type: "vector" },
          _inViewTiles: { getAllIds: () => [...tiles.keys()], getTileById: (k: string) => tiles.get(k) },
          _removeTile: (k: string) => void tiles.delete(k),
        },
      },
    },
  };
  const fail = (key: string) => {
    const tile = { state: "errored" };
    tiles.set(key, tile);
    onError({ tile });
  };
  return { retry: retryTiles(map as never), tiles, fail, updates: () => updates };
}

test("a failed tile is asked for again after a while, a 404 is not", () => {
  jest.useFakeTimers();
  try {
    const { tiles, fail, updates } = fakeMap();
    fail("a");
    tiles.set("gone", { state: "errored" });
    tiles.set("ok", { state: "loaded" });
    jest.advanceTimersByTime(TILE_RETRY_MIN_MS);
    expect([...tiles.keys()]).toEqual(["gone", "ok"]);
    expect(updates()).toBe(1);
    // Still failing: twice as long until the next.
    fail("a");
    jest.advanceTimersByTime(TILE_RETRY_MIN_MS);
    expect(tiles.has("a")).toBe(true);
    jest.advanceTimersByTime(TILE_RETRY_MIN_MS);
    expect(tiles.has("a")).toBe(false);
  } finally {
    jest.useRealTimers();
  }
});

test("the server is back: failed tiles at once, those still hanging a little later", () => {
  jest.useFakeTimers();
  try {
    const { retry, tiles, fail } = fakeMap();
    fail("a");
    const slow = { state: "loading" };
    tiles.set("hung", { state: "loading" });
    tiles.set("slow", slow);
    retry.recover();
    expect([...tiles.keys()]).toEqual(["hung", "slow"]);
    slow.state = "loaded";
    tiles.set("new", { state: "loading" });
    jest.advanceTimersByTime(TILE_HUNG_MS);
    expect([...tiles.keys()]).toEqual(["slow", "new"]);
  } finally {
    jest.useRealTimers();
  }
});
