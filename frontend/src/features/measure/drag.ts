// Both ends of the measuring line move by dragging them, with mouse and finger.
// Pointer events, before MapLibre hears of the press, so its pan can be kept
// off an end (as in the route planner).

import type { Map as MLMap } from "maplibre-gl";
import { createEffect, onCleanup, untrack } from "solid-js";
import type { GeoPoint } from "../../core/chrome/geo";
import { chartCover } from "../../core/shell/geometry";
import { endAt, firstEnd, middleOf, type End, type Room, type XY } from "./geometry";
import type { MeasureModel } from "./index";

/** How far off an end a press still takes it, px. */
const REACH = { mouse: 14, touch: 30 };
/** Let go this near the boat, the line starts at the boat again. */
const SNAP_PX = 26;

/** Needs a reactive owner. */
export function attachMeasureDrag(map: MLMap, model: MeasureModel): void {
  const canvas = map.getCanvas();
  const box = map.getCanvasContainer();
  let drag: { end: End; id: number; at: XY; dx: number; dy: number } | null = null;
  const fingers = new Set<number>();

  const px = (p: GeoPoint | null): XY | null => (p ? map.project(p) : null);
  const geo = (p: XY): GeoPoint => {
    const g = map.unproject([p.x, p.y]);
    return { lng: g.lng, lat: g.lat };
  };
  const local = (e: PointerEvent): XY => {
    const r = box.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  const hit = (p: XY, touch: boolean): End | null =>
    untrack(() => endAt(p, { from: px(model.a()), to: px(model.b()) }, touch ? REACH.touch : REACH.mouse));
  const cursor = (c: string) => {
    if (canvas.style.cursor !== c) canvas.style.cursor = c;
  };

  // ── A new line ─────────────────────────────────────────────────────────────

  const room = (): Room => {
    const c = chartCover();
    const el = map.getContainer();
    return { left: c.left, top: c.top, right: el.clientWidth - c.right, bottom: el.clientHeight - c.bottom };
  };
  createEffect(() => {
    if (!model.active() || model.b()) return;
    untrack(() => {
      const r = room();
      let from = px(model.a());
      if (!from) {
        const m = middleOf(r);
        from = { x: m.x - (r.right - r.left) / 6, y: m.y };
        model.move("from", geo(from));
      }
      model.move("to", geo(firstEnd(from, r, model.course())));
    });
  });

  // ── Dragging ───────────────────────────────────────────────────────────────

  const pull = () => {
    if (!drag) return;
    const p = { x: drag.at.x + drag.dx, y: drag.at.y + drag.dy };
    if (drag.end === "from") {
      const boat = px(untrack(model.boat));
      if (boat && Math.hypot(boat.x - p.x, boat.y - p.y) <= SNAP_PX) return model.move("from", null);
    }
    model.move(drag.end, geo(p));
  };
  const stop = () => {
    if (!drag) return;
    drag = null;
    map.dragPan.enable();
    removeEventListener("pointermove", onMove);
    cursor(untrack(model.active) ? "crosshair" : "");
  };

  function onDown(e: PointerEvent): void {
    const touch = e.pointerType !== "mouse";
    if (touch) fingers.add(e.pointerId);
    model.setGrabbed(false);
    if (!untrack(model.active) || e.target !== canvas) return;
    // Two fingers zoom the chart: the end stays where it got to.
    if (fingers.size > 1) return stop();
    if (e.button !== 0) return;
    const at = local(e);
    const end = hit(at, touch);
    if (!end) return;
    const q = untrack(() => px(end === "from" ? model.a() : model.b()))!;
    model.setGrabbed(true);
    // Taken where it was pressed: the end does not jump under the finger.
    drag = { end, id: e.pointerId, at, dx: q.x - at.x, dy: q.y - at.y };
    map.dragPan.disable();
    addEventListener("pointermove", onMove);
    cursor("grabbing");
  }
  function onMove(e: PointerEvent): void {
    if (e.pointerId !== drag?.id) return;
    drag.at = local(e);
    pull();
  }
  function onUp(e: PointerEvent): void {
    fingers.delete(e.pointerId);
    if (e.pointerId === drag?.id) stop();
  }
  function onHover(e: PointerEvent): void {
    if (drag || e.buttons || e.pointerType !== "mouse" || e.target !== canvas || !untrack(model.active)) return;
    cursor(hit(local(e), false) ? "grab" : "crosshair");
  }

  const onZoom = () => model.setZoom(map.getZoom());
  onZoom();
  box.addEventListener("pointerdown", onDown);
  box.addEventListener("pointermove", onHover);
  addEventListener("pointerup", onUp);
  addEventListener("pointercancel", onUp);
  map.on("move", pull); // the chart moves under a finger that is still
  map.on("zoom", onZoom);
  createEffect(() => {
    if (!model.active()) stop();
  });

  onCleanup(() => {
    stop();
    box.removeEventListener("pointerdown", onDown);
    box.removeEventListener("pointermove", onHover);
    removeEventListener("pointerup", onUp);
    removeEventListener("pointercancel", onUp);
    map.off("move", pull);
    map.off("zoom", onZoom);
  });
}
