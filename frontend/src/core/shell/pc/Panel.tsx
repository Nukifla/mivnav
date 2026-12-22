// The dashboard beside the chart: slides as one piece with `ctx.open`. Its edge
// follows the mouse by transform; the cards are packed anew only when another
// column fits, and when the edge is let go.

import { createEffect, createMemo, createSignal, For, on, onCleanup, onMount, Show, untrack, type JSX } from "solid-js";
import LayoutIcon from "lucide-solid/icons/layout-panel-left";
import Plus from "lucide-solid/icons/plus";
import { addTab, moveTab, removeTab, renameTab, type ChromeConfig } from "../../chrome/config";
import { AddMenu } from "./AddMenu";
import { bindGesture, type Gesture } from "./gesture";
import { Layouts } from "./Layouts";
import { clampWidth, columnsFor, NAV_H, pcLayout, stepBefore, WIDTH_DEFAULT, widthRange } from "./layout";
import { Page, type TabBox } from "./Page";
import { Menu } from "./Popup";
import { bindRowDrag } from "./rowDrag";
import { pcPanelWidth, setPcPanelWidth } from "./state";
import { atEvent, sameIds, type Ui } from "./ui";

const KEY_STEP = 20;

/** `moveTab` goes one step at a time. */
export function moveTabBefore(cfg: ChromeConfig, id: string, before: string | null): ChromeConfig {
  const ids = cfg.dashboard.tabs.map((t) => t.id);
  const from = ids.indexOf(id);
  if (from < 0 || id === before) return cfg;
  const rest = ids.filter((x) => x !== id);
  const to = before === null || !rest.includes(before) ? rest.length : rest.indexOf(before);
  let next = cfg;
  for (let i = from; i !== to; i += Math.sign(to - from)) next = moveTab(next, id, to > from ? 1 : -1);
  return next;
}

export function Panel(p: { ui: Ui }): JSX.Element {
  const { ui } = p;
  const { ctx, state } = ui;
  let outer!: HTMLElement;
  let inner!: HTMLDivElement;
  let edge!: HTMLDivElement;
  let layer!: HTMLDivElement;
  let addButton!: HTMLButtonElement;

  const fitted = createMemo(() => pcLayout(ctx.size(), pcPanelWidth()).panel);
  /** Set only while the edge is dragged past a column. */
  const [draft, setDraft] = createSignal<number | null>(null);
  const width = createMemo(() => draft() ?? fitted().w);
  const viewH = createMemo(() => Math.max(0, fitted().h - NAV_H));
  const pageIds = createMemo(() => ctx.chrome().dashboard.tabs.map((t) => t.id), [], { equals: sameIds });
  const labelOf = (id: string): string => ctx.chrome().dashboard.tabs.find((t) => t.id === id)?.label ?? "";

  createEffect(() => {
    const w = width();
    outer.style.width = `${w}px`;
    // One pixel more hides the line on its edge too.
    onCleanup(ctx.open.track(outer, (v) => ({ transform: `translate3d(${+((1 - v) * (w + 1)).toFixed(2)}px, 0, 0)` })));
  });
  createEffect(on(ctx.request, (r) => r && state.setPage(r.tab)));
  createEffect(() => {
    if (!ctx.isOpen()) state.setEditing(false);
  });
  createEffect(on([ctx.isOpen, state.page], () => ui.queue.kick(), { defer: true }));

  /* ---- the edge ---- */

  let gesture: Gesture | undefined;
  onMount(() => {
    let w0 = 0;
    let live = 0;
    const follow = (to: number): void => {
      live = clampWidth(to, ctx.size().w);
      if (columnsFor(live) !== columnsFor(width())) setDraft(live);
      inner.style.transform = `translate3d(${width() - live}px, 0, 0)`;
    };
    const end = (): void => {
      setDraft(null);
      inner.style.transform = "";
      inner.style.willChange = "";
      outer.classList.remove("pc-pulled");
    };
    gesture = bindGesture(edge, {
      axis: "x",
      slop: 2,
      onStart() {
        w0 = live = fitted().w;
        inner.style.willChange = "transform";
        outer.classList.add("pc-pulled");
      },
      onMove: (d) => follow(w0 - d.dx),
      onEnd() {
        setDraft(live); // no moment with the old width in between
        setPcPanelWidth(live);
        end();
      },
      onCancel: end,
    });
    onCleanup(() => gesture?.off());
  });
  createEffect(on(ctx.size, () => gesture?.cancel(), { defer: true }));
  const onEdgeKey = (e: KeyboardEvent): void => {
    const by = e.key === "ArrowLeft" ? KEY_STEP : e.key === "ArrowRight" ? -KEY_STEP : 0;
    if (!by) return;
    e.preventDefault();
    e.stopPropagation();
    setPcPanelWidth(clampWidth(fitted().w + by, ctx.size().w));
  };

  /* ---- pages ---- */

  const [naming, setNaming] = createSignal<string | null>(null);
  const [target, setTarget] = createSignal<string | null>(null);
  createEffect(() => {
    if (!state.editing()) setNaming(null);
  });
  const tabEls = new Map<string, HTMLElement>();
  const tabBoxes = (): TabBox[] => pageIds().flatMap((id) => {
    const el = tabEls.get(id);
    return el ? [{ id, el }] : [];
  });
  const newPage = (): void => {
    ctx.setChrome((c) => addTab(c, `Page ${c.dashboard.tabs.length + 1}`));
    const id = pageIds().at(-1)!;
    state.setPage(id);
    setNaming(id);
  };
  const onTabKey = (e: KeyboardEvent, id: string): void => {
    const all = pageIds();
    const i = all.indexOf(id);
    const to = { ArrowLeft: i - 1, ArrowRight: i + 1, Home: 0, End: all.length - 1 }[e.key];
    if (to === undefined || e.ctrlKey || e.metaKey || e.altKey) return;
    e.preventDefault();
    e.stopPropagation();
    const next = all[(to + all.length) % all.length]!;
    state.setPage(next);
    tabEls.get(next)?.focus();
  };
  const tabMenu = (e: MouseEvent, id: string): void => {
    e.preventDefault();
    const all = pageIds();
    const move = (dir: -1 | 1) => {
      const before = stepBefore(all, id, dir);
      return before === undefined ? undefined : () => ctx.setChrome((c) => moveTabBefore(c, id, before));
    };
    const empty = !ctx.chrome().dashboard.tabs.find((t) => t.id === id)?.order.length;
    ui.open({
      at: atEvent(e, e.currentTarget as HTMLElement),
      label: `Page ${labelOf(id)}`,
      role: "menu",
      body: () => (
        <Menu
          close={ui.close}
          entries={[
            {
              label: "Rename",
              run: () => {
                state.setPage(id);
                state.setEditing(true);
                setNaming(id);
              },
            },
            { label: "Move left", run: move(-1) },
            { label: "Move right", run: move(1) },
            null,
            {
              label: "Remove page",
              confirm: empty ? undefined : "Remove it and its cards?",
              run: all.length > 1 ? () => ctx.setChrome((c) => removeTab(c, id)) : undefined,
            },
          ]}
        />
      ),
    });
  };
  const openAdd = (): void => {
    const tab = state.page();
    if (!tab) return;
    ui.open({
      at: { opener: addButton, right: true },
      label: "Add a value",
      role: "dialog",
      width: 290,
      focus: true,
      body: () => <AddMenu ctx={ctx} place={{ tab }} onAdded={() => {}} />,
    });
  };

  function Tab(q: { id: string }): JSX.Element {
    let el!: HTMLButtonElement;
    const on = (): boolean => state.page() === q.id;
    onMount(() => {
      tabEls.set(q.id, el);
      const g = bindRowDrag({
        el,
        id: q.id,
        row: tabBoxes,
        glider: ui.glider,
        can: () => state.editing() && naming() === null,
        onDrop: (before) => ctx.setChrome((c) => moveTabBefore(c, q.id, before)),
      });
      onCleanup(() => {
        g.off();
        ui.glider.forget(el);
        tabEls.delete(q.id);
      });
    });
    return (
      <button
        ref={el}
        type="button"
        role="tab"
        id={`pc-tab-${q.id}`}
        class="pc-tab"
        classList={{ "pc-target": target() === q.id }}
        aria-selected={on()}
        aria-controls={`pc-page-${q.id}`}
        tabindex={on() ? 0 : -1}
        title={state.editing() ? "Drag to move, double-click to rename" : undefined}
        onClick={() => state.setPage(q.id)}
        onDblClick={() => state.editing() && setNaming(q.id)}
        onKeyDown={(e) => onTabKey(e, q.id)}
        onContextMenu={(e) => tabMenu(e, q.id)}
      >
        {labelOf(q.id)}
      </button>
    );
  }

  function Name(q: { id: string }): JSX.Element {
    let done = false;
    const save = (text: string | null): void => {
      if (done) return;
      done = true;
      const label = text?.trim();
      if (label) ctx.setChrome((c) => renameTab(c, q.id, label));
      setNaming(null);
      queueMicrotask(() => tabEls.get(q.id)?.focus());
    };
    return (
      <input
        ref={(el) => queueMicrotask(() => (el.focus(), el.select()))}
        class="pc-name"
        aria-label="Page name"
        maxlength={24}
        value={labelOf(q.id)}
        onBlur={(e) => save(e.currentTarget.value)}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === "Enter") save(e.currentTarget.value);
          else if (e.key === "Escape") {
            e.preventDefault();
            save(null);
          }
        }}
      />
    );
  }

  return (
    <section ref={outer} class="pc-panel" classList={{ "pc-editing": state.editing(), "pc-shut": !ctx.isOpen() }} aria-label="Dashboard" aria-hidden={!ctx.isOpen()}>
      <div ref={inner} class="pc-panel-in">
        <div class="pc-nav" inert={!ctx.isOpen()}>
          <div class="pc-tabs" role="tablist" aria-label="Dashboard pages" onWheel={(e) => (e.currentTarget.scrollLeft += e.deltaY)}>
            <For each={pageIds()}>
              {(id) => (
                <Show when={naming() !== id} fallback={<Name id={id} />}>
                  <Tab id={id} />
                </Show>
              )}
            </For>
          </div>
          <Show when={state.editing()}>
            <button type="button" class="pc-i" title="New page" aria-label="New page" onClick={newPage}>
              <Plus size={16} aria-hidden="true" />
            </button>
          </Show>
          <span class="pc-grow" />
          <Show when={state.editing()}>
            <button
              type="button"
              class="pc-i"
              title="Saved layouts"
              aria-label="Saved layouts"
              aria-haspopup="dialog"
              onClick={(e) =>
                ui.open({
                  at: { opener: e.currentTarget, right: true },
                  label: "Saved layouts",
                  role: "dialog",
                  width: 290,
                  body: () => <Layouts ctx={ctx} onUsed={() => {}} />,
                })
              }
            >
              <LayoutIcon size={16} aria-hidden="true" />
            </button>
          </Show>
          <button ref={addButton} type="button" class="pc-t" aria-haspopup="dialog" onClick={openAdd}>
            Add
          </button>
          <button
            type="button"
            class="pc-t"
            classList={{ "pc-on": state.editing() }}
            title={state.editing() ? "Stop editing (E)" : "Resize, move and remove (E)"}
            onClick={() => state.setEditing(!state.editing())}
          >
            {state.editing() ? "Done" : "Edit"}
          </button>
        </div>
        <div class="pc-pages">
          <For each={pageIds()}>
            {(id) => {
              const current = createMemo(() => state.page() === id);
              return (
                <Page
                  ui={ui}
                  tab={id}
                  current={current}
                  live={createMemo(() => current() && ctx.isOpen())}
                  // Pages nobody sees wait for the edge to be let go.
                  panelW={createMemo(() => (current() ? width() : fitted().w))}
                  viewH={viewH}
                  layer={() => layer}
                  tabs={tabBoxes}
                  onTarget={setTarget}
                />
              );
            }}
          </For>
        </div>
        <div ref={layer} class="pc-layer" />
        <div
          ref={edge}
          class="pc-edge"
          role="separator"
          aria-orientation="vertical"
          aria-label="Dashboard width"
          aria-valuenow={fitted().w}
          aria-valuemin={widthRange(ctx.size().w).min}
          aria-valuemax={widthRange(ctx.size().w).max}
          tabindex={0}
          title="Drag to resize, double-click to reset"
          onDblClick={() => setPcPanelWidth(clampWidth(WIDTH_DEFAULT, untrack(ctx.size).w))}
          onKeyDown={onEdgeKey}
        />
      </div>
    </section>
  );
}
