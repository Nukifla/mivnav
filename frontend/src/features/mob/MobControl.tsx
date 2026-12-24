// The MOB button, on screen in every mode, never suppressed by a solo mode.
// Only a phone's open dashboard, which hides the chart, puts it away (user,
// 2026-12-24). A tap arms, a second one within `ARM_MS` raises. While a
// MOB is up the button stays and shows how long ago; a tap brings boat and
// mark into view, it never clears.
//
// Range, Steer and Clear are the alarm bar's in the new dashboard. The old one
// has no bars, so there they stand on a card over the button.

import LifeBuoy from "lucide-solid/icons/life-buoy";
import Navigation2 from "lucide-solid/icons/navigation-2";
import { createEffect, onCleanup, onMount, Show, untrack, type Component } from "solid-js";
import { useBackDismiss } from "../../core/chrome/backStack";
import { formatRange, padDeg } from "../../core/format";
import { mobLift, pushDown } from "../../core/shell/corner/place";
import type { Corner } from "../../core/shell/corner/state";
import { cover, rideCover } from "../../core/shell/geometry";
import { ARM_MS, elapsedS, formatElapsed, markPoint } from "./model";
import type { MobModel } from "./index";
import "./mob.css";

/** How far above the map pane's foot a bottom-centred card must sit to clear
 * the MOB button in the old dashboard — `bottom-16` (64px) + its size + 8px
 * air. In the new one `chartRoom` (core/shell/geometry.ts) says it. */
export const mobClearBottom = (pointerCoarse: boolean): number => 64 + (pointerCoarse ? 50 : 40) + 8;

const MobControl: Component<{
  model: MobModel;
  /** The new dashboard's corner buttons; absent in the old one. */
  corner?: Corner;
  /** `ChromeConfig.pointerCoarse`. */
  coarse: boolean;
}> = (props) => {
  const m = props.model;
  useBackDismiss(m.armed, m.disarm);
  useBackDismiss(m.clearAsked, m.forgetClear);

  const fine = () => (props.corner ? props.corner.device() === "pc" : !props.coarse);
  /** Under an alarm that takes the room above it. */
  const push = () => {
    const c = props.corner;
    return c?.device() === "phone" && !c.menuOpen() ? pushDown(c.left().h, c.free().h) : 0;
  };

  return (
    // Bottom-left: the top is the alarms' (nothing may cover them), the right
    // edge the chart's own buttons'.
    // `data-keep-clear`: a sheet that rests off the floor rests above this too
    // (Sheet.tsx measureKeepClearInset).
    <div
      ref={(el) =>
        onMount(() => createEffect(() => onCleanup(rideCover(el, "bottom-left", props.corner ? 62 : undefined))))
      }
      class="mob pointer-events-none absolute pl-[env(safe-area-inset-left)]"
      classList={{
        "mob-fine": fine(),
        "bottom-16 left-2.5 z-30": !props.corner,
        // Over every sheet, under the alarms.
        "bottom-0 left-0 z-[41] pb-[env(safe-area-inset-bottom)]": !!props.corner,
      }}
    >
      <div
        ref={(el) =>
          createEffect(() => {
            const c = props.corner;
            if (!c) return;
            onCleanup(
              c.menu.track(el, (v) => ({
                transform: `translate3d(0, ${(v * untrack(() => mobLift(c.device(), c.panel().h, cover().bottom))).toFixed(2)}px, 0)`,
              })),
            );
          })
        }
        classList={{ "pl-3 pb-3": !!props.corner }}
      >
        <div
          ref={(el) => {
            onMount(() => {
              const ro = new ResizeObserver(() => props.corner?.setLeft({ w: el.offsetWidth, h: el.offsetHeight }));
              ro.observe(el);
              onCleanup(() => ro.disconnect());
            });
          }}
          class="mob-block"
          style={{ transform: `translateY(${push()}px)` }}
          data-keep-clear
          data-corner
        >
          <button
            type="button"
            class="mob-btn"
            classList={{ "mob-up": !!m.mark(), "mob-away": props.corner?.away() ?? false }}
            aria-label={
              m.mark() ? "Show MOB" : m.armed() ? "Man overboard, tap again" : "Man overboard (tap twice, or press O twice)"
            }
            title={m.mark() ? "Show MOB (O)" : "Man overboard (O O)"}
            onClick={() => m.press()}
          >
            <LifeBuoy aria-hidden="true" />
            <Show when={m.mark()}>
              {(mark) => {
                const t = () => formatElapsed(elapsedS(mark().at, m.now()));
                return <b classList={{ "mob-long": t().length > 5 }}>{t()}</b>;
              }}
            </Show>
            <Show when={m.armed() && !m.mark()}>
              <i class="mob-ring" aria-hidden="true" />
              <span class="mob-again" style={{ "--mob-ms": `${ARM_MS}ms` }}>
                Tap again
                <i aria-hidden="true" />
              </span>
            </Show>
          </button>
          <Show when={!props.corner && m.mark()}>
            {(mark) => {
              const range = () => {
                const f = m.fix();
                return f ? { ...formatRange(f.rangeNm), deg: f.bearingDeg } : null;
              };
              return (
                <div class="mob-card" role="group" aria-label="Man overboard">
                  <Show
                    when={range()}
                    fallback={<div class="mob-where mob-note">{markPoint(mark()) ? "No GPS" : "No position"}</div>}
                  >
                    {(r) => (
                      <div class="mob-where">
                        <Navigation2 fill="currentColor" style={{ transform: `rotate(${Math.round(r().deg)}deg)` }} aria-hidden="true" />
                        <b>
                          {r().value}
                          <small>{r().unit}</small>
                        </b>
                        <span>{padDeg(r().deg)}°</span>
                      </div>
                    )}
                  </Show>
                  <div role="status">
                    <Show when={m.unsent()}>
                      <div class="mob-note">Not on the server yet</div>
                    </Show>
                    <Show when={m.feedback()}>{(f) => <div class="mob-note">{f()}</div>}</Show>
                  </div>
                  <div class="mob-do">
                    <Show when={markPoint(mark()) && !m.unsent()}>
                      <button type="button" class="mob-steer" onClick={() => void m.navigate()}>
                        Steer to MOB
                      </button>
                    </Show>
                    <button type="button" class="mob-clear" classList={{ "mob-asked": m.clearAsked() }} onClick={() => m.pressClear()}>
                      {m.clearAsked() ? "Tap again" : "Clear"}
                    </button>
                  </div>
                </div>
              );
            }}
          </Show>
        </div>
      </div>
      <span class="sr-only" role="alert">
        {m.armed() ? "MOB, tap again" : ""}
      </span>
    </div>
  );
};

export default MobControl;
