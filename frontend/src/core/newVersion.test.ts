import { expect, test } from "bun:test";
import { buildOf, createVersionWatch, LATER_MS } from "./newVersion";

const page = (n: string) =>
  `<script>boot()</script><script type="module" crossorigin src="/assets/index-${n}.js"></script><link rel="stylesheet" crossorigin href="/assets/index-${n}.css">`;

test("a build is known by its hashed files; the dev page and error pages have none", () => {
  expect(buildOf(page("a"))).toBe("/assets/index-a.js /assets/index-a.css");
  expect(buildOf('<script type="module" src="/src/index.tsx"></script>')).toBeNull();
  expect(buildOf("502")).toBeNull();
});

function setup() {
  const s = { html: page("a") as string | null, now: 0, offers: 0, withdrawn: 0 };
  const watch = createVersionWatch({
    running: buildOf(page("a")),
    fetchIndex: async () => {
      if (s.html === null) throw new Error("away");
      return s.html;
    },
    offer: () => void s.offers++,
    withdraw: () => void s.withdrawn++,
    now: () => s.now,
  });
  return { s, watch };
}

test("offers a new version once, not while the same one runs or the server is away", async () => {
  const { s, watch } = setup();
  await watch.check();
  s.html = null;
  await watch.check();
  expect(s.offers).toBe(0);
  s.html = page("b");
  await watch.check();
  await watch.check();
  expect(s.offers).toBe(1);
  s.html = page("a");
  await watch.check();
  expect(s.withdrawn).toBe(1);
});

test("Later is quiet for an hour, but not about a newer one still", async () => {
  const { s, watch } = setup();
  s.html = page("b");
  await watch.check();
  watch.later();
  await watch.check();
  expect(s.offers).toBe(1);
  s.now = LATER_MS;
  await watch.check();
  expect(s.offers).toBe(2);
  watch.later();
  s.html = page("c");
  await watch.check();
  expect(s.offers).toBe(3);
});
