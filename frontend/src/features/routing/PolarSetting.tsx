// The polar routes by the wind go by: how it looks, one from a file, or back to
// the typical boat's.

import Upload from "lucide-solid/icons/upload";
import { createMemo, createResource, createSignal, For, Show, type Component } from "solid-js";
import { Button } from "../../core/ui/Button";
import { noteSettingsSaved } from "./config";
import { curve, fastest, forgetPolar, polarInUse, usePolarFile, windsToDraw, type Polar, type PolarInUse } from "./polar";

const H = 210;
const MID = 108;

const Drawing: Component<{ polar: Polar }> = (props) => {
  const most = () => Math.max(2, Math.ceil(fastest(props.polar) / 2) * 2);
  const k = () => 96 / most();
  const rings = () => Array.from({ length: most() / 2 }, (_, i) => (i + 1) * 2);
  const winds = createMemo(() => windsToDraw(props.polar.winds_kn));
  return (
    <svg viewBox={`-14 0 180 ${H}`} class="h-52 w-auto max-w-full text-fg" role="img" aria-label={`Speed by wind angle, for ${winds().join(", ")} knots of wind`}>
      <g transform={`translate(0 ${MID})`} fill="none" stroke="currentColor">
        <For each={rings()}>
          {(kn) => (
            <>
              <path d={`M0 ${-kn * k()}A${kn * k()} ${kn * k()} 0 0 1 0 ${kn * k()}`} stroke-width="0.5" opacity="0.25" />
              <text x="-2" y={kn * k() + 3} text-anchor="end" font-size="9" stroke="none" fill="currentColor" opacity="0.7">
                {kn}
              </text>
            </>
          )}
        </For>
        <For each={[0, 45, 90, 135, 180]}>
          {(a) => <path d="M0 0V-96" transform={`rotate(${a})`} stroke-width="0.5" opacity="0.25" />}
        </For>
        <g class="text-accent">
          <For each={winds()}>
            {(w, i) => (
              <path
                d={curve(props.polar, w, k()).map((p, n) => `${n ? "L" : "M"}${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join("")}
                stroke-width="1.6"
                stroke-linejoin="round"
                opacity={1 - 0.2 * (winds().length - 1 - i())}
              />
            )}
          </For>
        </g>
      </g>
      <g font-size="11" fill="currentColor">
        <text x="108" y="14" opacity="0.7">wind</text>
        <For each={[...winds()].reverse()}>
          {(w, i) => (
            <>
              <path d={`M108 ${26 + i() * 14}h12`} class="text-accent" stroke="currentColor" stroke-width="1.6" opacity={1 - 0.2 * i()} />
              <text x="124" y={30 + i() * 14}>{w} kn</text>
            </>
          )}
        </For>
      </g>
    </svg>
  );
};

export const PolarSetting: Component = () => {
  const [polar, { mutate }] = createResource<PolarInUse>(polarInUse);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  let input!: HTMLInputElement;
  const change = async (to: () => Promise<PolarInUse>): Promise<void> => {
    setBusy(true);
    setError("");
    try {
      mutate(await to());
      noteSettingsSaved((n) => n + 1);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  // A resource that failed throws when it is read.
  const now = () => (polar.error ? undefined : polar());
  return (
    <div class="space-y-2">
      <div>
        <div class="text-xs font-medium text-fg-2">Polar: how fast the boat sails</div>
        <div class="text-sm font-semibold">{now()?.polar.name ?? (polar.error ? "The server did not answer" : "…")}</div>
      </div>
      <Show when={now()}>{(p) => <Drawing polar={p().polar} />}</Show>
      <div class="flex flex-wrap gap-2">
        <input
          ref={input}
          type="file"
          accept=".pol,.csv,.txt,.plr,text/plain,text/csv"
          class="hidden"
          aria-label="Polar file"
          onChange={(e) => {
            const file = e.currentTarget.files?.[0];
            // The same file again is a change too.
            e.currentTarget.value = "";
            if (file) void change(() => usePolarFile(file));
          }}
        />
        <Button size="sm" variant="secondary" disabled={busy()} onClick={() => input.click()}>
          <span class="flex items-center gap-1.5">
            <Upload size={13} aria-hidden="true" />
            {busy() ? "Reading…" : "Upload a polar"}
          </span>
        </Button>
        <Show when={now() && !now()!.standard}>
          <Button size="sm" variant="secondary" disabled={busy()} onClick={() => void change(forgetPolar)}>
            Use the typical boat
          </Button>
        </Show>
      </div>
      <Show when={error()}>
        <p class="text-xs text-alarm" role="alert">Could not do that: {error()}.</p>
      </Show>
      <Show when={(now()?.filled_pct ?? 0) > 0}>
        <p class="text-xs text-notice">{now()!.filled_pct}% of the file was empty and has been estimated from the speeds around it.</p>
      </Show>
      <p class="text-xs text-fg-3">A .pol, .csv or .txt table in knots, wind across and angles down. It is kept on the boat's server, for every screen.</p>
    </div>
  );
};
