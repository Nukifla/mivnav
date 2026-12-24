// The part that always shows: where to, the numbers, Go.

import ChevronRight from "lucide-solid/icons/chevron-right";
import Redo from "lucide-solid/icons/redo-2";
import Undo from "lucide-solid/icons/undo-2";
import X from "lucide-solid/icons/x";
import { createMemo, Show, type JSX } from "solid-js";
import { clock } from "../parts/format";
import { Strip } from "./Actions";
import { Cell, Fold, IconButton } from "./bits";
import { kn, metres, type SheetModel } from "./model";
import { arrivalWord, nmFigure, noWayText, placeName, timeFigure } from "./text";

const icon = (m: SheetModel): number => (m.pc() ? 18 : 21);

export function CloseButton(p: { m: SheetModel }): JSX.Element {
  return (
    <Show
      when={p.m.phone() || !p.m.sailing()}
      fallback={
        <button type="button" class="ps-txt" onClick={() => p.m.leave()}>
          Cancel
        </button>
      }
    >
      <IconButton label={p.m.sailing() ? "Cancel" : "Close"} hint="Esc" onClick={() => p.m.leave()}>
        <X size={icon(p.m)} />
      </IconButton>
    </Show>
  );
}

export function UndoButton(p: { m: SheetModel }): JSX.Element {
  return (
    <Show when={p.m.canUndo()}>
      <IconButton label="Undo" hint="Ctrl Z" onClick={() => p.m.planner.undo()}>
        <Undo size={icon(p.m)} />
      </IconButton>
    </Show>
  );
}

export function Cells(p: { m: SheetModel }): JSX.Element {
  const m = p.m;
  const end = (): number => m.stops().length - 1;
  const eta = (): number => m.summary()?.etaMs ?? 0;
  const dark = createMemo(() => m.darkAt(end()));
  return (
    <>
      <Cell label="Distance" of={nmFigure(m.summary()?.nm ?? 0)} />
      <Cell label="Time" of={timeFigure(m.summary()?.secs ?? 0)} />
      <Cell label={arrivalWord(m.days(eta()), dark())} of={[[clock(eta()), ""]]} dark={dark()} />
    </>
  );
}

/** Go, or Done under way; Save leads when the route does not start here. */
export function GoButtons(p: { m: SheetModel; main?: boolean }): JSX.Element {
  const m = p.m;
  return (
    <Show when={m.planned() && !m.problem()}>
      <div class="ps-gos" classList={{ away: m.away() }}>
        <Show when={m.away()}>
          <button type="button" class="ps-btn ps-go ink" onClick={() => void m.save()}>
            {m.saved() ? "Saved" : "Save"}
          </button>
        </Show>
        <button
          type="button"
          class="ps-btn ps-go"
          classList={{ go: !m.away(), wait: m.planner.going() }}
          aria-busy={m.planner.going()}
          data-planner-go={p.main ? "" : undefined}
          title={`${m.sailing() ? "Sail the changed route" : m.away() ? "Go to the start first, then this route" : "Follow this route"} (Enter)`}
          onClick={() => !m.planner.going() && void m.planner.go()}
        >
          {m.sailing() ? "Done" : "Go"}
        </button>
      </div>
    </Show>
  );
}

function Numbers(p: { m: SheetModel }): JSX.Element {
  const m = p.m;
  const first = () => m.stops()[0];
  return (
    <div class="ps-nums" classList={{ busy: m.busy() }}>
      <Show
        when={m.problem()}
        fallback={
          <Show
            when={m.planned()}
            fallback={
              <div class="ps-msg">
                <b>{m.pc() ? "Click" : "Tap"} the chart, point by point</b>
                <span>Straight legs from {!first() || first()!.boat ? "the boat" : placeName(first()!)}</span>
              </div>
            }
          >
            <div class="ps-cells">
              <Cells m={m} />
            </div>
          </Show>
        }
      >
        {(bad) => (
          <div class="ps-msg" role="status">
            <b>{bad().noWay.title}</b>
            <span>{noWayText(bad().noWay, m.needs().needM)}</span>
          </div>
        )}
      </Show>
      <GoButtons m={m} main />
    </div>
  );
}

export function Head(p: { m: SheetModel }): JSX.Element {
  const m = p.m;
  return (
    <>
      <div class="ps-top">
        <Show when={!m.phone()}>
          <CloseButton m={m} />
        </Show>
        <button
          type="button"
          class="ps-title"
          aria-expanded={m.planned() ? m.open() : undefined}
          aria-label={`${m.title()}, ${m.open() ? "close" : "open"} the timetable`}
          onClick={() => m.toggle()}
        >
          <b>{m.title()}</b>
          <Show when={m.planned()}>
            <Show when={m.tablet()} fallback={<Fold up={m.pc() === m.open()} size={16} />}>
              <ChevronRight size={16} />
            </Show>
          </Show>
        </button>
        <Show when={m.phone() && m.moving()}>
          <div class="ps-own">
            <Cell label="Speed" of={kn(m.own.speed())} />
            <Cell label="Depth" of={metres(m.own.depth())} />
          </div>
        </Show>
        <UndoButton m={m} />
        <Show when={m.pc() && m.canRedo()}>
          <IconButton label="Redo" hint="Ctrl Shift Z" onClick={() => m.planner.redo()}>
            <Redo size={18} />
          </IconButton>
        </Show>
        {/* A phone's thumb is on the right. */}
        <Show when={m.phone()}>
          <CloseButton m={m} />
        </Show>
      </div>
      <Numbers m={m} />
      <Show when={m.offline() && !m.problem() && !m.open()}>
        <p class="ps-note" role="status">
          Not checked: no answer from the router
        </p>
      </Show>
      <Strip m={m} />
    </>
  );
}

/** A tablet's bar: the same, as a narrow column. */
export function Slim(p: { m: SheetModel }): JSX.Element {
  const m = p.m;
  return (
    <>
      <CloseButton m={m} />
      <button type="button" class="ps-col" classList={{ busy: m.busy() }} aria-label="Open the timetable" onClick={() => m.toggle()}>
        <Show when={m.problem()} fallback={<Show when={m.planned()}><Cells m={m} /></Show>}>
          {(bad) => (
            <div class="ps-msg">
              <b>{bad().noWay.title}</b>
            </div>
          )}
        </Show>
        <Show when={m.moving()}>
          <Cell small label="Speed" of={kn(m.own.speed())} />
          <Cell small label="Depth" of={metres(m.own.depth())} />
        </Show>
      </button>
      <UndoButton m={m} />
      <GoButtons m={m} />
    </>
  );
}

/** At the foot of a tablet's panel: what the dashboard would show. */
export function OwnRow(p: { m: SheetModel }): JSX.Element {
  const own = p.m.own;
  return (
    <div class="ps-own2">
      <Cell label="Speed" of={kn(own.speed())} />
      <Cell label="Depth" of={metres(own.depth())} />
      <Cell label="Wind" of={kn(own.wind())} />
      <Cell label="Course" of={[[own.course(), ""]]} />
    </div>
  );
}
