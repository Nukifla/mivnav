// Where to, the numbers, Go.

import Redo from "lucide-solid/icons/redo-2";
import Undo from "lucide-solid/icons/undo-2";
import X from "lucide-solid/icons/x";
import { createMemo, Show, type JSX } from "solid-js";
import { clock } from "../parts/format";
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

/** Instead of numbers: why there is no way, or what to do. */
export function Message(p: { m: SheetModel }): JSX.Element {
  const m = p.m;
  const first = () => m.stops()[0];
  return (
    <Show
      when={m.problem()}
      fallback={
        <div class="ps-msg">
          <b>{m.pc() ? "Click" : "Tap"} the chart, point by point</b>
          <span>Straight legs from {!first() || first()!.boat ? "the boat" : placeName(first()!)}</span>
        </div>
      }
    >
      {(bad) => (
        <div class="ps-msg" role="status">
          <b>{bad().noWay.title}</b>
          <span>{noWayText(bad().noWay, m.needs().needM)}</span>
        </div>
      )}
    </Show>
  );
}

/** Where to, and behind it the list of stops. */
export function Title(p: { m: SheetModel }): JSX.Element {
  const m = p.m;
  return (
    <div class="ps-top">
      <CloseButton m={m} />
      <button
        type="button"
        class="ps-title"
        aria-expanded={m.planned() ? m.open() : undefined}
        aria-label={`${m.title()}, ${m.open() ? "close" : "open"} the list of stops`}
        onClick={() => m.toggle()}
      >
        <b>{m.title()}</b>
        <Show when={m.planned()}>
          <Fold up={m.open()} size={16} />
        </Show>
      </button>
      <Show when={m.phone() && m.moving()}>
        <div class="ps-own">
          <Cell label="Speed" of={kn(m.own.speed())} />
          <Cell label="Depth" of={metres(m.own.depth())} />
        </div>
      </Show>
      <UndoButton m={m} />
      <Show when={m.canRedo()}>
        <IconButton label="Redo" hint="Ctrl Shift Z" onClick={() => m.planner.redo()}>
          <Redo size={icon(m)} />
        </IconButton>
      </Show>
    </div>
  );
}
