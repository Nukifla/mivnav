// While the dashboard moves, the chart under it draws at most twice a second.
//
// Any fresh position redraws the whole chart, and with many boats around one
// redraw outlasts several screen frames. A finger on the dashboard then feels
// it. What the chart had to show is drawn as soon as the movement ends. A
// chart that is itself moving is never held back.

import type { Map as MLMap } from "maplibre-gl";
import { motionBusy, whenCalm } from "../shell/motion/busy";

type FrameMap = Pick<MLMap, "triggerRepaint" | "isMoving">;

export function quietFrames(map: FrameMap, gate = { busy: motionBusy, whenCalm }): void {
  const draw = map.triggerRepaint.bind(map);
  let held = false;
  map.triggerRepaint = () => {
    if (held) {
      if (map.isMoving()) draw();
      return;
    }
    if (map.isMoving() || !gate.busy()) return draw();
    held = true;
    gate.whenCalm(() => {
      held = false;
      draw();
    });
  };
}
