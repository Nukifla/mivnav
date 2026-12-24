import { expect, test } from "bun:test";
import type { SignalKState } from "../../core/signalk";
import { createMobLook } from "./look";

test("man overboard: with a fix the way back, without one plain words", () => {
  const sk = { self: () => ({ lat: 58, lng: 10, headingDeg: 90 }) } as unknown as SignalKState;
  const mark = { id: "m", at: "2026-06-10T12:00:00Z", lat: 58, lng: 9.99 };
  const now = () => Date.parse(mark.at) + 42_000;
  const look = createMobLook(sk, { mark: () => mark, now, fix: () => ({ rangeNm: 0.32, bearingDeg: 270 }) });
  expect(look.face!()).toMatchObject({ value: { v: "270°" }, sub: "0:42 in the water" });
  expect(look.more!()!.text).toBe("Right behind you");
  expect(createMobLook(sk, { mark: () => mark, now, fix: () => null }).face!()).toBeNull();
});
