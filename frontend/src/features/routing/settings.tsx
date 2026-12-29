// The auto-router's server settings: safety depth/margin, the soft preferences
// and the router options for POST /routing/plan, stored in the server's config
// (`config.routing`, ./config.ts). Same generated-boat-setting shape as
// `settings/boat.tsx` declarations, addressed under this section's own
// scope/group so a refused write here never lights up another section's
// feedback and vice versa.
//
// Shares the "Routes" settings pane with "Route following", as separate
// sections (general / soft preferences / router options): route following
// advances an already-planned leg; this computes the path in the first place.

import Cpu from "lucide-solid/icons/cpu";
import Route from "lucide-solid/icons/route";
import SlidersHorizontal from "lucide-solid/icons/sliders-horizontal";
import Wind from "lucide-solid/icons/wind";
import { createEffect, For, on, Show, type Component } from "solid-js";
import {
  artifactStatusLabel,
  buildReport,
  createMivnavBuild,
  type MivnavArtifactEntry,
} from "./mivnavBuild";
import { coerceFiniteNumber } from "../../core/persist";
import { COMFORT, AUTOROUTING_DEFAULTS, autoroutingConfig, autoroutingPatch, ENGINES, noteSettingsSaved, type AutoroutingConfig } from "./config";
import { Button } from "../../core/ui/Button";
import { PolarSetting } from "./PolarSetting";
import type { SettingsCtx } from "../../core/settings/ctx";
import { formatBytes, progressPercent } from "../../core/settings/DatasetList";
import {
  defineSetting,
  defineSettingsSection,
  type Control,
  type CustomControlProps,
  type Setting,
  type SettingValue,
  type SettingsSection,
} from "../../core/settings/registry";

/** The feedback scope every routing write is addressed under. */
const ROUTING_SCOPE = "routing";

/** The sections the router's settings render under, in pane order. */
const ROUTING_SECTION_ID = "routing";
const ROUTING_WIND_SECTION = "routing-wind";
const ROUTING_PREFS_SECTION = "routing-prefs";
const ROUTING_ENGINES_SECTION = "routing-engines";

/** Route one declared routing setting onto the server controller — same
 * shape as `boat.tsx`'s `boatSetting`, addressed under `ROUTING_SCOPE`/
 * the `"routing"` group instead of `nav`'s. */
function routingSetting(opts: {
  id: string;
  group: string;
  control: Control<SettingsCtx>;
  label: string;
  help?: string;
  order: number;
  default: SettingValue;
  coerce: (raw: unknown) => SettingValue;
  read: (config: AutoroutingConfig) => SettingValue;
  toPatch: (value: SettingValue) => Partial<AutoroutingConfig>;
  done: string;
  writeSideEffect: string;
  disabledWhen?: (ctx: SettingsCtx) => boolean;
}): Setting<SettingsCtx> {
  return defineSetting<SettingsCtx>({
    id: opts.id,
    scope: "server",
    control: opts.control,
    label: opts.label,
    help: opts.help,
    group: opts.group,
    order: opts.order,
    default: opts.default,
    coerce: opts.coerce,
    disabledWhen: opts.disabledWhen,
    writeSideEffect: opts.writeSideEffect,
    read: (ctx) => {
      const config = ctx.cfg.config();
      return config ? opts.read(autoroutingConfig(config)) : opts.default;
    },
    write: async (ctx, value) => {
      await ctx.cfg.patch(autoroutingPatch(opts.toPatch(value)), { scope: ROUTING_SCOPE, done: opts.done });
      noteSettingsSaved((n) => n + 1);
    },
  });
}

/** A number of the routes by the wind; only the mesh router makes those. */
const windSetting = (o: {
  key: Exclude<Extract<keyof AutoroutingConfig, `sail_${string}`>, "sail_comfort">;
  order: number;
  min: number;
  max: number;
  step: number;
  label: string;
  help?: string;
}): Setting<SettingsCtx> =>
  routingSetting({
    id: `routing.${o.key}`,
    group: ROUTING_WIND_SECTION,
    control: { kind: "number", min: o.min, max: o.max, step: o.step, as: "field" },
    label: o.label,
    help: o.help,
    order: o.order,
    default: AUTOROUTING_DEFAULTS[o.key],
    coerce: (raw) => coerceFiniteNumber(raw, AUTOROUTING_DEFAULTS[o.key]),
    read: (config) => config[o.key],
    toPatch: (value) => ({ [o.key]: value as number }),
    disabledWhen: (ctx) => !usesMesh(ctx),
    done: "Saved.",
    writeSideEffect: "Affects every route planned by the wind from here on, on every screen.",
  });

// This section's own feedback — same display-only custom control shape as
// `boat.tsx`'s `NavFeedback`, addressed under `ROUTING_SCOPE` instead.
const RoutingFeedback: Component<CustomControlProps<SettingsCtx>> = (props) => {
  const cfg = () => props.ctx.cfg;
  const shown = () => cfg().scope() === ROUTING_SCOPE;
  return (
    <Show when={shown()}>
      <Show when={cfg().error()}>
        <p class="text-xs text-alarm">{cfg().error()}</p>
      </Show>
      <Show when={cfg().status()}>
        <p class="text-xs text-ok">{cfg().status()}</p>
      </Show>
    </Show>
  );
};

/** The mesh router is chosen: greys out what only the standard one reads. */
const usesMesh = (ctx: SettingsCtx): boolean =>
  autoroutingConfig(ctx.cfg.config()).engine === "mesh";

const ARTIFACT_TONE = {
  ok: "text-ok",
  notice: "text-notice",
  muted: "text-fg-3",
} as const;

/**
 * The `.mivnav` routing-graph build trigger. The router needs a built graph
 * for any route that has to detour around land, and reads it instead of
 * rebuilding the topology per request.
 *
 * `GET /routing/mivnav/artifacts` is rendered first: it says whether an
 * artifact went stale (charts changed under it, or an older mivnav built it).
 * "Build" is `POST /routing/mivnav/build`, a background job that takes minutes
 * of CPU, polled here through `createMivnavBuild`. The server also builds on
 * its own after a chart download or update (backend autobuild.py,
 * `artifact_auto_build`).
 */
const MivnavBuild: Component<CustomControlProps<SettingsCtx>> = (props) => {
  const ctl = createMivnavBuild();
  const mesh = () => usesMesh(props.ctx);
  // The list is about the chosen router's files.
  createEffect(on(mesh, () => void ctl.refresh(), { defer: true }));
  const job = ctl.job;
  const percent = () => {
    const j = job();
    return j ? progressPercent(j.current, j.total) : null;
  };
  const multiSet = () => ctl.artifacts().length > 1;
  const buildOne = (entry: MivnavArtifactEntry) =>
    void ctl.build(multiSet() ? entry.chart_set_id : undefined);

  return (
    <div class="space-y-1.5 border-b border-line-2 pb-2">
        <div class="flex items-baseline justify-between gap-2">
          <span class="text-xs font-medium text-fg-2">{mesh() ? "Routing meshes" : "Routing graphs"}</span>
          <button
            type="button"
            class="shrink-0 text-xs text-fg-3 underline decoration-dotted hover:text-fg-2"
            onClick={() => void ctl.refresh()}
          >
            refresh
          </button>
        </div>
        <p class="text-xs text-fg-3">
          <Show
            when={mesh()}
            fallback={
              <>
                One precomputed graph per chart set. The router needs it to find a way around land
                that blocks the direct route. A build takes minutes of the server's CPU and runs in
                the background. Status is for the current CATZOC allowance; one built under another
                mode shows as not built.
              </>
            }
          >
            All chart sets make one map, so a route can cross from one into another. A build adds a
            chart set to it: a few minutes in the background. When the mesh router cannot plan a trip (no mesh yet, or a CATZOC
            allowance other than off), the standard router does, and the route says why.
          </Show>
        </p>

        <Show
          when={ctl.loaded()}
          fallback={<p class="text-xs text-fg-3">Loading…</p>}
        >
          <Show
            when={ctl.artifacts().length > 0}
            fallback={<p class="text-xs text-fg-3">No chart sets are installed.</p>}
          >
            <ul class="space-y-1">
              <For each={ctl.artifacts()}>
                {(entry) => {
                  const status = () => artifactStatusLabel(entry);
                  return (
                    <li class="flex items-center justify-between gap-2 rounded border border-line-2 bg-chrome-2/50 px-1.5 py-1">
                      <div class="min-w-0">
                        <div class="truncate text-xs text-fg-2">{entry.chart_set_id}</div>
                        <div class={`text-[11px] ${ARTIFACT_TONE[status().tone]}`}>
                          {status().text}
                          <Show when={entry.usable && (entry.bytes ?? 0) > 0}>
                            {" · "}
                            {formatBytes(entry.bytes ?? 0)}
                          </Show>
                          <Show when={(entry.cells ?? 0) > 0}>
                            {" · "}
                            {entry.cells} cells
                          </Show>
                        </div>
                      </div>
                      <Button
                        class="shrink-0"
                        disabled={ctl.busy() || ctl.running()}
                        onClick={() => buildOne(entry)}
                      >
                        {entry.usable ? "Rebuild" : "Build"}
                      </Button>
                    </li>
                  );
                }}
              </For>
            </ul>
          </Show>
        </Show>

        <Show when={job() && job()!.state !== "idle"}>
          <div class="space-y-1 rounded border border-line-2 bg-chrome-2/60 p-1.5">
            <div class="flex items-center justify-between gap-2 text-[11px] text-fg-2">
              <span class="truncate">
                {job()!.error === "cancelled"
                  ? "Cancelled"
                  : job()!.state === "done"
                    ? "Done"
                    : job()!.state === "error"
                      ? `Error: ${job()!.error || "unknown"}`
                      : job()!.task || job()!.detail || job()!.state}
              </span>
              <Show when={job()!.total > 0}>
                <span class="shrink-0 tabular-nums">
                  {job()!.current}/{job()!.total}
                </span>
              </Show>
            </div>
            <Show when={ctl.running()}>
              <div class="h-1.5 w-full overflow-hidden rounded-full bg-line">
                <Show
                  when={percent() !== null}
                  fallback={<div class="h-full w-1/3 animate-pulse rounded-full bg-accent" />}
                >
                  <div
                    class="h-full rounded-full bg-accent transition-[width]"
                    style={{ width: `${percent()}%` }}
                  />
                </Show>
              </div>
            </Show>
            <Show when={job()!.state === "done" && buildReport(job()!)}>
              <p class="text-[11px] text-fg-3">{buildReport(job()!)}</p>
            </Show>
            <Show when={job()!.log.length > 0}>
              <pre class="max-h-24 overflow-y-auto rounded bg-chrome p-1 text-[10px] leading-snug whitespace-pre-wrap break-all text-fg-3">
                {[...job()!.log].reverse().join("\n")}
              </pre>
            </Show>
            <Show when={ctl.running()}>
              <Button disabled={ctl.busy()} onClick={() => void ctl.cancel()}>
                Cancel
              </Button>
            </Show>
          </div>
        </Show>

        <Show when={ctl.error()}>
          <p class="text-xs text-alarm">{ctl.error()}</p>
        </Show>
    </div>
  );
};

/**
 * Safety depth/margin/air-draft (HARD — never crossed), the soft
 * preferences (every weight `0` is off), and the fine-search / routing
 * graph options. Defaults track the backend's `RoutingConfig`.
 */
export const ROUTING_SETTINGS: readonly Setting<SettingsCtx>[] = [
  routingSetting({
    id: "routing.engine",
    group: ROUTING_SECTION_ID,
    control: {
      kind: "enum",
      options: ENGINES,
      as: "select",
      labels: { mivnav: "Standard", mesh: "Mesh (new)" },
    },
    label: "Router",
    help: "Mesh plans on a precomputed triangle mesh of the charts and checks every leg against the current charts. When it cannot plan a trip, the standard router does, and the route says why. It ignores the settings greyed out below, and needs the CATZOC allowance off.",
    order: 0.5,
    default: "mivnav",
    coerce: (raw) => (raw === "mesh" ? "mesh" : "mivnav"),
    read: (config) => config.engine,
    toPatch: (value) => ({ engine: value as AutoroutingConfig["engine"] }),
    done: "Saved.",
    writeSideEffect: "Affects every route plan request from here on.",
  }),
  defineSetting<SettingsCtx>({
    id: "routing.mivnav_build",
    scope: "server",
    control: { kind: "custom", component: MivnavBuild },
    label: "Routing graphs",
    group: ROUTING_SECTION_ID,
    order: 1,
  }),
  routingSetting({
    id: "routing.artifact_auto_build",
    group: ROUTING_SECTION_ID,
    control: { kind: "toggle" },
    label: "Build routing graphs automatically",
    help: "After a chart download or update, once nobody is planning a route.",
    order: 2,
    default: true,
    coerce: (raw) => raw !== false,
    read: (config) => config.artifact_auto_build,
    toPatch: (value) => ({ artifact_auto_build: value as boolean }),
    done: "Saved.",
    writeSideEffect: "Off: graphs are only built with the Build button. A running build is not stopped.",
  }),
  routingSetting({
    id: "routing.safety_depth_m",
    group: ROUTING_SECTION_ID,
    control: { kind: "number", min: 0, max: 50, step: 0.1, as: "field" },
    label: "Safety depth (m)",
    help: "Routes keep to water charted at least this deep, and never less than the draft. 0 = draft plus the under-keel margin. After a change the whole map is prepared again in the background; until that is done a route takes longer.",
    order: 4,
    default: 0,
    coerce: (raw) => coerceFiniteNumber(raw, 0),
    read: (config) => config.safety_depth_m,
    toPatch: (value) => ({ safety_depth_m: value as number }),
    done: "Saved.",
    writeSideEffect: "Affects every route planned from here on, on every screen.",
  }),
  routingSetting({
    id: "routing.default_draft_m",
    group: ROUTING_SECTION_ID,
    control: { kind: "number", min: 0.1, max: 20, step: 0.1, as: "field" },
    label: "Default draft (m)",
    help: "Used only when SignalK reports no draft. Better to have SignalK report the real one.",
    order: 10,
    default: 2.0,
    coerce: (raw) => coerceFiniteNumber(raw, 2.0),
    read: (config) => config.default_draft_m,
    toPatch: (value) => ({ default_draft_m: value as number }),
    done: "Saved.",
    writeSideEffect: "Affects the next route plan request that has no draft of its own to fall back on.",
  }),
  routingSetting({
    id: "routing.under_keel_margin_m",
    group: ROUTING_SECTION_ID,
    control: { kind: "number", min: 0, max: 10, step: 0.1, as: "field" },
    label: "Under-keel margin (m)",
    help: "Added to the draft to give the shallowest depth the router will use, when no safety depth is set.",
    order: 20,
    default: 0,
    coerce: (raw) => coerceFiniteNumber(raw, 0),
    read: (config) => config.under_keel_margin_m,
    toPatch: (value) => ({ under_keel_margin_m: value as number }),
    done: "Saved.",
    writeSideEffect: "Affects every route plan request from here on.",
  }),
  routingSetting({
    id: "routing.lateral_margin_m",
    group: ROUTING_SECTION_ID,
    control: { kind: "number", min: 0, max: 500, step: 1, as: "field" },
    label: "Lateral clearance (m)",
    help: "Clearance always kept from land and charted hazards. Too large closes narrow channels and harbour entrances.",
    order: 30,
    default: 30,
    coerce: (raw) => coerceFiniteNumber(raw, 30),
    read: (config) => config.lateral_margin_m,
    toPatch: (value) => ({ lateral_margin_m: value as number }),
    done: "Saved.",
    writeSideEffect: "Affects every route plan request from here on.",
  }),
  routingSetting({
    id: "routing.air_draft_m",
    group: ROUTING_SECTION_ID,
    control: { kind: "number", min: 0, max: 100, step: 0.1, as: "field" },
    label: "Mast height (m)",
    help: "Above the waterline. Bridges and overhead cables lower than this are never routed under. 0 = don't check (the default) — set the boat's real figure.",
    order: 6,
    default: 0,
    coerce: (raw) => coerceFiniteNumber(raw, 0),
    read: (config) => config.air_draft_m,
    toPatch: (value) => ({ air_draft_m: value as number }),
    done: "Saved.",
    writeSideEffect: "Affects every route plan request from here on — a nonzero air draft makes the router also check bridge/overhead-cable clearance.",
  }),
  routingSetting({
    id: "routing.shallow_avoidance_radius_m",
    group: ROUTING_PREFS_SECTION,
    control: { kind: "number", min: 0, max: 5000, step: 10, as: "field" },
    label: "Shallow-water avoidance radius (m)",
    help: "How far beyond a hazard's edge the shallow-water pull reaches, on top of the lateral clearance. 0 = off.",
    order: 40,
    default: 0,
    coerce: (raw) => coerceFiniteNumber(raw, 0),
    read: (config) => config.shallow_avoidance_radius_m,
    toPatch: (value) => ({ shallow_avoidance_radius_m: value as number }),
    done: "Saved.",
    writeSideEffect: "Affects every route plan request from here on — a nonzero radius makes near-hazard requests pay the full search every time (see the backend's own routing.log for what that costs).",
  }),
  routingSetting({
    id: "routing.shallow_avoidance_weight",
    group: ROUTING_PREFS_SECTION,
    control: { kind: "number", min: 0, max: 5, step: 0.1, as: "field" },
    label: "Shallow-water avoidance strength",
    help: "How strongly to favour deeper water near hazards, when it costs little distance.",
    order: 50,
    default: 0,
    coerce: (raw) => coerceFiniteNumber(raw, 0),
    read: (config) => config.shallow_avoidance_weight,
    toPatch: (value) => ({ shallow_avoidance_weight: value as number }),
    done: "Saved.",
    writeSideEffect: "Affects every route plan request from here on.",
  }),
  routingSetting({
    id: "routing.tss_avoidance_weight",
    group: ROUTING_PREFS_SECTION,
    control: { kind: "number", min: 0, max: 5, step: 0.1, as: "field" },
    label: "TSS avoidance strength",
    help: "Detour around traffic-separation lanes, separation zones, roundabouts, crossings and precautionary areas rather than sail through them. Still crosses directly, and briefly, when there is no reasonable way round.",
    order: 52,
    default: 4,
    coerce: (raw) => coerceFiniteNumber(raw, 0),
    read: (config) => config.tss_avoidance_weight,
    toPatch: (value) => ({ tss_avoidance_weight: value as number }),
    done: "Saved.",
    writeSideEffect: "Affects every route plan request from here on.",
  }),
  routingSetting({
    id: "routing.fairway_preference_weight",
    group: ROUTING_PREFS_SECTION,
    control: { kind: "number", min: 0, max: 0.9, step: 0.05, as: "field" },
    label: "Preferred-route strength",
    help: "Prefer marked fairways, recommended tracks, leading lines and deep-water routes when one actually connects start and end.",
    disabledWhen: usesMesh,
    order: 54,
    default: 0,
    coerce: (raw) => coerceFiniteNumber(raw, 0),
    read: (config) => config.fairway_preference_weight,
    toPatch: (value) => ({ fairway_preference_weight: value as number }),
    done: "Saved.",
    writeSideEffect: "Affects every route plan request from here on — a nonzero value makes near-fairway requests pay the full search every time.",
  }),
  routingSetting({
    id: "routing.iala_region",
    group: ROUTING_PREFS_SECTION,
    control: { kind: "enum", options: ["A", "B"], as: "select", labels: { A: "A (Europe, most of the world)", B: "B (Americas, Japan, Korea, Philippines)" } },
    label: "IALA buoyage region",
    help: "Which colour is port and which starboard, for a lateral mark that doesn't say. Only a fallback — the chart's own region wins.",
    order: 56,
    default: "A",
    coerce: (raw) => (raw === "B" ? "B" : "A"),
    read: (config) => config.iala_region,
    toPatch: (value) => ({ iala_region: value as "A" | "B" }),
    done: "Saved.",
    writeSideEffect: "Affects every route plan request from here on, for a corridor whose own charts declare no IALA region.",
  }),
  routingSetting({
    id: "routing.buoyage_avoidance_radius_m",
    group: ROUTING_PREFS_SECTION,
    control: { kind: "number", min: 0, max: 1000, step: 10, as: "field" },
    label: "Buoyage-side avoidance radius (m)",
    help: "How far from a buoy or beacon the wrong-side preference reaches. 0 = off.",
    order: 57,
    default: 0,
    coerce: (raw) => coerceFiniteNumber(raw, 0),
    read: (config) => config.buoyage_avoidance_radius_m,
    toPatch: (value) => ({ buoyage_avoidance_radius_m: value as number }),
    done: "Saved.",
    writeSideEffect: "Affects every route plan request from here on — a nonzero radius makes near-mark requests pay the full search every time.",
  }),
  routingSetting({
    id: "routing.buoyage_avoidance_weight",
    group: ROUTING_PREFS_SECTION,
    control: { kind: "number", min: 0, max: 5, step: 0.1, as: "field" },
    label: "Buoyage-side avoidance strength",
    help: "Pass lateral marks on their channel side and cardinal marks on their named side.",
    order: 58,
    default: 0,
    coerce: (raw) => coerceFiniteNumber(raw, 0),
    read: (config) => config.buoyage_avoidance_weight,
    toPatch: (value) => ({ buoyage_avoidance_weight: value as number }),
    done: "Saved.",
    writeSideEffect: "Affects every route plan request from here on.",
  }),
  routingSetting({
    id: "routing.cable_avoidance_weight",
    group: ROUTING_PREFS_SECTION,
    control: { kind: "number", min: 0, max: 5, step: 0.1, as: "field" },
    label: "Cable/pipeline avoidance strength",
    help: "Avoid running along submarine cables and pipelines. Crossing one briefly costs little.",
    disabledWhen: usesMesh,
    order: 58.2,
    default: 0,
    coerce: (raw) => coerceFiniteNumber(raw, 0),
    read: (config) => config.cable_avoidance_weight,
    toPatch: (value) => ({ cable_avoidance_weight: value as number }),
    done: "Saved.",
    writeSideEffect: "Affects every route plan request from here on.",
  }),
  routingSetting({
    id: "routing.caution_area_avoidance_weight",
    group: ROUTING_PREFS_SECTION,
    control: { kind: "number", min: 0, max: 5, step: 0.1, as: "field" },
    label: "Caution-area avoidance strength",
    help: "Avoid anchorages, caution areas, and restricted or military-practice areas you may transit. Entry-prohibited areas are always blocked regardless.",
    order: 58.4,
    default: 0,
    coerce: (raw) => coerceFiniteNumber(raw, 0),
    read: (config) => config.caution_area_avoidance_weight,
    toPatch: (value) => ({ caution_area_avoidance_weight: value as number }),
    done: "Saved.",
    writeSideEffect: "Affects every route plan request from here on.",
  }),
  routingSetting({
    id: "routing.low_confidence_survey_avoidance_weight",
    group: ROUTING_PREFS_SECTION,
    control: { kind: "number", min: 0, max: 5, step: 0.1, as: "field" },
    label: "Low-confidence-survey avoidance strength",
    help: "Avoid water charted from a poor survey (CATZOC C, D or unassessed) — even on a large-scale chart.",
    order: 58.5,
    default: 0,
    coerce: (raw) => coerceFiniteNumber(raw, 0),
    read: (config) => config.low_confidence_survey_avoidance_weight,
    toPatch: (value) => ({ low_confidence_survey_avoidance_weight: value as number }),
    done: "Saved.",
    writeSideEffect: "Affects every route plan request from here on.",
  }),
  routingSetting({
    id: "routing.turn_cost_weight",
    group: ROUTING_PREFS_SECTION,
    control: { kind: "number", min: 0, max: 5, step: 0.1, as: "field" },
    label: "Turn-cost strength",
    help: "Prefer fewer, gentler turns: a sharp turn costs more than a gentle bend. A necessary sharp turn is still taken.",
    order: 58.6,
    default: 0,
    coerce: (raw) => coerceFiniteNumber(raw, 0),
    read: (config) => config.turn_cost_weight,
    toPatch: (value) => ({ turn_cost_weight: value as number }),
    done: "Saved.",
    writeSideEffect: "Affects every route plan request from here on.",
  }),
  routingSetting({
    id: "routing.artifact_endpoint_grace_radius_m",
    group: ROUTING_ENGINES_SECTION,
    control: { kind: "number", min: 0, max: 2000, step: 10, as: "field" },
    label: "endpoint grace radius (m)",
    help: "Within this distance of the start and destination, a route may cross uncharted or unsurveyed water (blocked everywhere else), so a marina in unsurveyed water stays reachable. Never relaxes land, depth or obstruction blocks.",
    order: 65,
    default: 150,
    coerce: (raw) => coerceFiniteNumber(raw, 150),
    read: (config) => config.artifact_endpoint_grace_radius_m,
    toPatch: (value) => ({ artifact_endpoint_grace_radius_m: value as number }),
    done: "Saved.",
    writeSideEffect: "Affects every route plan request from here on.",
  }),
  routingSetting({
    id: "routing.artifact_catzoc_allowance_mode",
    group: ROUTING_ENGINES_SECTION,
    control: {
      kind: "enum",
      options: ["full", "half", "depth_only", "off"],
      as: "select",
      labels: {
        full: "Full (buffer + depth allowance)",
        half: "Half (both, halved)",
        depth_only: "Depth allowance only",
        off: "Off",
      },
    },
    label: "CATZOC allowance",
    help: "How much hazards grow with poor survey confidence (CATZOC). Full widens each hazard (5 m for the best surveys, up to 1000 m for unassessed ones) and takes a depth allowance off charted depths. Half does both at half strength; Depth allowance only skips the widening. Off applies neither. The mesh router needs it off.",
    order: 66,
    default: "off",
    coerce: (raw) =>
      raw === "half" || raw === "depth_only" || raw === "off" ? raw : "full",
    read: (config) => config.artifact_catzoc_allowance_mode,
    toPatch: (value) => ({
      artifact_catzoc_allowance_mode: value as "full" | "half" | "depth_only" | "off",
    }),
    done: "Saved.",
    writeSideEffect: "Affects every route plan request from here on.",
  }),
  routingSetting({
    id: "routing.artifact_allow_restricted_entry",
    group: ROUTING_ENGINES_SECTION,
    control: { kind: "toggle" },
    label: "allow restricted-entry areas",
    help: "Allow entry-restricted areas, marine farms and fish stakes, which are otherwise blocked. Entry-prohibited areas stay blocked. Leave off unless you know the restriction doesn't apply to this boat.",
    order: 67,
    default: false,
    coerce: (raw) => raw === true,
    read: (config) => config.artifact_allow_restricted_entry,
    toPatch: (value) => ({ artifact_allow_restricted_entry: value as boolean }),
    done: "Saved.",
    writeSideEffect: "Affects every route plan request from here on.",
  }),
  routingSetting({
    id: "routing.avoid_depth_below_m",
    group: ROUTING_ENGINES_SECTION,
    control: { kind: "number", min: 0, max: 50, step: 0.5, as: "field" },
    label: "avoid water shallower than (m)",
    help: "Water shallower than this — but above the hard limit of draft plus under-keel margin — is used only when there is no way round. 0 = off.",
    order: 67.2,
    default: 4,
    coerce: (raw) => coerceFiniteNumber(raw, 0),
    read: (config) => config.avoid_depth_below_m,
    toPatch: (value) => ({ avoid_depth_below_m: value as number }),
    done: "Saved.",
    writeSideEffect: "Affects every route plan request from here on.",
  }),
  routingSetting({
    id: "routing.avoid_depth_weight",
    group: ROUTING_ENGINES_SECTION,
    control: { kind: "number", min: 0, max: 5, step: 0.1, as: "field" },
    label: "shallow-water avoidance strength",
    help: "How big a detour to accept to stay out of that shallower band. Never a hard block.",
    order: 67.3,
    default: 3,
    coerce: (raw) => coerceFiniteNumber(raw, 0),
    read: (config) => config.avoid_depth_weight,
    toPatch: (value) => ({ avoid_depth_weight: value as number }),
    done: "Saved.",
    writeSideEffect: "Affects every route plan request from here on.",
  }),
  routingSetting({
    id: "routing.soft_prefer_depth_below_m",
    group: ROUTING_ENGINES_SECTION,
    control: { kind: "number", min: 0, max: 50, step: 0.5, as: "field" },
    label: "prefer water deeper than (m)",
    help: "Water between the 'avoid' depth and this one gets a light nudge toward deeper water. Must be at least the 'avoid' depth to do anything.",
    order: 67.4,
    default: 6,
    coerce: (raw) => coerceFiniteNumber(raw, 0),
    read: (config) => config.soft_prefer_depth_below_m,
    toPatch: (value) => ({ soft_prefer_depth_below_m: value as number }),
    done: "Saved.",
    writeSideEffect: "Affects every route plan request from here on.",
  }),
  routingSetting({
    id: "routing.soft_prefer_depth_weight",
    group: ROUTING_ENGINES_SECTION,
    control: { kind: "number", min: 0, max: 5, step: 0.1, as: "field" },
    label: "prefer-deeper strength",
    help: "Strength of that nudge. Keep it well below the avoidance strength — it should shade the route, not cause detours.",
    order: 67.5,
    default: 0.8,
    coerce: (raw) => coerceFiniteNumber(raw, 0),
    read: (config) => config.soft_prefer_depth_weight,
    toPatch: (value) => ({ soft_prefer_depth_weight: value as number }),
    done: "Saved.",
    writeSideEffect: "Affects every route plan request from here on.",
  }),
  routingSetting({
    id: "routing.mivnav_beam_m",
    group: ROUTING_ENGINES_SECTION,
    control: { kind: "number", min: 0, max: 100, step: 0.1, as: "field" },
    label: "vessel beam (m)",
    help: "The boat's beam. Above 0, a passage on the routing graph narrower than this is re-routed against the chart's exact hazard outlines. 0 = off.",
    disabledWhen: usesMesh,
    order: 68,
    default: 0,
    coerce: (raw) => coerceFiniteNumber(raw, 0),
    read: (config) => config.mivnav_beam_m,
    toPatch: (value) => ({ mivnav_beam_m: value as number }),
    done: "Saved.",
    writeSideEffect: "Affects every route plan request from here on.",
  }),
  routingSetting({
    id: "routing.mivnav_directional_rules",
    group: ROUTING_ENGINES_SECTION,
    control: { kind: "toggle" },
    label: "directional rules (TSS / buoyage)",
    help: "On the routing graph, forbid going against TSS lanes and one-way routes, and penalise the wrong side of lateral marks.",
    disabledWhen: usesMesh,
    order: 69,
    default: false,
    coerce: (raw) => raw === true,
    read: (config) => config.mivnav_directional_rules,
    toPatch: (value) => ({ mivnav_directional_rules: value as boolean }),
    done: "Saved.",
    writeSideEffect: "Affects every route plan request from here on.",
  }),
  defineSetting<SettingsCtx>({
    id: "routing.sail_polar",
    scope: "server",
    control: { kind: "custom", component: PolarSetting },
    disabledWhen: (ctx) => !usesMesh(ctx),
    label: "Polar",
    group: ROUTING_WIND_SECTION,
    order: 5,
  }),
  routingSetting({
    id: "routing.sail_comfort",
    group: ROUTING_WIND_SECTION,
    control: { kind: "enum", options: COMFORT, as: "select", labels: { fast: "Fastest", balanced: "Balanced", comfortable: "Comfortable" } },
    label: "Comfort",
    help: "How far a route may go round rough water: short, steep waves, and most of all from ahead. Fewer tacks too. Needs waves in the forecast area.",
    order: 7,
    default: "balanced",
    coerce: (raw) => COMFORT.find((c) => c === raw) ?? "balanced",
    read: (config) => config.sail_comfort,
    toPatch: (value) => ({ sail_comfort: value as AutoroutingConfig["sail_comfort"] }),
    disabledWhen: (ctx) => !usesMesh(ctx),
    done: "Saved.",
    writeSideEffect: "Affects every route planned by the wind from here on, on every screen.",
  }),
  windSetting({
    key: "sail_speed_pct",
    order: 10,
    min: 30,
    max: 200,
    step: 5,
    label: "Speed under sail (%)",
    help: "Of the polar above. Lower it if the boat is slower: old sails, a heavy load, a foul bottom.",
  }),
  windSetting({
    key: "sail_most_wind_kn",
    order: 20,
    min: 0,
    max: 100,
    step: 1,
    label: "Most wind (kn)",
    help: "Routes stay out of more wind than this if there is another way; if not, the route says so. Mean wind. 0 = no limit.",
  }),
  windSetting({
    key: "sail_most_wind_beating_kn",
    order: 30,
    min: 0,
    max: 100,
    step: 1,
    label: "Most wind when beating (kn)",
    help: "The same, within 60° of the wind. 0 = only the limit above.",
  }),
  windSetting({
    key: "sail_most_gust_kn",
    order: 32,
    min: 0,
    max: 150,
    step: 1,
    label: "Strongest gusts (kn)",
    help: "The same for gusts. 0 = no limit.",
  }),
  windSetting({
    key: "sail_most_wave_m",
    order: 34,
    min: 0,
    max: 20,
    step: 0.1,
    label: "Highest waves (m)",
    help: "The same for waves, if the forecast area has them. 0 = no limit.",
  }),
  windSetting({
    key: "sail_tack_s",
    order: 40,
    min: 0,
    max: 1800,
    step: 5,
    label: "Time lost by a tack (s)",
    help: "More gives fewer tacks.",
  }),
  windSetting({
    key: "sail_engine_kn",
    order: 50,
    min: 1,
    max: 40,
    step: 0.1,
    label: "Speed under engine (kn)",
  }),
  windSetting({
    key: "sail_engine_below_kn",
    order: 60,
    min: 0,
    max: 20,
    step: 0.1,
    label: "Engine when sailing is slower than (kn)",
    help: "Speed made towards the goal, so tacking counts. 0 = as good as never.",
  }),
  windSetting({
    key: "sail_engine_hour",
    order: 70,
    min: 1,
    max: 10,
    step: 0.1,
    label: "Avoid engine hours",
    help: "How many hours under sail are as good as one under engine. 1 = just as good.",
  }),
  windSetting({
    key: "sail_engine_start_min",
    order: 80,
    min: 0,
    max: 600,
    step: 5,
    label: "Avoid engine starts (min)",
    help: "How much longer a route may take to save one start.",
  }),
  defineSetting<SettingsCtx>({
    id: "routing-wind.note",
    scope: "server",
    control: {
      kind: "custom",
      component: (props) => (
        <p class="text-xs text-fg-2">
          For routes planned with Sail in the route planner.
          <Show when={!usesMesh(props.ctx)}> They need the Mesh router, chosen above.</Show>
        </p>
      ),
    },
    label: "Routes by the wind note",
    group: ROUTING_WIND_SECTION,
    order: 1,
  }),
  // Section intros — display-only notes, the `DepthNote` idiom (device.tsx).
  defineSetting<SettingsCtx>({
    id: "routing-prefs.note",
    scope: "server",
    control: {
      kind: "custom",
      component: () => (
        <p class="text-xs text-fg-2">
          Soft preferences. Most are 0 (off) by default; higher accepts a longer detour. None
          ever blocks a route.
        </p>
      ),
    },
    label: "Route preferences note",
    group: ROUTING_PREFS_SECTION,
    order: 1,
  }),
  defineSetting<SettingsCtx>({
    id: "routing-engines.note",
    scope: "server",
    control: {
      kind: "custom",
      component: () => (
        <p class="text-xs text-fg-2">
          How strictly charts are read.
        </p>
      ),
    },
    label: "Router options note",
    group: ROUTING_ENGINES_SECTION,
    order: 1,
  }),
  // One feedback line per section, so a refused write shows next to the
  // control that made it rather than at the foot of the pane.
  ...[ROUTING_SECTION_ID, ROUTING_WIND_SECTION, ROUTING_PREFS_SECTION, ROUTING_ENGINES_SECTION].map((group) =>
    defineSetting<SettingsCtx>({
      id: group === ROUTING_SECTION_ID ? "routing.feedback" : `${group}.feedback`,
      scope: "server",
      control: { kind: "custom", component: RoutingFeedback },
      label: "Auto-routing feedback",
      group,
      order: 90,
    }),
  ),
];

/** The auto-router's sections in the host's "Routes" pane, after Route
 * following. */
export const ROUTING_SECTIONS: readonly SettingsSection<SettingsCtx>[] = [
  defineSettingsSection<SettingsCtx>({
    id: ROUTING_SECTION_ID,
    title: "Auto-routing",
    icon: Route,
    group: "server",
    category: "routes",
    order: 20,
  }),
  defineSettingsSection<SettingsCtx>({
    id: ROUTING_WIND_SECTION,
    title: "Routes by the wind",
    icon: Wind,
    group: "server",
    category: "routes",
    order: 25,
  }),
  defineSettingsSection<SettingsCtx>({
    id: ROUTING_PREFS_SECTION,
    title: "Route preferences",
    icon: SlidersHorizontal,
    group: "server",
    category: "routes",
    order: 30,
  }),
  defineSettingsSection<SettingsCtx>({
    id: ROUTING_ENGINES_SECTION,
    title: "Router options",
    icon: Cpu,
    group: "server",
    category: "routes",
    order: 40,
  }),
];

