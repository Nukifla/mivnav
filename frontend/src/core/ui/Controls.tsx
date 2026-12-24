import { Slider as KSlider } from "@kobalte/core/slider";
import { Switch } from "@kobalte/core/switch";
import { Show, type Component } from "solid-js";

// The settings surface's shared primitives: the form controls every generated
// and hand-authored setting is drawn with.

export const Toggle: Component<{
  label: string;
  checked: boolean;
  onChange: (value: boolean) => void;
  /** Greyed out when the setting it depends on is off — the callers already
   * AND the two, so an enabled-looking switch would do nothing. */
  disabled?: boolean;
  /** One line under the label, for a setting whose *label* cannot carry the
   * consequence. Opt-in, not on every switch — that would teach a sailor to
   * skip them all. */
  hint?: string;
}> = (props) => (
  <Switch
    checked={props.checked}
    onChange={props.onChange}
    disabled={props.disabled}
    class={`flex gap-2 data-[disabled]:opacity-40 ${props.hint ? "items-start" : "items-center"}`}
  >
    <Switch.Input />
    <Switch.Control
      class={`h-5 w-9 shrink-0 cursor-pointer rounded-full bg-line transition-colors data-[checked]:bg-accent active:brightness-90 data-[disabled]:cursor-not-allowed ${props.hint ? "mt-0.5" : ""}`}
    >
      {/* The hairline isn't decoration: at NIGHT the knob and unchecked
          track collapse toward black (~1.35:1 contrast) and an off switch
          loses its knob entirely without this border re-stating its edge. */}
      <Switch.Thumb class="m-0.5 block size-4 rounded-full border border-fg-3 bg-chrome transition-transform data-[checked]:translate-x-4" />
    </Switch.Control>
    <div class="flex flex-col">
      <Switch.Label class="cursor-pointer select-none data-[disabled]:cursor-not-allowed">
        {props.label}
      </Switch.Label>
      <Show when={props.hint}>
        {(hint) => <Switch.Description class="text-xs text-fg-2">{hint()}</Switch.Description>}
      </Show>
    </div>
  </Switch>
);

/**
 * A numeric setting on a track, with an optional colour swatch for values
 * that mean nothing without knowing which on-chart thing they colour (AIS's
 * CPA rings). Visible bar and touch target differ in size — a thin bar with
 * a larger invisible hit area for wet/gloved hands. See
 * docs/architecture/controls-touch-targets.md.
 */
export const Slider: Component<{
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  format: (value: number) => string;
  /** The on-chart colour this value governs — see AIS's danger/warning rings. */
  swatch?: string;
  disabled?: boolean;
  onChange: (value: number) => void;
  /** Fires once when the drag settles, not on every tick — the seam a control
   * whose commit is expensive (a boat-config PATCH) hangs its write on, driving
   * `onChange` only the local display in between. */
  onChangeEnd?: (value: number) => void;
}> = (props) => (
  <KSlider
    value={[props.value]}
    onChange={(values) => props.onChange(values[0])}
    onChangeEnd={(values) => props.onChangeEnd?.(values[0])}
    minValue={props.min}
    maxValue={props.max}
    step={props.step}
    disabled={props.disabled}
    getValueLabel={(params) => props.format(params.values[0])}
    class="flex w-full flex-col gap-2 data-[disabled]:opacity-40"
  >
    <div class="flex items-center justify-between">
      <KSlider.Label class="flex items-center gap-1.5 font-medium">
        {/* The fill is the chart layer's own colour and stays a literal —
            quoting the chart. The ring outline is chrome and tracks the
            palette instead. */}
        {props.swatch && (
          <span
            aria-hidden="true"
            class="size-2.5 shrink-0 rounded-full ring-1 ring-fg-3"
            style={{ "background-color": props.swatch }}
          />
        )}
        {props.label}
      </KSlider.Label>
      <KSlider.ValueLabel class="tabular-nums" />
    </div>
    {/* Track's invisible hit band, stops at the root's gap-2 so it can't eat
        a tap meant for label/control neighbours (see controls-touch-targets.md). */}
    <KSlider.Track class="relative h-1.5 w-full rounded-full bg-line before:absolute before:-inset-y-2 before:inset-x-0 before:content-[''] pointer-coarse:h-2">
      <KSlider.Fill class="absolute h-full rounded-full bg-accent" />
      {/* Thumb's invisible hit area sits BEFORE it in tree order, so the
          thumb still wins the hit where they overlap. */}
      <KSlider.Thumb class="-top-1 block size-3.5 rounded-full bg-accent outline-none before:absolute before:-inset-2 before:touch-none before:content-[''] hover:bg-accent/90 active:bg-accent/80 focus:ring-2 focus:ring-accent pointer-coarse:-top-1.5 pointer-coarse:size-5 pointer-coarse:before:-inset-3">
        <KSlider.Input />
      </KSlider.Thumb>
    </KSlider.Track>
  </KSlider>
);

// `SettingsGroup`'s device/boat rail is gone (task woqknwzy): the redesign
// made that split navigational (separate tabs, `SettingsBrowser.tsx`)
// instead, so the rail was redundant. `--color-notice` remains for marking
// a boat-wide consequence elsewhere.
