import { describe, expect, test } from "bun:test";
import { computeCpa } from "../../cpa";
import { passing } from "./passing";
import { depthPath, passPath } from "./pictures";

const OWN = { lat: 58.9, lng: 10, cogDeg: 0, sogMs: 3 };

describe("how another boat goes by", () => {
  const at = (north: number, east: number, cogDeg: number, sogMs: number) => ({ lat: OWN.lat + north / 60, lng: OWN.lng + east / 60 / Math.cos((OWN.lat * Math.PI) / 180), cogDeg, sogMs });
  test("ahead, behind, and along a side", () => {
    expect(passing(OWN, at(1, 1, 270, 6), 0)!.says).toBe("Passes ahead of you");
    expect(passing(OWN, at(0.2, 1, 270, 3), 0)!.says).toBe("Passes behind you");
    expect(passing(OWN, at(1, 0.1, 180, 5), 0)!.says).toBe("Passes on your starboard side");
    expect(passing(OWN, at(1, -0.1, 180, 5), 0)!.says).toBe("Passes on your port side");
    expect(passing(OWN, at(1, 0, 0, 3), 0)).toBeNull();
  });
  test("as near as the alarm says it comes", () => {
    const it = at(1, 1, 265, 6);
    const p = passing(OWN, it, 40)!; // whichever way the bow points
    const kn = (m: typeof it) => ({ ...m, sogKn: m.sogMs / 0.514444 });
    const cpa = computeCpa(kn(OWN), kn(it), { thresholds: { redCpaNm: 0.1, redTcpaMin: 5, yellowCpaNm: 0.5, yellowTcpaMin: 20 } });
    expect(cpa.kind === "computed" && Math.abs(cpa.cpaNm - Math.hypot(...p.at))).toBeLessThan(0.01);
  });
});

test("pictures hold for a hit and for a single depth", () => {
  expect(passPath([0, 0], [1, 0]).track + depthPath([2], 3).bottom + depthPath([], 3).bottom).not.toContain("NaN");
});
