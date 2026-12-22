import { expect, test } from "bun:test";
import { tcpaText } from "./coreGraphics";

test("time to closest in minutes, and to the second only when it is soon", () => {
  expect(tcpaText(3.9)).toBe("3:54");
  expect(tcpaText(25.2)).toBe("25 min");
  expect(tcpaText(75)).toBe("1 h 15");
  expect(tcpaText(-1)).toBe("past");
});
