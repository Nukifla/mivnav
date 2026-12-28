// What can be done with the leg, stop or held point that was tapped. Shut, the
// sheet offers it under the numbers; open, inside the row it belongs to.

import Trash from "lucide-solid/icons/trash-2";
import { createMemo, For, Match, Show, Switch, type JSX } from "solid-js";
import { clock, nm1 } from "../parts/format";
import { boatPlace, openSearch, takePoint } from "../parts/pick";
import type { PlanStop } from "../types";
import type { Selection } from "../ui";
import { IconButton, Stepper } from "./bits";
import type { SheetModel } from "./model";
import { hasChoice, placeName, reasonWord, stayFigure, worstReasons } from "./text";

const STAY_STEP_MIN = 15;
const STAY_MOST_MIN = 7 * 24 * 60;

/** Why a leg is marked as one to check. A tap shows where. */
function Reasons(p: { m: SheetModel; leg: number }): JSX.Element {
  const { ui } = p.m;
  const reasons = createMemo(() => worstReasons(p.m.legs()[p.leg]));
  return (
    <Show when={reasons().length > 0}>
      <div class="ps-why" role="group" aria-label="To check on the chart">
        <For each={reasons()}>
          {(r) => {
            const on = (): boolean => ui.spot()?.at === r.at;
            return (
              <button type="button" aria-pressed={on()} title="Show where" onClick={() => ui.setSpot(on() ? null : { at: r.at, text: reasonWord(r) })}>
                {reasonWord(r)}
              </button>
            );
          }}
        </For>
      </div>
    </Show>
  );
}

export function LegActions(p: { m: SheetModel; leg: number }): JSX.Element {
  const m = p.m;
  const { planner, ui } = m;
  const leg = () => m.legs()[p.leg];
  const at = () => {
    const s = m.selection();
    return s && "leg" in s && s.leg === p.leg ? s.at : undefined;
  };
  const choice = createMemo(() => hasChoice(leg()));
  const other = (): number => (leg()?.chosen === 0 ? 1 : 0);
  return (
    <>
    <Reasons m={m} leg={p.leg} />
    <div class="ps-acts" classList={{ wrap: !!at() && (choice() || !!leg()?.around) }}>
      <div class="ps-seg" role="group" aria-label="This leg">
        <button type="button" aria-pressed={leg()?.mode === "auto"} onClick={() => leg()?.mode !== "auto" && planner.setMode(p.leg, "auto")}>
          Automatic
        </button>
        <button type="button" aria-pressed={leg()?.mode === "straight"} onClick={() => leg()?.mode !== "straight" && planner.setMode(p.leg, "straight")}>
          Straight
        </button>
      </div>
      <Show when={at()}>
        {(spot) => (
          <button
            type="button"
            class="ps-btn"
            onClick={() => {
              // Read first: without the selection there is no leg here.
              const { lng, lat } = spot();
              const index = p.leg + 1;
              ui.select(null);
              planner.addStop({ lng, lat, name: "" }, index);
            }}
          >
            Add stop here
          </button>
        )}
      </Show>
      <Show when={leg()?.around}>
        <button type="button" class="ps-btn" onClick={() => planner.dropAround(p.leg)}>
          Don’t go round
        </button>
      </Show>
      <Show when={choice()}>
        <button
          type="button"
          class="ps-btn"
          onMouseEnter={() => m.pc() && ui.setHot({ leg: p.leg, way: other() })}
          onMouseLeave={() => ui.setHot(null)}
          onClick={() => {
            ui.setHot(null);
            planner.chooseWay(p.leg, other());
          }}
        >
          Other way
        </button>
      </Show>
    </div>
    </>
  );
}

export function StopActions(p: { m: SheetModel; stop: PlanStop; index: number }): JSX.Element {
  const m = p.m;
  const { planner, ui } = m;
  return (
    <Show
      when={p.index > 0}
      fallback={
        <Show when={!m.sailing()}>
          <div class="ps-acts">
            <button type="button" class="ps-btn" onClick={() => openSearch(m.ctx, { kind: "from" })}>
              Start elsewhere
            </button>
            <Show when={!p.stop.boat && planner.boatAt()}>
              <button
                type="button"
                class="ps-btn"
                onClick={() => {
                  const boat = boatPlace(m.ctx);
                  const { id } = p.stop;
                  ui.select(null);
                  if (boat) planner.updateStop(id, boat);
                }}
              >
                Start at the boat
              </button>
            </Show>
          </div>
        </Show>
      }
    >
      <div class="ps-acts">
        <Stepper
          label="Stay"
          value={stayFigure(p.stop.stayMin)[0]}
          unit={stayFigure(p.stop.stayMin)[1]}
          step={(by) => planner.setStay(p.stop.id, Math.max(0, Math.min(STAY_MOST_MIN, p.stop.stayMin + by * STAY_STEP_MIN)))}
        />
        <button type="button" class="ps-btn" onClick={() => m.searchStop(p.stop)}>
          Change
        </button>
        <Show when={m.stops().length > 2}>
          <IconButton
            class="card"
            label={`Remove ${placeName(p.stop)}`}
            hint="Del"
            onClick={() => {
              // Read first: shut, the sheet has no stop here once it is unselected.
              const { id } = p.stop;
              ui.select(null);
              planner.removeStop(id);
            }}
          >
            <Trash size={18} />
          </IconButton>
        </Show>
      </div>
    </Show>
  );
}

function PointActions(p: { m: SheetModel; sel: Extract<Selection, { point: unknown }> }): JSX.Element {
  const take = (how: "by" | "on" | "from" | "to") => () => takePoint(p.m.ctx, how, p.sel.point);
  return (
    <>
      <div class="ps-cap">
        <b>{placeName(p.sel.point)}</b>
        <span>{p.sel.depth ?? ""}</span>
      </div>
      <div class="ps-acts two">
        <button type="button" class="ps-btn" onClick={take("by")}>Stop here</button>
        <button type="button" class="ps-btn" onClick={take("on")}>Go on to here</button>
        <Show when={!p.m.sailing()}>
          <button type="button" class="ps-btn" onClick={take("from")}>Start here</button>
        </Show>
        <button type="button" class="ps-btn" onClick={take("to")}>Go here instead</button>
      </div>
    </>
  );
}

export function Strip(p: { m: SheetModel }): JSX.Element {
  const m = p.m;
  const point = createMemo(() => {
    const s = m.selection();
    return s && "point" in s ? s : null;
  });
  const leg = createMemo(() => {
    const s = m.selection();
    return !m.open() && s && "leg" in s && m.legs()[s.leg] ? s.leg : -1;
  });
  const stop = createMemo(() => {
    const s = m.selection();
    return !m.open() && s && "stop" in s ? m.stops().findIndex((q) => q.id === s.stop) : -1;
  });
  return (
    <Switch>
      <Match when={point()}>
        {(s) => (
          <div class="ps-strip">
            <PointActions m={m} sel={s()} />
          </div>
        )}
      </Match>
      <Match when={leg() >= 0}>
        <div class="ps-strip">
          <div class="ps-cap">
            <b>To {placeName(m.stops()[leg() + 1] ?? { name: "", lat: 0, lng: 0 })}</b>
            <span>{nm1(m.legs()[leg()]?.nm ?? 0)}</span>
            <span>{m.course(leg())}</span>
            <Show when={m.ui.at() !== null}>
              <span>here {clock(m.ui.at()!)}</span>
            </Show>
          </div>
          <LegActions m={m} leg={leg()} />
        </div>
      </Match>
      <Match when={stop() >= 0 && m.stops()[stop()]}>
        {(s) => (
          <div class="ps-strip">
            <div class="ps-cap">
              <b>{placeName(s())}</b>
              <span>{m.mark(stop()) ? clock(m.mark(stop())!.etaMs) : ""}</span>
            </div>
            <StopActions m={m} stop={s()} index={stop()} />
          </div>
        )}
      </Match>
      <Match when={m.problem()}>
        {(bad) => (
          <div class="ps-strip">
            <div class="ps-acts">
              <button type="button" class="ps-btn" onClick={() => m.planner.setMode(bad().leg, "straight")}>Go straight</button>
              <button
                type="button"
                class="ps-btn"
                onClick={() => {
                  const s = m.stops()[bad().leg + 1];
                  if (s) m.searchStop(s);
                }}
              >
                Elsewhere
              </button>
            </div>
          </div>
        )}
      </Match>
      <Match when={m.byHand() && m.planned()}>
        <div class="ps-strip">
          <div class="ps-acts mid">
            <div class="ps-cap">
              <b>{m.pc() ? "Click" : "Tap"} the next point</b>
            </div>
            <button type="button" class="ps-btn fit" onClick={() => m.hand()}>
              Finish
              <Show when={m.pc()}>
                <kbd>H</kbd>
              </Show>
            </button>
          </div>
        </div>
      </Match>
    </Switch>
  );
}
