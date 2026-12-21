import { createEffect, createMemo, createSignal, For, on, Show, type Component } from "solid-js";
import { Button } from "../ui/Button";
import { fetchJsonDefault, type FetchJson } from "./apiFetch";
import type { Region, RegionsResponse } from "./regions";
import {
  BANDS,
  bandOf,
  selectable,
  chartBadge,
  encSize,
  filterCharts,
  groupBySection,
  selectionSummary,
  type EncCatalogContents,
  type EncCatalogList,
  type EncChart,
  type EncFilter,
} from "./encCatalog";

// "Official charts (S-57)" in Settings → Charts: browse the OpenCPN chart
// catalogues (NOAA, USACE, European inland ENCs), pick charts by region or
// name, install/update/remove them. Everything here talks to
// `/api/ocharts/enc/*`; the install itself runs in the server's one install
// place, so its progress shows in the Charts panel's Install block.

/** How many rows to draw at once: NOAA's whole-US catalogue is 7,000. */
const ROW_LIMIT = 200;

const INPUT =
  "w-full rounded border border-line px-2 py-1 focus:border-accent focus:outline-none disabled:opacity-40";

interface InstallStatus {
  state: string;
  set_id: string;
}

interface EncChartsProps {
  /** The server's one install place is taken (an install runs or waits). */
  installHeld: () => boolean;
  /** An install was started: the parent polls and shows its progress. */
  onInstallStarted: (st: InstallStatus) => void;
  /** Bumped by the parent when an install finishes: reload what is installed. */
  installsFinished: () => number;
  fetchJson?: FetchJson;
}

const EncChartsSection: Component<EncChartsProps> = (props) => {
  const fetchJson = props.fetchJson ?? fetchJsonDefault;
  const [list, setList] = createSignal<EncCatalogList | null>(null);
  const [catalogId, setCatalogId] = createSignal("");
  const [contents, setContents] = createSignal<EncCatalogContents | null>(null);
  const [regions, setRegions] = createSignal<Region[]>([]);
  const [regionId, setRegionId] = createSignal("");
  const [query, setQuery] = createSignal("");
  const [band, setBand] = createSignal("");
  const [show, setShow] = createSignal<EncFilter["show"]>("all");
  const [selected, setSelected] = createSignal<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const [note, setNote] = createSignal("");

  const act = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError("");
    setNote("");
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  /** No network: the list is the server's last copy, or the one it ships. */
  const loadList = () =>
    act(async () => {
      setList(await fetchJson<EncCatalogList>("/api/ocharts/enc/catalogs"));
      if (regions().length === 0) {
        try {
          const body = await fetchJson<RegionsResponse>("/api/regions");
          setRegions(body.regions.filter((r) => r.bboxes.length > 0));
        } catch {
          /* no region filter then */
        }
      }
    });

  const refreshList = () =>
    act(async () => {
      setList(await fetchJson<EncCatalogList>("/api/ocharts/enc/catalogs/refresh", { method: "POST" }));
    });

  /** Fetches from the publisher only the first time, or on Refresh. */
  const loadCatalog = (id: string, refresh = false) =>
    act(async () => {
      if (!refresh) setContents(null);
      const url = `/api/ocharts/enc/catalogs/${encodeURIComponent(id)}${refresh ? "?refresh=true" : ""}`;
      const body = await fetchJson<EncCatalogContents>(url);
      if (catalogId() !== id) return;
      setContents(body);
      if (!refresh) setSelected(new Set<string>());
    });

  // After an install: what is installed changed.
  createEffect(
    on(
      props.installsFinished,
      () => {
        if (list()) void loadList();
        const id = catalogId();
        if (id && contents()) void loadCatalog(id);
      },
      { defer: true },
    ),
  );

  const [confirmBig, setConfirmBig] = createSignal(false);
  const filter = (): EncFilter => {
    const region = regions().find((r) => r.id === regionId());
    return { query: query(), boxes: region ? region.bboxes : null, band: band(), show: show() };
  };
  const shown = createMemo(() => filterCharts(contents()?.charts ?? [], filter()));
  const summary = createMemo(() => selectionSummary(contents()?.charts ?? [], selected()));
  const updates = createMemo(() => (contents()?.charts ?? []).filter((c) => c.update_available));
  const hasBands = createMemo(() => (contents()?.charts ?? []).some((c) => bandOf(c) != null));
  const hasBoxes = createMemo(() => (contents()?.charts ?? []).some((c) => c.bbox));

  const toggle = (id: string) => {
    const next = new Set(selected());
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setSelected(next);
  };

  const send = (add: string[], remove: string[]) =>
    act(async () => {
      const cat = catalogId();
      const st = await fetchJson<InstallStatus & { plan?: { current: string[] } }>(
        "/api/ocharts/enc/install",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ catalog: cat, add, remove, force: false }),
        },
      );
      if (st.state === "current") {
        setNote("Already installed and up to date.");
        return;
      }
      setSelected(new Set<string>());
      props.onInstallStarted(st);
    });

  const installSelected = () => send([...selected()], []);
  const removeSelected = () =>
    send([], (contents()?.charts ?? []).filter((c) => selected().has(c.id) && c.installed).map((c) => c.id));
  const updateAll = () => send(updates().map((c) => c.id), []);

  const fetchedText = (at: number | null | undefined) =>
    at ? new Date(at * 1000).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" }) : "";

  return (
    <section class="space-y-2">
      <h3 class="font-medium">Official charts (S-57)</h3>
      <p class="text-xs text-fg-2">
        Free ENCs from NOAA, the US Army Corps of Engineers and European inland waterway
        authorities, from the catalogues OpenCPN uses. No account needed.
      </p>
      <p class="text-xs text-fg-2">mivnav is not a type-approved ECDIS.</p>

      <Show
        when={list()}
        fallback={
          <Button disabled={busy()} onClick={loadList}>
            {busy() ? "Loading…" : "Browse catalogues"}
          </Button>
        }
      >
        {(l) => (
          <>
            <Show when={l().installed.length > 0}>
              <ul class="space-y-1">
                <For each={l().installed}>
                  {(s) => (
                    <li class="text-xs">
                      <span class="font-medium">{s.provider.name ?? s.group}</span>: {s.charts} chart
                      {s.charts === 1 ? "" : "s"}
                      {encSize(s.size) && ` · ${encSize(s.size)}`}
                      {s.provider.licence && ` · ${s.provider.licence}`}
                    </li>
                  )}
                </For>
              </ul>
            </Show>

            <div class="flex items-center gap-2">
              <select
                class={INPUT}
                aria-label="Catalogue"
                value={catalogId()}
                disabled={busy()}
                onChange={(e) => {
                  const id = e.currentTarget.value;
                  setCatalogId(id);
                  if (id) void loadCatalog(id);
                  else setContents(null);
                }}
              >
                <option value="">Choose a catalogue…</option>
                <For each={groupBySection(l().catalogs)}>
                  {([section, cats]) => (
                    <optgroup label={section}>
                      <For each={cats}>
                        {(c) => <option value={c.id}>{c.large ? `${c.label} (whole US, 10 MB list)` : c.label}</option>}
                      </For>
                    </optgroup>
                  )}
                </For>
              </select>
              <Button class="shrink-0" disabled={busy()} onClick={refreshList} title="Fetch OpenCPN's current list">
                Refresh list
              </Button>
            </div>

            <Show when={contents()}>
              {(c) => (
                <div class="space-y-2">
                  <div class="text-xs text-fg-2">
                    {c().catalog.provider.name}
                    {c().catalog.provider.licence ? ` · ${c().catalog.provider.licence}` : " · terms set by the publisher"}
                    {c().catalog.provider.terms_url && (
                      <>
                        {" · "}
                        <a href={c().catalog.provider.terms_url} target="_blank" rel="noopener noreferrer" class="underline">
                          terms
                        </a>
                      </>
                    )}
                  </div>
                  <div class="flex items-center justify-between gap-2 text-xs">
                    <span classList={{ "text-notice": !!c().error, "text-fg-2": !c().error }}>
                      {c().charts.length} charts · catalogue of {c().created || fetchedText(c().fetched_at)}
                      {c().error && ` — could not refresh: ${c().error}`}
                    </span>
                    <Button class="shrink-0" disabled={busy()} onClick={() => loadCatalog(c().catalog.id, true)}>
                      Refresh
                    </Button>
                  </div>

                  <div class="grid grid-cols-2 gap-2">
                    <input
                      class={INPUT}
                      placeholder="Search name or number"
                      aria-label="Search charts"
                      value={query()}
                      onInput={(e) => setQuery(e.currentTarget.value)}
                    />
                    <Show when={hasBoxes()}>
                      <select
                        class={INPUT}
                        aria-label="Region"
                        value={regionId()}
                        onChange={(e) => setRegionId(e.currentTarget.value)}
                      >
                        <option value="">Anywhere</option>
                        <For each={regions()}>{(r) => <option value={r.id}>{r.name}</option>}</For>
                      </select>
                    </Show>
                    <Show when={hasBands()}>
                      <select class={INPUT} aria-label="Usage band" value={band()} onChange={(e) => setBand(e.currentTarget.value)}>
                        <option value="">All scales</option>
                        <For each={Object.entries(BANDS)}>{([k, v]) => <option value={k}>{v}</option>}</For>
                      </select>
                    </Show>
                    <select
                      class={INPUT}
                      aria-label="Show"
                      value={show()}
                      onChange={(e) => setShow(e.currentTarget.value as EncFilter["show"])}
                    >
                      <option value="all">All charts</option>
                      <option value="installed">Installed</option>
                      <option value="updates">With updates</option>
                    </select>
                  </div>

                  <div class="flex flex-wrap items-center gap-2 text-xs">
                    <span class="text-fg-2">{shown().length} shown</span>
                    <Button
                      disabled={!shown().some(selectable)}
                      onClick={() => setSelected(new Set([...selected(), ...shown().filter(selectable).map((x) => x.id)]))}
                    >
                      Select shown
                    </Button>
                    <Show when={selected().size > 0}>
                      <Button onClick={() => setSelected(new Set<string>())}>Clear ({selected().size})</Button>
                    </Show>
                  </div>

                  <ul class="max-h-80 space-y-0.5 overflow-y-auto rounded border border-line-2 p-1">
                    <For each={shown().slice(0, ROW_LIMIT)}>
                      {(chart: EncChart) => {
                        const badge = () => chartBadge(chart);
                        return (
                          <li>
                            <label class="flex items-start gap-2 rounded px-1 py-0.5 text-xs hover:bg-chrome-2">
                              <input
                                type="checkbox"
                                class="mt-0.5"
                                checked={selected().has(chart.id)}
                                disabled={!chart.installed && !selectable(chart)}
                                onChange={() => toggle(chart.id)}
                              />
                              <span class="min-w-0 flex-1">
                                <span class="font-medium">{chart.id}</span> {chart.title !== chart.id && chart.title}
                                <span class="block text-fg-3">
                                  {[
                                    chart.scale ? `1:${chart.scale.toLocaleString()}` : "",
                                    chart.edition ? `ed. ${chart.edition}${chart.update ? `.${chart.update}` : ""}` : "",
                                    chart.date,
                                    chart.size != null ? encSize(chart.size) : "",
                                  ]
                                    .filter(Boolean)
                                    .join(" · ")}
                                </span>
                              </span>
                              <Show when={badge().text}>
                                <span
                                  class="shrink-0"
                                  classList={{
                                    "text-ok": badge().tone === "ok",
                                    "text-notice": badge().tone === "notice",
                                    "text-alarm": badge().tone === "alarm",
                                  }}
                                >
                                  {badge().text}
                                </span>
                              </Show>
                            </label>
                          </li>
                        );
                      }}
                    </For>
                    <Show when={shown().length > ROW_LIMIT}>
                      <li class="px-1 py-0.5 text-xs text-fg-3">
                        {shown().length - ROW_LIMIT} more — narrow the filter.
                      </li>
                    </Show>
                  </ul>

                  <Show when={summary().label}>
                    <p class="text-xs" classList={{ "text-notice": summary().needsConfirm }}>
                      {summary().label}
                    </p>
                  </Show>
                  <div class="flex flex-wrap gap-2">
                    <Button
                      variant="success"
                      disabled={
                        busy() || props.installHeld() || summary().download === 0
                      }
                      onClick={() => {
                        if (summary().needsConfirm && !confirmBig()) setConfirmBig(true);
                        else {
                          setConfirmBig(false);
                          void installSelected();
                        }
                      }}
                    >
                      {summary().needsConfirm && confirmBig() ? `Really download ${encSize(summary().bytes)}` : "Install selected"}
                    </Button>
                    <Show when={confirmBig()}>
                      <Button onClick={() => setConfirmBig(false)}>Cancel</Button>
                    </Show>
                    <Show when={updates().length > 0}>
                      <Button
                        variant="primary"
                        disabled={busy() || props.installHeld()}
                        onClick={updateAll}
                      >
                        Update {updates().length} installed
                      </Button>
                    </Show>
                    <Show when={summary().removable > 0}>
                      <Button
                        variant="tinted"
                        tone="alarm"
                        disabled={busy() || props.installHeld()}
                        onClick={removeSelected}
                      >
                        Remove {summary().removable}
                      </Button>
                    </Show>
                  </div>
                  <Show when={c().installed_elsewhere.length > 0}>
                    <p class="text-xs text-fg-3">
                      Also installed from {c().catalog.provider.name}, not in this catalogue:{" "}
                      {c().installed_elsewhere.length} charts.
                    </p>
                  </Show>
                </div>
              )}
            </Show>
          </>
        )}
      </Show>
      <Show when={note()}>
        <p class="text-xs text-fg-2">{note()}</p>
      </Show>
      <Show when={error()}>
        <p class="text-xs text-alarm">{error()}</p>
      </Show>
    </section>
  );
};

export default EncChartsSection;
