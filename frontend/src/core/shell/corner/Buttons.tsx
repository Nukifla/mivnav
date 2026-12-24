// The buttons on the chart: zoom, Follow and Menu at the bottom right, and the
// scale while the chart is being zoomed. MOB, bottom left, is the feature's own
// (features/mob).

import LocateFixed from "lucide-solid/icons/locate-fixed";
import MenuIcon from "lucide-solid/icons/menu";
import Minus from "lucide-solid/icons/minus";
import Plus from "lucide-solid/icons/plus";
import { createEffect, createMemo, createSignal, on, onCleanup, onMount, Show, untrack, type Component } from "solid-js";
import { cover, rideCover, setChartRoom } from "../geometry";
import { createMotion, SPRING } from "../motion";
import type { ShellState } from "../state";
import { scaleOf } from "../../map/scaleLine";
import type { ChartControls } from "./controls";
import { besideMenu, EDGE, followStep, GAP, mobSize, SCALE_W, scalePlace, sizeOf, TOOL_H, zoomFits } from "./place";
import { ToolPill } from "./ToolPill";
import "./corner.css";

/** The scale stays this long after the last zoom. */
const SCALE_MS = 1500;

export const CornerButtons: Component<{ state: ShellState; chart: ChartControls }> = (p) => {
  const c = p.state.corner;
  const { ctx } = p.state;
  const f = p.chart.follow;
  let ride!: HTMLDivElement;
  let menuEl!: HTMLDivElement;
  let stepEl!: HTMLDivElement;
  let pillRide!: HTMLDivElement;
  let left!: HTMLDivElement;
  const phone = () => c.device() === "phone";
  const pc = () => c.device() === "pc";

  const step = createMemo(() =>
    followStep(c.device(), {
      free: c.free().h,
      menuOpen: c.menuOpen(),
      tool: c.tool().h > 0,
      toolRow: c.tool().h > TOOL_H + 4,
    }),
  );
  const steps = createMotion(untrack(step), SPRING.snap);
  createEffect(on(step, (v) => void steps.to(v), { defer: true }));
  onCleanup(() => steps.dispose());

  // Cards and sheets keep clear of what stands here.
  createEffect(() => {
    const low = Math.max(mobSize(c.device()), c.left().h, pc() ? 0 : c.tool().h);
    setChartRoom({
      top: ctx.topUsed() + mobSize(c.device()) + 2 * EDGE,
      bottom: EDGE + low + 8,
      right: EDGE + sizeOf(c.device()) + 8,
    });
  });
  onCleanup(() => setChartRoom(null));

  onMount(() => {
    // Follow is on the chart as long as there is any: only its own height counts.
    const one = EDGE + sizeOf(untrack(c.device));
    onCleanup(rideCover(ride, "bottom-right", one));
    onCleanup(rideCover(pillRide, "bottom-right", one));
    onCleanup(rideCover(left, "bottom-left", one));
    onCleanup(
      c.menu.track(menuEl, (v) => {
        const at = untrack(() => besideMenu(c.device(), { panelH: c.panel().h, bottom: cover().bottom, right: cover().right }));
        return { transform: `translate3d(${(at.x * v).toFixed(2)}px, ${(at.y * v).toFixed(2)}px, 0)` };
      }),
    );
    onCleanup(steps.track(stepEl, (v) => ({ transform: `translate3d(0, ${v.toFixed(2)}px, 0)` })));
    // Another size while the menu stands open: the same place in new px.
    createEffect(on([c.panel, cover, c.device], () => !c.menu.moving() && c.menu.set(c.menu.value()), { defer: true }));
  });

  // ── The scale ──
  const [zooming, setZooming] = createSignal(false);
  const [text, setText] = createSignal("");
  let line!: HTMLElement;
  createEffect(() => {
    const map = p.chart.map();
    if (!map) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const zoomed = (): void => {
      const s = scaleOf(map, SCALE_W);
      setText(s.text);
      line.style.transform = `scaleX(${(s.px / SCALE_W).toFixed(4)})`;
      setZooming(true);
      clearTimeout(timer);
      timer = setTimeout(() => setZooming(false), SCALE_MS);
    };
    map.on("zoom", zoomed);
    onCleanup(() => {
      map.off("zoom", zoomed);
      clearTimeout(timer);
    });
  });
  const scaleAt = createMemo(
    () =>
      scalePlace({
        free: c.free().w,
        left: { w: Math.max(c.left().w, mobSize(c.device())), h: c.left().h },
        right: pc() ? sizeOf("pc") : Math.max(c.tool().w, sizeOf(c.device())),
        mob: mobSize(c.device()),
      }),
    undefined,
    { equals: (a, b) => a.x === b.x && a.y === b.y },
  );

  const zoom = (by: 1 | -1) => (e: MouseEvent) => {
    const map = p.chart.map();
    if (by > 0) map?.zoomIn({}, { originalEvent: e });
    else map?.zoomOut({}, { originalEvent: e });
  };

  return (
    <>
      <div
        ref={left}
        class="cc cc-left"
        classList={{ "cc-under": phone() && c.menuOpen() }}
        style={{ left: 0, bottom: 0 }}
      >
        <div class="cc-scale" classList={{ "cc-on": zooming() }} style={{ left: `${scaleAt().x}px`, bottom: `${scaleAt().y}px` }}>
          <div class="cc-line" aria-hidden="true">
            <span>{text()}</span>
            <i ref={line} style={{ width: `${SCALE_W}px` }} />
          </div>
          {p.chart.badge()}
        </div>
      </div>
      <div ref={pillRide} class="cc cc-br" data-d={c.device()} data-corner>
        <Show when={!pc()}>
          <ToolPill corner={c} />
        </Show>
      </div>
      <div ref={ride} class="cc cc-br" data-d={c.device()} data-corner>
        <div ref={menuEl}>
          <div ref={stepEl} class="cc-col" style={{ gap: `${pc() ? 8 : GAP}px` }}>
            <Show when={zoomFits(c.device(), c.free().h)}>
              <div class="cc-zoom" role="group" aria-label="Zoom">
                <button type="button" aria-label="Zoom in" title="Zoom in (+)" onClick={zoom(1)}>
                  <Plus size={pc() ? 18 : 22} aria-hidden="true" />
                </button>
                <button type="button" aria-label="Zoom out" title="Zoom out (-)" onClick={zoom(-1)}>
                  <Minus size={pc() ? 18 : 22} aria-hidden="true" />
                </button>
              </div>
            </Show>
            <button
              type="button"
              class="cc-r cc-follow"
              classList={{ "cc-blue": f.active(), "cc-hold": f.holding() && f.active(), "cc-gone": c.away() }}
              aria-label="Follow boat"
              aria-pressed={f.active()}
              disabled={!f.hasFix()}
              title={f.title()}
              onContextMenu={(e) => e.preventDefault()}
              {...f.press}
            >
              <s style={{ "--h": `${Math.round(f.progress() * 360)}deg` }} aria-hidden="true" />
              <u aria-hidden="true">Hold to stop</u>
              <LocateFixed size={pc() ? 19 : 22} aria-hidden="true" />
            </button>
            <Show when={!pc()}>
              <button
                type="button"
                class="cc-r cc-menu"
                classList={{ "cc-gone": c.menuOpen() || c.tool().h > 0 || step() > 0 }}
                data-menu-button
                aria-label="Menu"
                aria-haspopup="dialog"
                aria-expanded={c.menuOpen()}
                onClick={() => c.toggleMenu()}
              >
                <MenuIcon size={22} aria-hidden="true" />
              </button>
            </Show>
          </div>
        </div>
      </div>
    </>
  );
};
