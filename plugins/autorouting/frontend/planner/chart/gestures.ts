// Fingers and mouse on the chart while the planner is open. One path for both:
// pointer events, before MapLibre hears of the press, so its pan can be kept
// off a stop or a line (`dragPan` starts after 3 px, sooner than any slop).

import type { Map as MLMap } from "maplibre-gl";
import { batch, createEffect, onCleanup, untrack } from "solid-js";
import { rangeNm, bearingDeg, type GeoPoint } from "../../../../../frontend/src/core/chrome/geo";
import { padDeg } from "../../../../../frontend/src/core/format";
import { haptic } from "../../../../../frontend/src/features/route/haptics";
import type { PlannerCtx } from "../ctx";
import { bindChartTap } from "../engine/mode";
import { nm1 } from "../parts/format";
import { pickPlace } from "../parts/pick";
import type { DragHandle, Place } from "../types";
import type { Aim } from "./aim";
import type { Camera } from "./camera";
import { hitPlan, onBoat, type Hit } from "./hit";
import type { Live } from "./live";
import { createPress, HOLD_MS, type Effect } from "./press";
import { fromScreen, toGeo, viewOf, type XY } from "./world";

export interface GestureDeps {
  live: Live;
  aim: Aim;
  camera: Camera;
  /** The moment the boat passes the point of the line under the mouse. */
  setOver(ms: number | null): void;
}

export function attachGestures(map: MLMap, ctx: PlannerCtx, { live, aim, camera, setOver }: GestureDeps): void {
  const { planner, places, ui } = ctx;
  const press = createPress();
  const canvas = map.getCanvas();
  const box = map.getCanvasContainer();
  let origin = { left: 0, top: 0 };
  let at: XY = { x: 0, y: 0 };
  let start: XY = at;
  let touch = false;
  let pointer = -1;
  const fingers = new Set<number>();
  let under: Hit | null = null;
  let drag: DragHandle | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** A held point in "Where to?": the route follows it until let go. */
  let picking = false;

  const geo = (p: XY): GeoPoint => toGeo(fromScreen(viewOf(map), p));
  const place = (p: XY): Place => ({ ...geo(p), name: "" });
  const hitAt = (p: XY, byFinger: boolean): Hit | null =>
    ui.view() === "route"
      ? hitPlan(viewOf(map), p, byFinger, { stops: planner.stops(), legs: planner.legs(), boatAt: planner.boatAt() })
      : null;
  /** Under way the start is the boat and stays with it. */
  const canGrab = (h: Hit | null): boolean =>
    !!h && h.kind !== "way" && !(h.kind === "stop" && h.index === 0 && planner.session().kind === "sailing");

  const cursor = (c: string) => {
    if (canvas.style.cursor !== c) canvas.style.cursor = c;
  };
  const restCursor = () => cursor(ui.view() === "search" || ui.byHand() ? "crosshair" : "default");

  // ── What a gesture does ────────────────────────────────────────────────────

  const addByHand = (p: XY) => {
    ui.select(null);
    planner.addStop(place(p), undefined, { quiet: true, mode: "straight" });
  };

  const tap = (p: XY) => {
    if (ui.view() === "search") return pickPlace(ctx, place(p));
    // The chart may have moved a few px under the press: look again.
    const h = hitAt(p, touch);
    if (h?.kind === "way") return planner.chooseWay(h.leg, h.way);
    if (h?.kind === "stop") return ui.select({ stop: h.id });
    if (h?.kind === "leg") return ui.select({ leg: h.leg, at: h.at });
    if (ui.byHand()) return addByHand(p);
    if (ui.selection() || ui.spot() || ui.at() !== null) ui.select(null);
  };

  const offer = (p: XY) => {
    const point = place(p);
    let now = { point } as { point: Place; depth?: string };
    ui.setByHand(false);
    ui.select(now);
    const tell = (more: { name?: string; depth?: string }) => {
      if (ui.selection() !== now) return;
      now = { point: more.name ? { ...now.point, name: more.name } : now.point, depth: more.depth ?? now.depth };
      // Not a new choice: the moment or spot looked at stays.
      ui.select(now);
    };
    void places.nameAt(point).then((name) => name && tell({ name }), () => {});
    void planner.depthAt(point).then(
      (d) => d !== null && tell({ depth: d === "land" ? "on land" : `${d.toFixed(1)} m deep` }),
      () => {},
    );
  };

  const hold = (p: XY) => {
    haptic(8);
    if (ui.view() === "search") {
      if (ui.searchFor().kind !== "to") return pickPlace(ctx, place(p));
      picking = true;
      return aim.to(geo(p), true);
    }
    if (ui.byHand()) return addByHand(p);
    if (planner.stops().length > 1) offer(p);
  };

  const grab = () => {
    const h = under;
    if (!h || h.kind === "way") return;
    batch(() => {
      ui.select(null);
      ui.setHot(null);
    });
    setOver(null);
    const g = geo(at);
    // Drawn from the plan as it is: before the engine hears of the drag.
    const pulled = h.kind === "leg" ? h.leg : null;
    const handle = planner.beginDrag(h.kind === "stop" ? { stop: h.id } : { leg: h.leg, at: h.at });
    drag = handle;
    live.grab({ id: handle.stopId, index: h.kind === "stop" ? h.index : h.leg + 1, at: g, pulled });
    cursor("grabbing");
    addEventListener("keydown", onKey, true);
    mute(true);
  };

  // The map and all who listen to it (the cursor's position, what is under it)
  // have nothing to do with the moves of a drag, and take longer than the drag.
  const still = (e: Event) => e.stopPropagation();
  const mute = (on: boolean) => {
    const f = on ? addEventListener : removeEventListener;
    f("mousemove", still, true);
    f("touchmove", still, true);
  };

  const drop = () => {
    const h = under;
    const home = h?.kind === "stop" && h.index === 0 && onBoat(viewOf(map), at, touch, planner.boatAt());
    const boat = planner.boatAt();
    const to: Place = home && boat ? { lng: boat.lng, lat: boat.lat, name: "Boat", boat: true } : place(at);
    drag?.end(to);
    drag = null;
    live.drop(to);
  };

  const stopAll = () => {
    if (drag) {
      drag.cancel();
      drag = null;
      live.cancel();
    }
    if (picking) aim.stop();
    picking = false;
  };

  const run = (effects: Effect[]) => {
    for (const e of effects) {
      if (e === "capture") map.dragPan.disable();
      else if (e === "release") {
        map.dragPan.enable();
        removeEventListener("keydown", onKey, true);
        mute(false);
        untrack(restCursor);
      } else if (e === "tap") tap(at);
      else if (e === "dragStart") grab();
      else if (e === "dragMove") {
        if (!drag) continue;
        const g = geo(at);
        drag.move(g);
        live.move(g);
      } else if (e === "dragEnd") drop();
      else if (e === "hold") hold(start);
      else if (e === "holdMove") {
        if (picking) aim.to(geo(at), true);
      } else if (e === "holdEnd") {
        if (!picking) continue;
        picking = false;
        const p = place(at);
        // Where the finger is, the chart shows already.
        camera.keep();
        aim.stop(true);
        pickPlace(ctx, p);
      } else stopAll();
    }
  };

  // ── Pointers ───────────────────────────────────────────────────────────────

  const local = (e: PointerEvent | MouseEvent): XY => ({ x: e.clientX - origin.left, y: e.clientY - origin.top });
  const measure = () => {
    const r = box.getBoundingClientRect();
    origin = { left: r.left, top: r.top };
  };
  const listen = (on: boolean) => {
    const f = on ? addEventListener : removeEventListener;
    f("pointermove", onMove as EventListener);
    f("pointerup", onUp as EventListener);
    f("pointercancel", onCancel as EventListener);
  };

  function onDown(e: PointerEvent): void {
    if (e.pointerType !== "mouse") fingers.add(e.pointerId);
    if (!planner.open() || e.target !== canvas) return;
    if (fingers.size > 1) {
      clearTimeout(timer);
      return run(press.cancel());
    }
    ui.setMenu(null);
    if (e.button !== 0) return;
    measure();
    at = start = local(e);
    touch = e.pointerType !== "mouse";
    pointer = e.pointerId;
    if (!touch) {
      setOver(null);
      if (ui.view() === "route") live.clear();
    }
    under = hitAt(at, touch);
    run(press.down(at, { grab: canGrab(under), touch, time: e.timeStamp }));
    listen(true);
    clearTimeout(timer);
    timer = setTimeout(() => run(press.held()), HOLD_MS);
  }
  function onMove(e: PointerEvent): void {
    if (e.pointerId !== pointer) return;
    at = local(e);
    run(press.move(at));
    if (press.state !== "pressed") clearTimeout(timer);
  }
  function onUp(e: PointerEvent): void {
    fingers.delete(e.pointerId);
    if (e.pointerId !== pointer) return;
    clearTimeout(timer);
    listen(false);
    pointer = -1;
    at = local(e);
    run(press.up(at, e.timeStamp));
  }
  function onCancel(e: PointerEvent): void {
    fingers.delete(e.pointerId);
    if (e.pointerId !== pointer) return;
    clearTimeout(timer);
    listen(false);
    pointer = -1;
    run(press.cancel());
    press.up(at, e.timeStamp);
  }
  /** A finger lifted over something else than the chart. */
  const onAnyUp = (e: PointerEvent) => fingers.delete(e.pointerId);
  function onKey(e: KeyboardEvent): void {
    if (e.key !== "Escape") return;
    e.preventDefault();
    e.stopImmediatePropagation();
    run(press.cancel());
  }

  // ── The mouse without a press ──────────────────────────────────────────────

  const sameHot = (a: ReturnType<typeof ui.hot>, b: ReturnType<typeof ui.hot>): boolean =>
    a?.stop === b?.stop && a?.leg === b?.leg && a?.way === b?.way;

  function onHover(e: PointerEvent): void {
    if (e.pointerType !== "mouse" || e.buttons || !planner.open() || press.state !== "idle") return;
    if (e.target !== canvas) return onLeave();
    const p = local(e);
    if (ui.view() === "search") return aim.to(geo(p), false);
    const h = hitAt(p, false);
    const hot =
      h?.kind === "stop" ? { stop: h.id } : h?.kind === "leg" ? { leg: h.leg } : h ? { leg: h.leg, way: h.way } : null;
    if (!sameHot(hot, ui.hot())) ui.setHot(hot);
    setOver(h?.kind === "leg" && !ui.selection() ? (planner.timeline()?.when(h.at) ?? null) : null);
    if (h) cursor(h.kind === "way" || !canGrab(h) ? "pointer" : "grab");
    else restCursor();
    const last = planner.stops().at(-1);
    if (ui.byHand() && !h && last) {
      const g = geo(p);
      live.band(last, g, `${nm1(rangeNm(last, g))}   ${padDeg(bearingDeg(last, g))}°`);
    } else live.clear();
  }
  function onEnter(): void {
    measure();
  }
  function onLeave(): void {
    if (press.state !== "idle") return;
    aim.stop();
    if (!planner.open()) return;
    if (ui.view() === "route") live.clear();
    ui.setHot(null);
    setOver(null);
  }

  let menuFor = 0;
  function onContext(e: MouseEvent): void {
    if (!planner.open() || e.target !== canvas) return;
    e.preventDefault();
    // A long touch on Android arrives here as well: that was the hold.
    const kind = (e as PointerEvent).pointerType;
    if (press.state !== "idle" || (kind && kind !== "mouse")) return;
    measure();
    const p = local(e);
    const h = hitAt(p, false);
    const target = place(p);
    const hit = h?.kind === "stop" ? { stop: h.id } : h?.kind === "leg" ? { leg: h.leg, at: h.at } : null;
    aim.stop();
    setOver(null);
    const seq = ++menuFor;
    ui.setMenu({ ...p, at: target, hit });
    void places.nameAt(target).then(
      (name) => {
        const m = ui.menu();
        if (name && m && m.at === target && seq === menuFor) ui.setMenu({ ...m, at: { ...target, name } });
      },
      () => {},
    );
  }
  const closeMenu = () => {
    if (untrack(ui.menu)) ui.setMenu(null);
  };

  box.addEventListener("pointerdown", onDown);
  box.addEventListener("pointermove", onHover);
  box.addEventListener("pointerenter", onEnter);
  box.addEventListener("pointerleave", onLeave);
  box.addEventListener("contextmenu", onContext);
  addEventListener("pointerup", onAnyUp);
  addEventListener("pointercancel", onAnyUp);
  map.on("movestart", closeMenu);
  // Taps are settled here; MapLibre's own click only must not ask "what is here?".
  const unbind = bindChartTap(() => planner.open());

  // Closed or gone elsewhere with a finger down: nothing half done stays.
  createEffect(() => {
    if (planner.open()) return;
    untrack(() => {
      clearTimeout(timer);
      run(press.cancel());
      live.clear();
      setOver(null);
    });
  });
  // After MapView, which sets the mode's own cursor on entering.
  createEffect(() => {
    if (!planner.open()) return;
    ui.view();
    if (!ui.byHand()) untrack(() => ui.view() === "route" && live.clear());
    queueMicrotask(() => untrack(() => planner.open() && press.state === "idle" && restCursor()));
  });

  onCleanup(() => {
    clearTimeout(timer);
    run(press.cancel());
    listen(false);
    box.removeEventListener("pointerdown", onDown);
    box.removeEventListener("pointermove", onHover);
    box.removeEventListener("pointerenter", onEnter);
    box.removeEventListener("pointerleave", onLeave);
    box.removeEventListener("contextmenu", onContext);
    removeEventListener("pointerup", onAnyUp);
    removeEventListener("pointercancel", onAnyUp);
    map.off("movestart", closeMenu);
    unbind();
  });
}
