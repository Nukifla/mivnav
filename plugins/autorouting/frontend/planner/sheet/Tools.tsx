// Under the timetable: along the way, speed and boat, and what to do with the
// whole route.

import Swap from "lucide-solid/icons/arrow-up-down";
import Check from "lucide-solid/icons/check";
import Plus from "lucide-solid/icons/plus";
import Spline from "lucide-solid/icons/spline";
import Star from "lucide-solid/icons/star";
import { createEffect, on, Show, type JSX } from "solid-js";
import { openSearch } from "../parts/pick";
import { WaySlider } from "../parts/WaySlider";
import { Fold, IconButton, Stepper } from "./bits";
import type { SheetModel } from "./model";
import { depthText } from "./text";

const SPEED = { step: 0.5, least: 0.5, most: 40 };
const WATER = { least: 0.6, most: 8 };
const MAST = { least: 4, most: 60 };

const clamp = (v: number, r: { least: number; most: number }): number => Math.min(r.most, Math.max(r.least, v));
const toBottom = (el: HTMLElement): void => void requestAnimationFrame(() => el.scrollIntoView({ block: "nearest" }));

function Settings(p: { m: SheetModel }): JSX.Element {
  const m = p.m;
  const { planner, ui } = m;
  return (
    <>
      <div class="ps-set">
        <Stepper
          label="Speed"
          name="Planned speed"
          value={m.speedKn().toFixed(1)}
          unit="kn"
          step={(by) => planner.setSpeed(clamp((Math.round(planner.speedKn() / SPEED.step) + by) * SPEED.step, SPEED))}
        />
        <button type="button" class="ps-cell ps-lab" aria-expanded={m.box() === "boat"} onClick={() => m.toggleBox("boat")}>
          <b>
            {depthText(m.needs().needM)}
            <small>m</small>
          </b>
          <span>
            Boat needs
            <Fold up={m.box() === "boat"} size={13} />
          </span>
        </button>
        {/* Keeps its place while it is not known yet. */}
        <button
          type="button"
          class="ps-cell ps-lab"
          classList={{ unknown: !m.least() || !!m.problem() }}
          aria-pressed={!!m.least() && ui.spot()?.at === m.least()!.at}
          title="Show where"
          onClick={() => {
            const l = m.least();
            if (l) ui.setSpot(ui.spot()?.at === l.at ? null : { at: l.at, text: `${depthText(l.m)} m` });
          }}
        >
          <b>
            {depthText(m.least()?.m ?? 0)}
            <small>m</small>
          </b>
          <span>Least depth</span>
        </button>
      </div>
      <Show when={m.box() === "boat"}>
        <div class="ps-box" ref={toBottom}>
          <Stepper
            label="Water it needs"
            value={m.needs().needM.toFixed(1)}
            unit="m"
            step={(by) => planner.setBoatNeeds({ needM: clamp((Math.round(planner.boatNeeds().needM * 10) + by) / 10, WATER) })}
          />
          <Stepper
            label="Mast height"
            value={`${m.needs().mastM}`}
            unit="m"
            step={(by) => planner.setBoatNeeds({ mastM: clamp(Math.round(planner.boatNeeds().mastM) + by, MAST) })}
          />
        </div>
      </Show>
    </>
  );
}

function SaveBox(p: { m: SheetModel }): JSX.Element {
  let field!: HTMLInputElement;
  return (
    <form
      class="ps-save"
      ref={(el) => {
        toBottom(el);
        requestAnimationFrame(() => {
          if (!p.m.pc()) return;
          field.focus({ preventScroll: true });
          field.select();
        });
      }}
      onSubmit={(e) => {
        e.preventDefault();
        void p.m.save(field.value);
      }}
    >
      <input ref={field} class="ps-in" type="text" aria-label="Name" autocomplete="off" spellcheck={false} enterkeyhint="done" value={p.m.defaultName()} />
      <button type="submit" class="ps-btn ink">
        Save
      </button>
    </form>
  );
}

export function Tools(p: { m: SheetModel }): JSX.Element {
  const m = p.m;
  // A saved plan needs no box; a changed one gets a fresh name.
  createEffect(on(m.saved, (s) => s && m.box() === "save" && m.setBox(null), { defer: true }));
  return (
    <Show when={m.planned()}>
      <Show when={!m.problem()}>
        <div class="ps-way">
          <WaySlider ctx={m.ctx} />
        </div>
      </Show>
      <Settings m={m} />
      <div class="ps-tools">
        <button type="button" onClick={() => openSearch(m.ctx, { kind: "add" })}>
          <Plus size={17} />
          Add a stop
        </button>
        <button type="button" aria-pressed={m.byHand()} title={`${m.pc() ? "Click" : "Tap"} straight legs on the chart${m.pc() ? " (H)" : ""}`} onClick={() => m.hand()}>
          <Spline size={17} />
          By hand
        </button>
        <span class="gap" />
        <Show when={!m.sailing()}>
          <IconButton
            label="Swap From and To"
            onClick={() => {
              m.ui.select(null);
              m.planner.reverse();
            }}
          >
            <Swap size={18} />
          </IconButton>
        </Show>
        <IconButton label={m.saved() ? "Saved" : "Save this route"} pressed={m.box() === "save"} onClick={() => !m.saved() && m.toggleBox("save")}>
          <Show when={m.saved()} fallback={<Star size={18} />}>
            <Check size={18} />
          </Show>
        </IconButton>
      </div>
      <Show when={m.box() === "save"}>
        <SaveBox m={m} />
      </Show>
    </Show>
  );
}
