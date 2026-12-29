// The weather view's surface: the time slider, the reading at a tapped place,
// the areas, and the panel for adding one.

import { createSignal, For, Show, type Accessor, type Component } from "solid-js";
import CloudSun from "lucide-solid/icons/cloud-sun";
import Download from "lucide-solid/icons/download";
import LoaderCircle from "lucide-solid/icons/loader-circle";
import Pencil from "lucide-solid/icons/pencil";
import Plus from "lucide-solid/icons/plus";
import Trash2 from "lucide-solid/icons/trash-2";
import X from "lucide-solid/icons/x";
import Sheet, { SHEET_Z } from "../../core/chrome/Sheet";
import { isCompact } from "../../core/media";
import { Toggle } from "../../core/ui/Controls";
import { Segmented } from "../../core/ui/SegmentedControl";
import { buttonClass } from "../../core/ui/Button";
import { formatWindSpeed, type WindUnit } from "./units";
import WindVane from "./WindVane";
import type { Area, Detail, Extra } from "./api";
import { fieldById, stepColor, strokeOf } from "./fields";
import type { ForecastModel } from "./model";
import { readingOf } from "./reading";
import TimeSlider, { momentLabel } from "./TimeSlider";

export interface ForecastSheetProps {
  model: ForecastModel;
  active: Accessor<boolean>;
  unit: Accessor<WindUnit>;
  toggleUnit: () => void;
  dark: Accessor<boolean>;
  keep: Accessor<boolean>;
  setKeep: (on: boolean) => void;
  /** The device asked for less motion, so nothing moves. */
  still: Accessor<boolean>;
  move: () => void;
  /** Why this device can't draw the animation, or "". */
  failure: Accessor<string>;
}

/** What the card takes of the left of the chart on a wide screen, px. */
export const CARD_WIDTH = 398;
const DESKTOP_CLASS =
  "left-3.5 top-3.5 w-96 max-h-[calc(100%-120px)] overflow-y-auto border border-line";

export const megabytes = (bytes: number): string =>
  bytes < 95_000 ? "under 0.1 MB" : `${(bytes / 1e6).toFixed(bytes < 9.95e6 ? 1 : 0)} MB`;

/** How old a run is: "6 h ago", "2 days ago". */
export function ageLabel(run: string, now: number): string {
  const hours = Math.max(0, (now - Date.parse(run)) / 3_600_000);
  if (hours < 1.5) return "1 h ago";
  return hours < 48 ? `${Math.round(hours)} h ago` : `${Math.round(hours / 24)} days ago`;
}

const iconButton =
  "grid size-9 flex-none place-items-center rounded-md text-fg-2 hover:bg-chrome-2 focus-ring pointer-coarse:size-11";

const Header: Component<ForecastSheetProps> = (props) => (
  <div class="flex items-center justify-between gap-2">
    <span class="flex min-w-0 items-center gap-2 font-semibold">
      <CloudSun size={18} class="flex-none" />
      <span class="truncate tabular-nums">
        {props.model.range() ? momentLabel(props.model.time()) : "Weather"}
      </span>
      <Show when={props.model.loading()}>
        <LoaderCircle size={15} class="flex-none animate-spin text-fg-2" aria-label="Loading the forecast" />
      </Show>
    </span>
    <button type="button" class={iconButton} aria-label="Close weather" onClick={() => props.model.exit()}>
      <X size={18} />
    </button>
  </div>
);

const AddButton: Component<{ model: ForecastModel; primary?: boolean }> = (props) => (
  <button
    type="button"
    class={buttonClass({
      variant: props.primary ? "primary" : "secondary",
      size: "lg",
      class: "mt-1 flex w-full items-center justify-center gap-2",
    })}
    onClick={() => props.model.startAdding()}
  >
    <Plus size={16} /> Add an area
  </button>
);

/** Why there is no wind on the chart, in the sailor's words. */
const Nothing: Component<{ model: ForecastModel }> = (props) => {
  const text = () => {
    const m = props.model;
    if (m.loading()) return "Loading the forecast…";
    if (m.offline() && m.areas().length === 0) return "The server does not answer.";
    if (m.areas().length === 0) return "No forecast yet. Add the area you sail in.";
    if (m.forecast()) return "This forecast is out of date. Download it again.";
    if (m.areas().some((a) => a.forecast)) return "No forecast for this part of the map.";
    return "The forecast is not downloaded yet.";
  };
  return (
    <>
      <p class="py-2 text-sm text-fg-2">{text()}</p>
      <Show when={!props.model.offline() && props.model.areas().length === 0}>
        <AddButton model={props.model} primary />
      </Show>
    </>
  );
};

const hint = () =>
  isCompact() ? "Tap the chart to read the forecast there." : "Point at the chart to read the forecast there.";

const Reading: Component<ForecastSheetProps> = (props) => {
  const reading = () => {
    const p = props.model.point();
    return p && readingOf(p, props.model.field(), props.unit());
  };
  return (
    // One height, so nothing jumps as the place changes.
    <div class="flex min-h-14 flex-col justify-center">
      <Show when={props.model.at()} fallback={<p class="text-sm text-fg-3">{hint()}</p>}>
        <Show when={reading()} fallback={<p class="text-sm text-fg-3">No forecast there.</p>}>
          {(r) => (
            <button
              type="button"
              class="flex items-center gap-3 text-left focus-ring"
              title="Tap to switch m/s ⇄ kn"
              onClick={props.toggleUnit}
            >
              <Show when={r().toward !== null}>
                {/* Along with the wind or the waves, like the streaks on the chart. */}
                <WindVane bearing={r().toward!} animate={false} class="size-11 flex-none text-accent" />
              </Show>
              <span class="min-w-0">
                <span class="block text-2xl font-semibold leading-tight tabular-nums">{r().value ?? "—"}</span>
                <span class="block text-sm text-fg-2 tabular-nums">{r().note}</span>
              </span>
              <Show when={r().side}>
                {(s) => (
                  <span class="ml-auto flex-none text-right text-sm text-fg-2 tabular-nums">
                    <span class="block text-lg font-semibold text-fg">{s().value}</span>
                    {s().note}
                  </span>
                )}
              </Show>
            </button>
          )}
        </Show>
      </Show>
    </div>
  );
};

const chip = (on: boolean): string =>
  `rounded-full border px-3 py-1 text-sm focus-ring pointer-coarse:py-2 disabled:opacity-40 ${
    on ? "border-accent bg-accent font-medium text-accent-fg" : "border-line bg-chrome text-fg hover:bg-chrome-2"
  }`;

/** Pressure has lines and no colours; how far apart depends on the area. */
const linesNote = (m: ForecastModel): string => {
  const g = m.forecast()?.grid;
  const every = g && m.field().lines?.((g.ny - 1) * g.dlat).every;
  return every ? `A line every ${every} ${m.field().unit("ms")}. H is a high, L a low.` : "";
};

/** Why nothing moves where something should. */
const NotMoving: Component<ForecastSheetProps> = (props) => (
  <Show when={strokeOf(props.model.field()).share > 0}>
    <Show
      when={props.failure()}
      fallback={
        <Show when={props.still()}>
          <div class="flex items-center justify-between gap-2 text-sm text-fg-2">
            <span>This device asks for less motion, so nothing moves.</span>
            <button type="button" class={buttonClass({ class: "flex-none" })} onClick={() => props.move()}>
              Animate
            </button>
          </div>
        </Show>
      }
    >
      {(why) => <p class="text-sm text-fg-2">This device can't draw the animation: {why()}</p>}
    </Show>
  </Show>
);

/** What the chart is coloured by, and what the colours mean. */
const Shown: Component<ForecastSheetProps> = (props) => (
  <div class="flex flex-col gap-2">
    <NotMoving {...props} />
    <div class="flex flex-wrap gap-1.5" role="radiogroup" aria-label="Show on the chart">
      <For each={props.model.fields()}>
        {(f) => (
          <button
            type="button"
            role="radio"
            aria-checked={props.model.field().id === f.id}
            class={chip(props.model.field().id === f.id)}
            onClick={() => props.model.setField(f.id)}
          >
            {f.label}
          </button>
        )}
      </For>
    </div>
    <Show
      when={props.model.field().steps.some((s) => s.tint > 0)}
      fallback={<p class="text-xs text-fg-2">{linesNote(props.model)}</p>}
    >
      <div class="flex overflow-hidden rounded text-center text-[11px] font-medium tabular-nums" aria-label="Colours">
        <For each={props.model.field().steps}>
          {(s) => (
            <span class="flex-1 border-b-4 pb-0.5 text-fg-2" style={{ "border-color": stepColor(s, props.dark()) }}>
              {props.model.field().steps === fieldById("wind").steps
                ? formatWindSpeed(s.at, props.unit()).split(" ")[0]
                : s.at}
            </span>
          )}
        </For>
        <span class="flex-none self-start pl-1.5 text-fg-2">{props.model.field().unit(props.unit())}</span>
      </div>
      <Show when={props.model.field().note}>{(n) => <p class="text-xs text-fg-2">{n()}</p>}</Show>
    </Show>
  </div>
);

const EXTRAS: Record<Extra, string> = {
  waves: "Waves",
  rain: "Rain",
  visibility: "Visibility",
  temperature: "Temperature",
  pressure: "Pressure",
  currents: "Currents",
};

const AreaRow: Component<{ model: ForecastModel; area: Area }> = (props) => {
  const job = () => props.model.jobs().get(props.area.id);
  const [sure, setSure] = createSignal(false);
  const status = () => {
    if (job()?.baking) return `Downloading… ${Math.round((job()?.progress ?? 0) * 100)} %`;
    const f = props.area.forecast;
    const have = f ? `From ${ageLabel(f.run, Date.now())}` : "Not downloaded";
    return job()?.error ? `${have}. Last download failed: ${job()!.error}` : have;
  };
  return (
    <li class="flex items-center gap-1 border-t border-line py-1.5">
      <div class="min-w-0 flex-1">
        <div class="flex items-center gap-2">
          <span class="truncate font-medium">{props.area.name}</span>
          <span class="flex-none text-xs text-fg-2">
            {props.area.detail === "9km" ? "9 km" : "25 km"}
            {props.area.schedule === "ttl" ? "" : ", by hand"}
          </span>
        </div>
        <Show when={props.area.extras.length > 0}>
          <div class="text-xs text-fg-2">With {props.area.extras.map((e) => EXTRAS[e].toLowerCase()).join(", ")}</div>
        </Show>
        <div class="text-xs text-fg-2" classList={{ "text-notice!": !!job()?.error && !job()?.baking }}>
          {status()}
        </div>
      </div>
      <Show
        when={sure()}
        fallback={
          <>
            <button
              type="button"
              class={iconButton}
              disabled={job()?.baking}
              aria-label={`Download ${props.area.name} now`}
              onClick={() => void props.model.download(props.area.id)}
            >
              <Show when={job()?.baking} fallback={<Download size={17} />}>
                <LoaderCircle size={17} class="animate-spin" />
              </Show>
            </button>
            <button
              type="button"
              class={iconButton}
              disabled={job()?.baking}
              aria-label={`Change ${props.area.name}`}
              onClick={() => props.model.startChanging(props.area)}
            >
              <Pencil size={16} />
            </button>
            <button
              type="button"
              class={iconButton}
              disabled={job()?.baking}
              aria-label={`Delete ${props.area.name}`}
              onClick={() => setSure(true)}
            >
              <Trash2 size={17} />
            </button>
          </>
        }
      >
        <button type="button" class={buttonClass({ size: "md" })} onClick={() => setSure(false)}>
          Keep
        </button>
        <button
          type="button"
          class={buttonClass({ variant: "danger", size: "md" })}
          onClick={() => void props.model.remove(props.area.id)}
        >
          Delete
        </button>
      </Show>
    </li>
  );
};

const AddArea: Component<{ model: ForecastModel }> = (props) => {
  const m = () => props.model;
  const [busy, setBusy] = createSignal(false);
  const size = (d: Detail) => m().estimate()?.[d];
  const label = (d: Detail) => {
    const e = size(d);
    const name = d === "9km" ? "9 km" : "25 km";
    if (!e) return name;
    return e.bytes === null ? `${name}: too big` : `${name}: ${megabytes(e.bytes)}`;
  };
  /** ECMWF gives how far you can see at 9 km only. */
  const offered = (e: Extra) => e !== "visibility" || m().draft()!.detail === "9km";
  const has = (e: Extra) => offered(e) && m().draft()!.extras.includes(e);
  const toggle = (e: Extra) => {
    const now = m().draft()!.extras;
    m().editDraft({ extras: now.includes(e) ? now.filter((x) => x !== e) : [...now, e] });
  };
  const chosen = () => size(m().draft()!.detail);
  const save = async () => {
    setBusy(true);
    await m().saveDraft();
    setBusy(false);
  };
  return (
    <div class="flex flex-col gap-3">
      <div>
        <div class="font-semibold">{m().draft()!.area ? "Change the area" : "Add an area"}</div>
        <Show when={!m().draft()!.area}>
          <p class="text-sm text-fg-2">Move and zoom the map until the area fits in the frame.</p>
        </Show>
      </div>
      <input
        class="w-full rounded border border-line bg-chrome px-3 py-2 focus-ring"
        aria-label="Name of the area"
        maxlength={40}
        value={m().draft()!.name}
        onInput={(e) => m().editDraft({ name: e.currentTarget.value })}
      />
      <Segmented<Detail>
        label="Detail and size of each download"
        labelClass="sr-only"
        value={m().draft()!.detail}
        onChange={(detail) => m().editDraft({ detail })}
        options={[
          { value: "9km", label: label("9km") },
          { value: "25km", label: label("25km") },
        ]}
      />
      <div>
        <p class="mb-1.5 text-sm text-fg-2">Wind and gusts, and also:</p>
        <div class="flex flex-wrap gap-1.5">
          <For each={Object.keys(EXTRAS) as Extra[]}>
            {(e) => (
              <button
                type="button"
                class={chip(has(e))}
                aria-pressed={has(e)}
                disabled={!offered(e)}
                title={!offered(e) ? "Only at 9 km" : e === "currents" ? "With the tides; for planning routes" : undefined}
                onClick={() => toggle(e)}
              >
                {EXTRAS[e]}
              </button>
            )}
          </For>
        </div>
      </div>
      <Toggle
        label="Download new forecasts by itself"
        hint="ECMWF makes a new one every 6 hours."
        checked={m().draft()!.auto}
        onChange={(auto) => m().editDraft({ auto })}
      />
      <Show when={chosen()?.error}>{(e) => <p class="text-sm text-notice">{e()}</p>}</Show>
      <Show when={m().problem()}>{(p) => <p class="text-sm text-notice">{p()}</p>}</Show>
      <div class="flex gap-2">
        <button type="button" class={buttonClass({ size: "lg", class: "flex-1" })} onClick={() => m().cancelAdding()}>
          Cancel
        </button>
        <button
          type="button"
          class={buttonClass({ variant: "primary", size: "lg", class: "flex-1" })}
          disabled={busy() || !m().frame() || !!chosen()?.error}
          onClick={() => void save()}
        >
          Download
        </button>
      </div>
    </div>
  );
};

const Details: Component<ForecastSheetProps> = (props) => (
  <div class="flex flex-col gap-3">
    <Show when={props.model.problem()}>{(p) => <p class="text-sm text-notice">{p()}</p>}</Show>
    <div>
      <ul>
        <For each={props.model.areas()}>{(a) => <AreaRow model={props.model} area={a} />}</For>
      </ul>
      <Show when={props.model.areas().length > 0}>
        <AddButton model={props.model} />
      </Show>
    </div>
    <Toggle label="Keep it on the chart when closed" checked={props.keep()} onChange={props.setKeep} />
    <Show when={props.model.shown()?.forecast}>
      {(f) => (
        <p class="text-xs text-fg-3">
          {f().model}, {ageLabel(f().run, Date.now())}. Data: {f().attribution}.
        </p>
      )}
    </Show>
  </div>
);

const Top: Component<ForecastSheetProps> = (props) => (
  <>
    <Header {...props} />
    <Show when={props.model.range()} fallback={<Nothing model={props.model} />}>
      <TimeSlider model={props.model} />
      <Reading {...props} />
      <Shown {...props} />
    </Show>
  </>
);

const ForecastSheet: Component<ForecastSheetProps> = (props) => {
  const Main: Component = () => (
    <Show when={props.model.draft()} fallback={<Top {...props} />}>
      <AddArea model={props.model} />
    </Show>
  );
  return (
    // The app lays its chrome over the chart in a box that lets taps through.
    <div class="pointer-events-auto contents">
      <Sheet
        open={props.active() && props.model.settled()}
        onOpenChange={(o) => {
          if (!o) props.model.exit();
        }}
        title="Weather"
        dismissable={!props.model.draft()}
        z={SHEET_Z.mode}
        peek={() => (
          <div class="px-4 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
            <Main />
          </div>
        )}
        desktop={{ kind: "floating-card", class: DESKTOP_CLASS }}
      >
        <div class="flex flex-col gap-3">
          {/* On a phone this is the part that is always in sight (`peek`). */}
          <Show when={!isCompact()}>
            <Main />
          </Show>
          <Show when={!props.model.draft()}>
            <Details {...props} />
          </Show>
        </div>
      </Sheet>
    </div>
  );
};

export default ForecastSheet;
