import { expect, test } from "bun:test";
import type { SignalKState } from "../../core/signalk";
import { feedbackText, modeName, pilotReading } from "./shellPilot";

const read = (ap: object | null, status = "connected") =>
  pilotReading({ status: () => status, autopilot: () => ap } as unknown as Pick<SignalKState, "status" | "autopilot">);

test("a pilot we cannot hear says nothing, never its last course", () => {
  const on = { engaged: true, mode: "nav", targetDeg: 246 };
  expect(read(on)).toEqual({ value: "246°" });
  expect(read(on, "connecting")).toBeNull();
  expect(read(null)).toBeNull();
  expect(read({ mode: "nav", targetDeg: 246 })).toBeNull();
});

test("standby never shows a target", () => {
  expect(read({ engaged: false, mode: "nav", targetDeg: 246 })).toEqual({ value: "Stby" });
});

test("a course is three digits, a wind angle keeps its sign and no side", () => {
  expect(read({ engaged: true, mode: "compass", targetDeg: 6 })?.value).toBe("006°");
  expect(read({ engaged: true, mode: "compass", targetDeg: -4 })?.value).toBe("356°");
  expect(read({ engaged: true, mode: "wind", targetDeg: 35 })).toEqual({ value: "+35°", unit: "wind" });
  expect(read({ engaged: true, mode: "wind", targetDeg: -35 })).toEqual({ value: "−35°", unit: "wind" });
  expect(read({ engaged: true, mode: "wind", targetDeg: -0.2 })?.value).toBe("0°");
  expect(read({ engaged: true, mode: "nav" })).toEqual({ value: "On" });
});

test("only what did not happen is loud", () => {
  const f = (kind: string, label = "Disengage", message?: string) => feedbackText({ kind, label, message } as never);
  expect(f("ok")).toEqual({ text: "Standby ✓", bad: false });
  expect(f("pending", "Mode nav")).toEqual({ text: "Route…", bad: false });
  expect(f("unreachable").text).toContain("did NOT happen");
  for (const k of ["unreachable", "refused", "unavailable", "error"]) expect(f(k).bad).toBe(true);
});

test("modes by name, unknown ones as the pilot calls them", () => {
  expect(["nav", "gps", "true wind", "dodge"].map(modeName)).toEqual(["Route", "GPS", "True wind", "Dodge"]);
});
