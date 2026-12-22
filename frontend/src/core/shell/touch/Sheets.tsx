// What slides up inside the dashboard while it is being changed: every value
// there is to add, the pages, the saved layouts, and a user-made value's form.

import ArrowDown from "lucide-solid/icons/arrow-down";
import ArrowUp from "lucide-solid/icons/arrow-up";
import Check from "lucide-solid/icons/check";
import Copy from "lucide-solid/icons/copy";
import Pencil from "lucide-solid/icons/pencil";
import Trash2 from "lucide-solid/icons/trash-2";
import X from "lucide-solid/icons/x";
import { createEffect, createMemo, createResource, createSignal, For, on, onCleanup, onMount, Show, Switch, Match, untrack, type Component, type JSX } from "solid-js";
import {
  addTab, applyArrangement, arrangementFromChrome, mintWidgetId, moveTab, removeTab, removeWidget, renameTab, updateWidget,
  type ChromeConfig, type WidgetSpec,
} from "../../chrome/config";
import { readablePath } from "../../chrome/skWidget";
import { UnitPicker } from "../../chrome/UnitPicker";
import { findsAll } from "../find";
import type { Widget } from "../../chrome/widget";
import { createLayouts, layoutNameError, type Layout } from "../../profiles";
import { fetchSignalKPaths } from "../../signalk";
import { addCard, addToRow, removeCard, removeFromRow, setSize } from "../config";
import { createMotion } from "../motion";
import { ValueCard } from "../values";
import type { Sheet, Touch } from "./touch";

const PATHS_SHOWN = 30;

/* ---- the user's own values ---- */

/** A blank optional field is left out, so the value works it out itself. */
export function cleanSpec(fields: Widget["spec"], draft: Record<string, string>): WidgetSpec {
  const spec: WidgetSpec = {};
  for (const f of fields) {
    const raw = (draft[f.key] ?? "").trim();
    if (raw === "") continue;
    if (f.type !== "number") spec[f.key] = raw;
    else if (Number.isFinite(Number(raw))) spec[f.key] = Math.max(0, Math.trunc(Number(raw)));
  }
  return spec;
}

/** Makes a value of the user's own and puts it on a page or the shelf. */
export function addOwn(c: ChromeConfig, place: Sheet, w: Widget, spec: WidgetSpec): ChromeConfig {
  const id = mintWidgetId(c, w.idPrefix!);
  const made: ChromeConfig = { ...c, dashboard: { ...c.dashboard, widgets: { ...c.dashboard.widgets, [id]: { kind: w.id, spec } } } };
  return put(made, place, id);
}
const put = (c: ChromeConfig, place: Sheet, id: string): ChromeConfig =>
  place.kind === "add" ? addCard(c, place.tab, id) : place.kind === "shelf" ? addToRow(c, "shelf", id) : c;

/** Deletes it for good, wherever it stands. */
export function forget(c: ChromeConfig, id: string): ChromeConfig {
  let out = removeFromRow(removeFromRow(c, "shelf", id), "strip", id);
  for (const t of c.dashboard.tabs) out = setSize(out, t.id, id, "S");
  return removeWidget(out, id);
}

const LABELS: Record<string, string> = { path: "SignalK path", label: "Name", unit: "Unit", decimals: "Decimals" };

const SpecForm: Component<{ widget: Widget; initial: WidgetSpec; units?: string; hide?: string; submit: string; onSubmit: (s: WidgetSpec) => void; onCancel: () => void }> = (p) => {
  const seed: Record<string, string> = {};
  for (const f of p.widget.spec) seed[f.key] = String(p.initial[f.key] ?? f.default ?? "");
  const [draft, setDraft] = createSignal(seed);
  const set = (k: string, v: string) => setDraft((d) => ({ ...d, [k]: v }));
  const ready = () => p.widget.spec.every((f) => !f.required || (draft()[f.key] ?? "").trim() !== "");
  return (
    <form
      class="ts-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (ready()) p.onSubmit(cleanSpec(p.widget.spec, draft()));
      }}
    >
      <For each={p.widget.spec.filter((f) => f.key !== p.hide)}>
        {(f) => (
          <label>
            {LABELS[f.key] ?? f.label.charAt(0) + f.label.slice(1).toLowerCase()}
            <Show
              when={f.type === "unit"}
              fallback={
                <input
                  type={f.type === "number" ? "number" : "text"}
                  inputmode={f.type === "number" ? "numeric" : undefined}
                  min={f.type === "number" ? "0" : undefined}
                  autocomplete="off"
                  value={draft()[f.key] ?? ""}
                  placeholder={f.placeholder}
                  onInput={(e) => set(f.key, e.currentTarget.value)}
                />
              }
            >
              <UnitPicker class="ts-in-f" path={draft()[f.pathKey ?? "path"] ?? ""} siUnits={p.units} value={draft()[f.key] ?? ""} placeholder={f.placeholder} onChange={(v) => set(f.key, v)} />
            </Show>
          </label>
        )}
      </For>
      <div class="ts-row">
        <button type="submit" class="ts-btn ts-on" disabled={!ready()}>
          {p.submit}
        </button>
        <button type="button" class="ts-btn" onClick={() => p.onCancel()}>
          Cancel
        </button>
      </div>
    </form>
  );
};

/* ---- add ---- */

const AddSheet: Component<{ t: Touch; place: Sheet & { kind: "add" | "shelf" }; onDone: () => void }> = (p) => {
  const { t, place } = p;
  const [query, setQuery] = createSignal("");
  const [draft, setDraft] = createSignal<{ widget: Widget; spec: WidgetSpec; units?: string; hide?: string } | null>(null);
  const [paths] = createResource(fetchSignalKPaths);
  const sk = () => t.ctx.widgetReg.byKind("sk");

  const all = createMemo(() => {
    const c = t.ctx.chrome();
    const out = new Set<string>();
    for (const f of t.ctx.reg.features) for (const i of f.instruments ?? []) if (t.known(i.id)) out.add(i.id);
    for (const w of t.ctx.widgetReg.statics) if (t.known(w.id)) out.add(w.id);
    for (const id of Object.keys(c.dashboard.widgets)) if (t.known(id)) out.add(id);
    if (place.kind === "shelf") for (const id of out) if (untrack(() => t.ctx.reg.byId(id))?.needsRoom === "board") out.delete(id);
    return [...out];
  }, [], { equals: (a, b) => a.length === b.length && a.every((x, i) => x === b[i]) });
  const here = (id: string) =>
    place.kind === "shelf" ? t.shelf().includes(id) : !!t.ctx.chrome().dashboard.tabs.find((x) => x.id === place.tab)?.order.includes(id);
  const full = () => place.kind === "shelf" && t.shelfFull();
  const matches = (id: string): boolean => {
    const q = query().trim().toLowerCase();
    if (!q) return true;
    const i = untrack(() => t.ctx.reg.byId(id));
    return findsAll(q, [t.nameOf(id), i?.label, i?.short, i?.graphics?.code]);
  };
  const found = createMemo(() => {
    const q = query().trim().toLowerCase();
    return q ? (paths() ?? []).filter((x) => findsAll(q, [x.path])).slice(0, PATHS_SHOWN) : [];
  });
  /** A path the boat has not told us about can still be asked for. */
  const typed = (): string | undefined => {
    const q = query().trim();
    return q.includes(".") && !/\s/.test(q) && !found().some((x) => x.path === q) ? q : undefined;
  };
  const pick = (path: string, units?: string): void => {
    const widget = sk();
    if (widget) setDraft({ widget, spec: { path, label: readablePath(path) }, units, hide: "path" });
  };
  const add = (id: string): void => {
    (place.kind === "shelf" ? t.changeShelf : t.ctx.setChrome)((c) => put(c, place, id));
    p.onDone();
  };

  const Choice: Component<{ id: string }> = (q) => {
    const inst = t.inst(q.id);
    const [built, setBuilt] = createSignal(false);
    onCleanup(t.ahead.add(() => setBuilt(true), () => 0));
    return (
      <button type="button" class="ts-pick" style={{ width: `${t.L().cw}px`, height: `${t.L().ch}px` }} hidden={!matches(q.id)} disabled={here(q.id) || full()} aria-label={here(q.id) ? `${t.nameOf(q.id)}, already there` : `Add ${t.nameOf(q.id)}`} onClick={() => add(q.id)}>
        <Show when={built() && inst()} fallback={<span>{t.nameOf(q.id)}</span>}>
          {(i) => <ValueCard inst={i()} size="S" form="card" w={t.L().cw} h={t.L().ch} active={() => matches(q.id)} chrome={t.chrome} widgetReg={t.ctx.widgetReg} />}
        </Show>
        <Show when={here(q.id)}>
          <i class="ts-here">
            <Check size={16} />
          </i>
        </Show>
      </button>
    );
  };
  onMount(() => t.ahead.hurry(0));

  return (
    <Show
      when={draft()}
      keyed
      fallback={
        <>
          <Show when={full()}>
            <p class="ts-note">The shelf is full, {t.shelfMax()} values. Take one off first.</p>
          </Show>
          <div class="ts-find">
            <input type="text" aria-label="Search, or type a SignalK path" placeholder="Search, or type a SignalK path" autocomplete="off" autocapitalize="off" spellcheck={false} value={query()} onInput={(e) => setQuery(e.currentTarget.value)} />
          </div>
          <Show when={sk() && (typed() || found().length)}>
            <div class="ts-paths">
              <Show when={typed()}>
                {(path) => (
                  <button type="button" disabled={full()} onClick={() => pick(path())}>
                    Use “{path()}”
                  </button>
                )}
              </Show>
              <For each={found()}>
                {(x) => (
                  <button type="button" disabled={full()} onClick={() => pick(x.path, x.units)}>
                    {x.path}
                    <Show when={x.units}>
                      <small>{x.units}</small>
                    </Show>
                  </button>
                )}
              </For>
            </div>
          </Show>
          <div class="ts-picks" style={{ gap: `${t.L().gap}px` }}>
            <For each={all()}>{(id) => <Choice id={id} />}</For>
          </div>
          <For each={t.ctx.widgetReg.parameterized.filter((w) => w.id !== "sk")}>
            {(w) => (
              <button type="button" class="ts-btn" disabled={full()} onClick={() => setDraft({ widget: w, spec: {} })}>
                New: {w.label}
              </button>
            )}
          </For>
        </>
      }
    >
      {(d) => (
        <>
          <Show when={d.hide}>
            <p class="ts-note">{String(d.spec[d.hide!])}</p>
          </Show>
          <SpecForm
            widget={d.widget}
            initial={d.spec}
            units={d.units}
            hide={d.hide}
            submit="Add"
            onCancel={() => setDraft(null)}
            onSubmit={(s) => {
              // The path was picked, not typed in this form, but belongs to it.
              const spec = d.hide ? { ...s, [d.hide]: d.spec[d.hide] } : s;
              (place.kind === "shelf" ? t.changeShelf : t.ctx.setChrome)((c) => addOwn(c, place, d.widget, spec));
              d.widget.onCommit?.(spec);
              p.onDone();
            }}
          />
        </>
      )}
    </Show>
  );
};

/* ---- pages and layouts ---- */

const NameField: Component<{ value: string; label: string; onSave: (v: string) => void; onCancel: () => void }> = (p) => {
  const [v, setV] = createSignal(p.value);
  const save = () => (v().trim() ? p.onSave(v().trim()) : p.onCancel());
  return (
    <>
      <input
        ref={(el) => queueMicrotask(() => (el.focus(), el.select()))}
        type="text"
        aria-label={p.label}
        value={v()}
        onInput={(e) => setV(e.currentTarget.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") save();
          else if (e.key === "Escape") {
            e.stopPropagation();
            p.onCancel();
          }
        }}
      />
      <button type="button" class="ts-ib ts-on" aria-label="Save the name" onClick={save}>
        <Check size={20} />
      </button>
    </>
  );
};

/** A second press for what cannot be undone. */
const Sure: Component<{ text: string; yes: string; onYes: () => void; onNo: () => void }> = (p) => (
  <div class="ts-sure" role="alertdialog" aria-label={p.text}>
    <span>{p.text}</span>
    <button type="button" class="ts-btn ts-red" onClick={() => p.onYes()}>
      {p.yes}
    </button>
    <button type="button" class="ts-btn" ref={(el) => queueMicrotask(() => el.focus())} onClick={() => p.onNo()}>
      Keep
    </button>
  </div>
);

const PagesSheet: Component<{ t: Touch }> = (p) => {
  const { t } = p;
  const [armed, setArmed] = createSignal("");
  const label = (id: string) => t.ctx.chrome().dashboard.tabs.find((x) => x.id === id)?.label ?? "";
  return (
    <>
      <ul class="ts-list">
        <For each={t.tabs()}>
          {(id, i) => (
            <li>
              <Switch
                fallback={
                  <>
                    <button type="button" class="ts-name" classList={{ "ts-cur": t.page() === id }} onClick={() => (t.setPage(id), t.setSheet(null))}>
                      {label(id)}
                    </button>
                    <button type="button" class="ts-ib" aria-label={`Rename ${label(id)}`} onClick={() => setArmed(`name:${id}`)}><Pencil size={18} /></button>
                    <button type="button" class="ts-ib" aria-label={`Move ${label(id)} earlier`} disabled={i() === 0} onClick={() => t.ctx.setChrome((c) => moveTab(c, id, -1))}><ArrowUp size={19} /></button>
                    <button type="button" class="ts-ib" aria-label={`Move ${label(id)} later`} disabled={i() === t.tabs().length - 1} onClick={() => t.ctx.setChrome((c) => moveTab(c, id, 1))}><ArrowDown size={19} /></button>
                    <button type="button" class="ts-ib" aria-label={`Remove ${label(id)}`} disabled={t.tabs().length < 2} onClick={() => setArmed(`del:${id}`)}><Trash2 size={18} /></button>
                  </>
                }
              >
                <Match when={armed() === `name:${id}`}>
                  <NameField
                    value={label(id)}
                    label="Page name"
                    onCancel={() => setArmed("")}
                    onSave={(v) => {
                      t.ctx.setChrome((c) => renameTab(c, id, v));
                      setArmed("");
                    }}
                  />
                </Match>
                <Match when={armed() === `del:${id}`}>
                  <Sure
                    text={`Remove the page ${label(id)}?`}
                    yes="Remove"
                    onNo={() => setArmed("")}
                    onYes={() => {
                      setArmed("");
                      t.ctx.setChrome((c) => removeTab(c, id));
                    }}
                  />
                </Match>
              </Switch>
            </li>
          )}
        </For>
      </ul>
      <button
        type="button"
        class="ts-btn ts-wide"
        onClick={() => {
          t.ctx.setChrome((c) => addTab(c, `Page ${c.dashboard.tabs.length + 1}`));
          const id = t.tabs().at(-1)!;
          t.setPage(id);
          setArmed(`name:${id}`);
        }}
      >
        Add a page
      </button>
      <h3>Saved layouts</h3>
      <LayoutList t={t} />
    </>
  );
};

const LayoutList: Component<{ t: Touch }> = (p) => {
  const { t } = p;
  const store = createLayouts();
  const [name, setName] = createSignal("");
  const [armed, setArmed] = createSignal("");
  const names = () => store.layouts().map((l) => l.name);
  const wrong = () => (name().trim() ? layoutNameError(name().trim()) : null);
  const save = async (): Promise<void> => {
    const n = name().trim();
    if (!n || wrong() || store.busy()) return;
    if (names().includes(n) && armed() !== "over") return void setArmed("over");
    await store.save(n, arrangementFromChrome(t.ctx.chrome()));
    setArmed("");
  };
  const use = (l: Layout): void => {
    t.ctx.setChrome((c) => applyArrangement(c, l.arrangement, t.ctx.reg));
    setName(l.name);
  };
  const copyName = (of: string): string => {
    for (let n = 1; ; n++) {
      const s = n === 1 ? `${of} copy` : `${of} copy ${n}`;
      if (!names().includes(s)) return s;
    }
  };
  return (
    <>
      <Show when={store.offline()}>
        <p class="ts-note">Layouts are kept on the boat's server, which does not answer.</p>
      </Show>
      <ul class="ts-list">
        <For each={store.layouts()}>
          {(l) => (
            <li>
              <Switch
                fallback={
                  <>
                    <button type="button" class="ts-name" aria-label={`Use the layout ${l.name}`} onClick={() => use(l)}>
                      {l.name}
                    </button>
                    <button type="button" class="ts-ib" aria-label={`Rename ${l.name}`} onClick={() => setArmed(`name:${l.name}`)}><Pencil size={18} /></button>
                    <button type="button" class="ts-ib" aria-label={`Copy ${l.name}`} onClick={() => void store.duplicate(l, copyName(l.name))}><Copy size={18} /></button>
                    <button type="button" class="ts-ib" aria-label={`Delete ${l.name}`} onClick={() => setArmed(`del:${l.name}`)}><Trash2 size={18} /></button>
                  </>
                }
              >
                <Match when={armed() === `name:${l.name}`}>
                  <NameField value={l.name} label="Layout name" onCancel={() => setArmed("")} onSave={(v) => void store.rename(l, v).then(() => setArmed(""))} />
                </Match>
                <Match when={armed() === `del:${l.name}`}>
                  <Sure text={`Delete ${l.name}?`} yes="Delete" onNo={() => setArmed("")} onYes={() => void store.remove(l).then(() => setArmed(""))} />
                </Match>
              </Switch>
            </li>
          )}
        </For>
      </ul>
      <form
        class="ts-find"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <input
          type="text"
          aria-label="Name for this layout"
          placeholder="Save this layout as…"
          autocomplete="off"
          value={name()}
          onInput={(e) => {
            setName(e.currentTarget.value);
            setArmed("");
          }}
        />
        <button type="submit" class="ts-btn ts-on" disabled={!name().trim() || !!wrong() || store.busy()}>
          {armed() === "over" ? "Replace it?" : "Save"}
        </button>
      </form>
      <Show when={wrong() ?? store.error()}>
        <p class="ts-note ts-warn">{wrong() ?? store.error()}</p>
      </Show>
      <Show when={store.status()}>
        <p class="ts-note" role="status">{store.status()}</p>
      </Show>
    </>
  );
};

/* ---- the sheet itself ---- */

export const Sheets: Component<{ t: Touch }> = (p) => {
  const { t } = p;
  const m = createMotion(0, { stiffness: 320, damping: 35 });
  onCleanup(() => m.dispose());
  // What is drawn: it stays until the sheet is out of sight.
  const [shown, setShown] = createSignal<Sheet | null>(null);
  const [opener, setOpener] = createSignal<HTMLElement | null>(null);
  createEffect(
    on(t.sheet, (s, was) => {
      if (s) {
        if (!was) setOpener(document.activeElement instanceof HTMLElement ? document.activeElement : null);
        setShown(s);
      }
      if (!!s === !!was) return;
      void m.to(s ? 1 : 0).then(() => {
        if (untrack(t.sheet) || m.value() !== 0) return;
        setShown(null);
        const o = opener();
        if (o?.isConnected && document.activeElement === document.body) o.focus({ preventScroll: true });
      });
    }),
  );
  const done = (s: Sheet): void => {
    t.setSheet(null);
    if (s.kind === "shelf") t.open(false);
  };
  const title = (s: Sheet): string =>
    s.kind === "add"
      ? `Add to ${t.ctx.chrome().dashboard.tabs.find((x) => x.id === s.tab)?.label ?? ""}`
      : s.kind === "shelf"
        ? "Add to the shelf"
        : s.kind === "pages"
          ? "Pages"
          : `Change ${t.nameOf(s.id)}`;
  const body = (s: Sheet): JSX.Element => {
    if (s.kind === "add" || s.kind === "shelf") return <AddSheet t={t} place={s} onDone={() => done(s)} />;
    if (s.kind === "pages") return <PagesSheet t={t} />;
    const w = t.ctx.chrome().dashboard.widgets[s.id];
    const kind = w && t.ctx.widgetReg.byKind(w.kind);
    if (!kind) return null;
    return (
      <SpecForm
        widget={kind}
        initial={w.spec}
        submit="Save"
        onCancel={() => done(s)}
        onSubmit={(spec) => {
          t.ctx.setChrome((c) => updateWidget(c, s.id, spec));
          kind.onCommit?.(spec);
          done(s);
        }}
      />
    );
  };
  return (
    <Show when={shown()} keyed>
      {(s) => (
        <div
          ref={(el) => {
            onCleanup(m.track(el, (v) => ({ transform: `translateY(${((1 - v) * 102).toFixed(3)}%)` })));
            onMount(() => el.querySelector<HTMLElement>("[data-first]")?.focus({ preventScroll: true }));
          }}
          class="ts-sheet"
          role="dialog"
          aria-label={title(s)}
          inert={!t.sheet()}
          style={{ width: `${t.L().panel.w}px`, "padding-bottom": `${t.L().padBottom + 12}px`, "padding-top": `${t.L().phone ? 20 : t.L().head.top}px` }}
        >
          <header>
            <h2>{title(s)}</h2>
            <button type="button" class="ts-ib" data-first aria-label="Close" onClick={() => done(s)}>
              <X size={22} />
            </button>
          </header>
          <div class="ts-sheet-b">{untrack(() => body(s))}</div>
        </div>
      )}
    </Show>
  );
};

/** Asked before a value the user made goes away. */
export const AskRemove: Component<{ t: Touch }> = (p) => {
  const { t } = p;
  return (
    <Show when={t.ask()} keyed>
      {(a) => (
        <div class="ts-ask" onClick={(e) => e.target === e.currentTarget && t.setAsk(null)}>
          <div role="alertdialog" aria-label={`Remove ${t.nameOf(a.id)}`}>
            <h2>{t.nameOf(a.id)}</h2>
            <p>You made this value yourself. Deleting it takes it off every page and the shelf.</p>
            <button type="button" class="ts-btn ts-wide" onClick={() => (t.setAsk(null), t.ctx.setChrome((c) => removeCard(c, a.tab, a.id)))}>
              Take it off this page
            </button>
            <button type="button" class="ts-btn ts-wide ts-red" onClick={() => (t.setAsk(null), t.ctx.setChrome((c) => forget(c, a.id)))}>
              Delete it
            </button>
            <button type="button" class="ts-btn ts-wide" ref={(el) => queueMicrotask(() => el.focus())} onClick={() => t.setAsk(null)}>
              Keep it
            </button>
          </div>
        </div>
      )}
    </Show>
  );
};
