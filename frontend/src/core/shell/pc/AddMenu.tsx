// Add a value to a page or to the row: everything the boat has, searched as you
// type, then any SignalK path as a value of the user's own.

import { createMemo, createResource, createSignal, For, Show, type JSX } from "solid-js";
import Check from "lucide-solid/icons/check";
import { fitsRoom, isEnabled } from "../../chrome/bands";
import { updateWidget, type ChromeConfig, type WidgetSpec } from "../../chrome/config";
import type { Instrument } from "../../chrome/registry";
import { readablePath } from "../../chrome/skWidget";
import { UnitPicker } from "../../chrome/UnitPicker";
import type { SpecField, Widget } from "../../chrome/widget";
import { enumerateSignalKPaths, type SkPath } from "../../signalk";
import { addCard, addToRow, rowFull, STRIP_MAX } from "../config";
import type { ShellCtx } from "../ctx";
import { mintValue, type Place } from "./edit";
import { nameOf } from "./ui";

const PATHS_SHOWN = 40;

interface Draft {
  widget: Widget;
  initial: WidgetSpec;
  /** Fields already settled by picking a path. */
  skip?: string;
  title: string;
  units?: string;
}

const seat = (c: ChromeConfig, place: Place, id: string): ChromeConfig =>
  "tab" in place ? addCard(c, place.tab, id) : addToRow(c, place.row, id);

const listIn = (c: ChromeConfig, place: Place): readonly string[] =>
  "tab" in place ? (c.dashboard.tabs.find((t) => t.id === place.tab)?.order ?? []) : (c.shell?.strip ?? []);

export function AddMenu(p: { ctx: ShellCtx; place: Place; onAdded: (id: string) => void }): JSX.Element {
  const { ctx, place } = p;
  const [query, setQuery] = createSignal("");
  const [draft, setDraft] = createSignal<Draft | null>(null);
  const [paths] = createResource(enumerateSignalKPaths);
  const words = createMemo(() => query().trim().toLowerCase());
  const has = (id: string): boolean => listIn(ctx.chrome(), place).includes(id) && isEnabled(ctx.chrome(), id);
  const full = (): boolean => !("tab" in place) && rowFull(ctx.chrome(), place.row);

  const known = createMemo((): Instrument[] => {
    const cfg = ctx.chrome();
    const out: Instrument[] = [];
    const add = (i: Instrument | undefined): void => {
      if (i && !out.some((x) => x.id === i.id)) out.push(i);
    };
    for (const f of ctx.reg.features)
      for (const i of f.instruments ?? []) if (!(i.desktopOnly && cfg.pointerCoarse)) add(i);
    // One that draws itself has nothing to say in a row.
    for (const w of ctx.widgetReg.statics) if ("tab" in place || !w.render) add(ctx.reg.byId(w.id));
    for (const id of Object.keys(cfg.dashboard.widgets)) add(ctx.reg.byId(id));
    return out.filter((i) => fitsRoom(i, "tab" in place ? "board" : "strip"));
  });
  const values = createMemo(() => {
    const q = words();
    if (!q) return known();
    return known().filter((i) =>
      [nameOf(i), i.label, i.short, i.graphics?.code ?? ""].some((s) => s.toLowerCase().includes(q)),
    );
  });
  const sk = createMemo(() => ctx.widgetReg.byKind("sk"));
  const found = createMemo((): SkPath[] => {
    const q = words();
    return q ? (paths() ?? []).filter((x) => x.path.toLowerCase().includes(q)).slice(0, PATHS_SHOWN) : [];
  });
  /** A path the boat has not reported can still be asked for. */
  const typed = (): string | undefined => {
    const q = query().trim();
    return q.includes(".") && !/\s/.test(q) && !(paths() ?? []).some((x) => x.path === q) ? q : undefined;
  };

  const put = (id: string): void => {
    ctx.setChrome((c) => seat(c, place, id));
    p.onAdded(id);
  };
  const create = (w: Widget, spec: WidgetSpec): void => {
    let id = "";
    ctx.setChrome((c) => {
      const m = mintValue(c, w.id, w.idPrefix!, spec);
      id = m.id;
      return seat(m.cfg, place, id);
    });
    w.onCommit?.(spec);
    setDraft(null);
    setQuery("");
    p.onAdded(id);
  };
  const pick = (path: string, units?: string): void => {
    const widget = sk();
    if (widget) setDraft({ widget, initial: { path, label: readablePath(path) }, skip: "path", title: path, units });
  };

  return (
    <Show
      when={draft()}
      fallback={
        <>
          <div class="pc-find">
            <input
              type="text"
              placeholder="Search, or type a SignalK path"
              aria-label="Search for a value"
              autocomplete="off"
              spellcheck={false}
              value={query()}
              onInput={(e) => setQuery(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key !== "Enter") return;
                e.currentTarget.closest(".pc-pop")?.querySelector<HTMLElement>(".pc-line:not([disabled])")?.click();
              }}
            />
          </div>
          <Show when={full()}>
            <p class="pc-note">The row is full ({STRIP_MAX} values). Remove one first.</p>
          </Show>
          <For each={values()}>
            {(i) => (
              <button type="button" class="pc-line" disabled={has(i.id) || full()} onClick={() => put(i.id)}>
                <span class="pc-grow">{nameOf(i)}</span>
                <Show when={has(i.id)} fallback={<kbd>{i.graphics?.code ?? ""}</kbd>}>
                  <Check size={15} aria-label="already here" />
                </Show>
              </button>
            )}
          </For>
          <Show when={sk()}>
            <h5>From SignalK</h5>
            <Show when={typed()}>
              {(path) => (
                <button type="button" class="pc-line" disabled={full()} onClick={() => pick(path())}>
                  <span class="pc-grow">Use “{path()}”</span>
                </button>
              )}
            </Show>
            <For each={found()}>
              {(x) => (
                <button type="button" class="pc-line pc-path" title={x.path} disabled={full()} onClick={() => pick(x.path, x.units)}>
                  <span class="pc-grow">
                    {readablePath(x.path)}
                    <em>{x.path}</em>
                  </span>
                  <kbd>{x.units ?? ""}</kbd>
                </button>
              )}
            </For>
            <Show when={!found().length && !typed()}>
              <p class="pc-note">
                {paths.loading
                  ? "Asking the boat…"
                  : !paths()?.length
                    ? "The boat has sent no list. Type a whole path to use it anyway."
                    : words()
                      ? "Nothing with that name."
                      : `Type to search ${paths()!.length} more values.`}
              </p>
            </Show>
          </Show>
          <For each={ctx.widgetReg.parameterized.filter((w) => w.id !== "sk")}>
            {(w) => (
              <button type="button" class="pc-line" disabled={full()} onClick={() => setDraft({ widget: w, initial: {}, title: w.label })}>
                <span class="pc-grow">{w.label}…</span>
              </button>
            )}
          </For>
        </>
      }
    >
      {(d) => (
        <ValueForm
          fields={d().widget.spec.filter((f) => f.key !== d().skip)}
          initial={d().initial}
          title={d().title}
          units={d().units}
          yes="Add"
          no="Back"
          onNo={() => setDraft(null)}
          onYes={(spec) => create(d().widget, spec)}
        />
      )}
    </Show>
  );
}

/** Change a value of the user's own. */
export function ValueSettings(p: { ctx: ShellCtx; id: string; widget: Widget; close: () => void }): JSX.Element {
  return (
    <ValueForm
      fields={p.widget.spec}
      initial={p.ctx.chrome().dashboard.widgets[p.id]?.spec ?? {}}
      yes="Save"
      no="Cancel"
      onNo={p.close}
      onYes={(spec) => {
        p.ctx.setChrome((c) => updateWidget(c, p.id, spec));
        p.widget.onCommit?.(spec);
        p.close();
      }}
    />
  );
}

/** Blank optional fields are left out, so the value derives them itself. */
export function cleanSpec(fields: readonly SpecField[], initial: WidgetSpec, draft: Record<string, string>): WidgetSpec {
  const spec: WidgetSpec = { ...initial };
  for (const f of fields) {
    const raw = (draft[f.key] ?? "").trim();
    delete spec[f.key];
    if (raw === "") continue;
    if (f.type !== "number") spec[f.key] = raw;
    else if (Number.isFinite(Number(raw))) spec[f.key] = Math.max(0, Math.trunc(Number(raw)));
  }
  return spec;
}

function ValueForm(p: {
  fields: readonly SpecField[];
  initial: WidgetSpec;
  title?: string;
  units?: string;
  yes: string;
  no: string;
  onYes: (spec: WidgetSpec) => void;
  onNo: () => void;
}): JSX.Element {
  const seed = Object.fromEntries(p.fields.map((f) => [f.key, String(p.initial[f.key] ?? f.default ?? "")]));
  const [draft, setDraft] = createSignal<Record<string, string>>(seed);
  const set = (k: string, v: string): void => void setDraft((d) => ({ ...d, [k]: v }));
  const ready = (): boolean => p.fields.every((f) => !f.required || (draft()[f.key] ?? "").trim() !== "");
  const label = (f: SpecField): string => f.label.charAt(0) + f.label.slice(1).toLowerCase();
  let form!: HTMLFormElement;
  queueMicrotask(() => form?.querySelector("input")?.focus());
  return (
    <form
      ref={form}
      class="pc-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (ready()) p.onYes(cleanSpec(p.fields, p.initial, draft()));
      }}
    >
      <Show when={p.title}>
        <p class="pc-note" title={p.title}>
          {p.title}
        </p>
      </Show>
      <For each={p.fields}>
        {(f) => (
          <label>
            <span>{label(f)}</span>
            <Show
              when={f.type === "unit"}
              fallback={
                <input
                  type={f.type === "number" ? "number" : "text"}
                  min={f.type === "number" ? "0" : undefined}
                  placeholder={f.placeholder}
                  value={draft()[f.key] ?? ""}
                  onInput={(e) => set(f.key, e.currentTarget.value)}
                />
              }
            >
              <UnitPicker
                path={draft()[f.pathKey ?? "path"] ?? String(p.initial[f.pathKey ?? "path"] ?? "")}
                siUnits={p.units}
                value={draft()[f.key] ?? ""}
                placeholder={f.placeholder}
                onChange={(v) => set(f.key, v)}
                class=""
              />
            </Show>
          </label>
        )}
      </For>
      <div class="pc-btns">
        <button type="button" class="pc-b" onClick={() => p.onNo()}>
          {p.no}
        </button>
        <button type="submit" class="pc-b pc-main" disabled={!ready()}>
          {p.yes}
        </button>
      </div>
    </form>
  );
}
