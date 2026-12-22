// The row along the bottom: where the boat or the pointer is, the values, then
// the buttons. A value that needs more room gets it once and keeps it.

import { createEffect, createMemo, createSignal, For, on, onCleanup, onMount, Show, untrack, type Accessor, type JSX } from "solid-js";
import LayoutGrid from "lucide-solid/icons/layout-grid";
import MenuIcon from "lucide-solid/icons/menu";
import Pointer from "lucide-solid/icons/mouse-pointer-2";
import Plus from "lucide-solid/icons/plus";
import { formatAxis } from "../../coordinate";
import type { GeoPoint } from "../../chrome/geo";
import { urgencyOf, type Instrument } from "../../chrome/registry";
import { addCard, moveInRow, rowFull } from "../config";
import type { MenuItem } from "../ctx";
import { useValueEnv, ValueCard } from "../values";
import { AddMenu } from "./AddMenu";
import { removeFrom, wouldDelete } from "./edit";
import { fitStrip, stepBefore, STRIP_H } from "./layout";
import { Menu, type MenuEntry } from "./Popup";
import { bindRowDrag } from "./rowDrag";
import { atEvent, nameOf, sameIds, stripIds, useInst, type Ui } from "./ui";

const STATUS_W = 206;
/** Three buttons, the gaps and the edge. */
const BUTTONS_W = 116;
const MORE_W = 68;
const VALUE_H = STRIP_H - 6;
/** A pointer passing over must not make cards flash up. */
const HOVER_MS = 220;
/** …but once one is open, its neighbours follow at once. */
const WARM_MS = 350;

const GROUPS: readonly MenuItem["group"][] = ["chart", "lists", "screen", "app"];

export function Strip(p: { ui: Ui; pointer?: Accessor<GeoPoint | null> }): JSX.Element {
  const { ui } = p;
  const { ctx, state } = ui;
  const ids = createMemo(() => stripIds(ctx, ctx.chrome()), [], { equals: sameIds });
  const [needs, setNeeds] = createSignal<Record<string, number>>({});
  const fit = createMemo(
    () => {
      const list = ids();
      const room = ctx.size().w - STATUS_W - BUTTONS_W;
      return fitStrip(list.map((id) => needs()[id] ?? 90), room, MORE_W);
    },
    undefined,
    { equals: (a, b) => a.shown === b.shown && a.spare === b.spare },
  );
  const els = new Map<string, HTMLElement>();
  const shownRow = (): { id: string; el: HTMLElement }[] =>
    ids().slice(0, fit().shown).map((id) => ({ id, el: els.get(id)! }));

  // The browser tells when a value's own width changes, after it laid it out.
  const owner = new WeakMap<Element, string>();
  let fresh = true;
  const ro = new ResizeObserver((list) => {
    setNeeds((old) => {
      let next = old;
      for (const e of list) {
        const id = owner.get(e.target);
        const w = Math.ceil(e.borderBoxSize[0]?.inlineSize ?? 0);
        // Only ever wider, until the window changes: no jiggling.
        if (id && w > 0 && (w > (old[id] ?? 0) || fresh)) next = { ...next, [id]: w };
      }
      return next;
    });
    fresh = false;
  });
  onCleanup(() => ro.disconnect());

  let timer: ReturnType<typeof setTimeout> | undefined;
  let coldAt = 0;
  let dragging = false;
  const enter = (id: string, el: HTMLElement): void => {
    clearTimeout(timer);
    if (dragging || ui.popup()) return;
    const warm = performance.now() < coldAt;
    timer = setTimeout(() => ui.glance(id, el), warm ? 0 : HOVER_MS);
  };
  const leave = (): void => {
    clearTimeout(timer);
    if (untrack(ui.hasGlance)) coldAt = performance.now() + WARM_MS;
    ui.glance(null);
  };
  onCleanup(() => clearTimeout(timer));

  const place = { row: "strip" } as const;
  const step = (id: string, dir: -1 | 1) => {
    const before = stepBefore(ids(), id, dir);
    return before === undefined ? undefined : () => ctx.setChrome((c) => moveInRow(c, "strip", id, before));
  };
  let addButton!: HTMLButtonElement;
  const openAdd = (): void => {
    leave();
    ui.open({
      at: { opener: addButton, right: true },
      label: "Add a value to the row",
      role: "dialog",
      width: 290,
      focus: true,
      body: () => <AddMenu ctx={ctx} place={place} onAdded={() => {}} />,
    });
  };
  createEffect((was: number) => {
    const n = state.adding();
    if (n !== was) untrack(openAdd);
    return n;
  }, untrack(state.adding));

  const valueMenu = (e: MouseEvent, id: string, inst: Instrument): void => {
    e.preventDefault();
    leave();
    const cfg = ctx.chrome();
    const el = e.currentTarget as HTMLElement;
    const page = state.page();
    const here = cfg.dashboard.tabs.find((t) => t.id === page);
    const home = cfg.dashboard.tabs.some((t) => t.order.includes(id));
    const entries: MenuEntry[] = [
      { label: ui.pinned(id) ? "Close the card" : "Keep the card open", run: () => ui.pin(id, el) },
      home && { label: "Open its page", run: () => ctx.show(id) },
      here &&
        !here.order.includes(id) && {
          label: `Show on the dashboard (${here.label})`,
          run: () => {
            ctx.setChrome((c) => addCard(c, here.id, id));
            ctx.setOpen(true);
          },
        },
      null,
      { label: "Move left", run: step(id, -1) },
      { label: "Move right", run: step(id, 1) },
      {
        label: "Remove",
        confirm: wouldDelete(cfg, id) ? "Delete it for good?" : undefined,
        run: () => ctx.setChrome((c) => removeFrom(c, place, id)),
      },
      null,
      { label: "Add a value…", run: rowFull(cfg, "strip") ? undefined : openAdd },
    ];
    ui.open({ at: atEvent(e, el), label: nameOf(inst), role: "menu", body: () => <Menu close={ui.close} entries={entries} /> });
  };

  const mainMenu = (e: MouseEvent): void => {
    const el = e.currentTarget as HTMLElement;
    const own: MenuEntry[] = [
      { label: ctx.isOpen() ? "Close the dashboard" : "Dashboard", hint: "D", run: () => ctx.setOpen(!ctx.isOpen()) },
      { label: state.editing() ? "Stop editing" : "Edit the dashboard", hint: "E", run: () => state.setEditing(!state.editing()) },
      { label: "Add a value to the row…", run: openAdd },
      { label: "Shortcuts", hint: "?", run: () => state.setHelp(true) },
    ];
    const entries: MenuEntry[] = [];
    for (const g of GROUPS) {
      if (g === "screen") entries.push(...own, null);
      const items = ctx.menu().filter((m) => m.group === g);
      entries.push(
        ...items.map((m) => ({
          label: m.label,
          icon: m.icon,
          hint: m.detail?.(),
          on: m.on,
          confirm: m.confirm,
          choices: m.choices,
          chosen: m.chosen,
          choose: m.choose,
          run: m.run,
        })),
        null,
      );
    }
    ui.open({
      at: { opener: el, right: true, ...(e.detail ? { x: 0 } : {}) },
      label: "Menu",
      role: "menu",
      body: () => <Menu close={ui.close} entries={entries} />,
    });
  };

  function Value(q: { id: string; inst: Instrument }): JSX.Element {
    let el!: HTMLButtonElement;
    let inside!: HTMLSpanElement;
    const shown = createMemo(() => ids().indexOf(q.id) < fit().shown);
    const wide = createMemo(() => (needs()[q.id] ?? 90) + fit().spare);
    onMount(() => {
      els.set(q.id, el);
      owner.set(inside, q.id);
      ro.observe(inside);
      const g = bindRowDrag({
        el,
        id: q.id,
        row: shownRow,
        glider: ui.glider,
        can: () => true,
        onLift: () => {
          dragging = true;
          leave();
        },
        onDrop: (before) => {
          // Those that do not fit keep their place at the end.
          const list = ids();
          const n = fit().shown;
          ctx.setChrome((c) => moveInRow(c, "strip", q.id, before ?? list[n] ?? null));
        },
        onDone: () => (dragging = false),
      });
      createEffect(on(ctx.size, () => g.cancel(), { defer: true }));
      onCleanup(() => {
        g.off();
        dragging = false;
        ro.unobserve(inside);
        ui.glider.forget(el);
        els.delete(q.id);
      });
    });
    return (
      <button
        ref={el}
        type="button"
        class="pc-v"
        classList={{ "pc-sel": ui.pinned(q.id), "pc-gone": !shown() }}
        style={{ width: `${wide()}px` }}
        aria-pressed={ui.pinned(q.id)}
        tabindex={shown() ? 0 : -1}
        onPointerEnter={(e) => e.pointerType === "mouse" && enter(q.id, el)}
        onPointerLeave={leave}
        onClick={() => {
          clearTimeout(timer);
          ui.pin(q.id, el);
        }}
        onContextMenu={(e) => valueMenu(e, q.id, q.inst)}
      >
        <span ref={inside} class="pc-v-in">
          <ValueCard inst={q.inst} size="S" form="row" w={0} h={VALUE_H} active={shown} chrome={ctx.chrome} widgetReg={ctx.widgetReg} />
        </span>
      </button>
    );
  }

  /** The worst that is said by the ones that did not fit. */
  const hidden = createMemo(() =>
    ids().slice(fit().shown).flatMap((id) => {
      const i = ctx.reg.byId(id);
      return i ? [i] : [];
    }),
  );
  const worst = createMemo(() => {
    const all = hidden().map((i) => {
      const u = urgencyOf(i);
      return u === "notice" && i.graphics?.seen?.() ? "seen" : u;
    });
    return (["alarm", "seen", "notice"] as const).find((u) => all.includes(u));
  });
  createEffect(() => {
    ctx.size();
    fresh = true;
  });

  return (
    // A click must not take the keys away from the chart.
    <div class="pc-strip" role="group" aria-label="Values" onMouseDown={(e) => e.preventDefault()}>
      <Status ui={ui} pointer={p.pointer} />
      <div class="pc-vs">
        <For each={ids()}>
          {(id) => {
            const inst = useInst(ctx, id);
            return <Show when={inst()}>{(i) => <Value id={id} inst={i()} />}</Show>;
          }}
        </For>
        <Show when={hidden().length}>
          <button
            type="button"
            class="pc-more"
            data-u={worst()}
            aria-label={`${hidden().length} values do not fit`}
            aria-haspopup="menu"
            onClick={(e) => {
              const el = e.currentTarget;
              ui.open({
                at: { opener: el, right: true, ...(e.detail ? { x: 0 } : {}) },
                label: "Values that do not fit",
                role: "menu",
                body: () => (
                  <Menu
                    close={ui.close}
                    entries={hidden().map((i) => {
                      const r = i.graphics?.read ? i.graphics.read() : i.read({ density: 0, band: "rail", room: "strip" });
                      const old = (i.staleAge?.() ?? null) !== null;
                      return {
                        label: nameOf(i),
                        hint: !r ? "—" : old ? "old" : `${r.value} ${r.unit ?? ""}`,
                        run: () => ui.pin(i.id, el),
                      };
                    })}
                  />
                ),
              });
            }}
          >
            {hidden().length} more
          </button>
        </Show>
      </div>
      <button ref={addButton} type="button" class="pc-i" title="Add a value" aria-label="Add a value to the row" aria-haspopup="dialog" onClick={openAdd}>
        <Plus size={17} aria-hidden="true" />
      </button>
      <button
        type="button"
        class="pc-i"
        title="Dashboard (D)"
        aria-label="Dashboard"
        aria-pressed={ctx.isOpen()}
        aria-expanded={ctx.isOpen()}
        onClick={() => ctx.setOpen(!ctx.isOpen())}
      >
        <LayoutGrid size={18} aria-hidden="true" />
      </button>
      <button type="button" class="pc-i" title="Menu" aria-label="Menu" aria-haspopup="menu" onClick={mainMenu}>
        <MenuIcon size={18} aria-hidden="true" />
      </button>
    </div>
  );
}

/** Where the pointer is while it is on the chart, else the boat; under it,
 * whether that can be trusted. */
function Status(p: { ui: Ui; pointer?: Accessor<GeoPoint | null> }): JSX.Element {
  const { ctx } = p.ui;
  const env = useValueEnv();
  const pos = useInst(ctx, "nav.pos");
  const brg = useInst(ctx, "cursor.brg");
  const rng = useInst(ctx, "cursor.rng");
  const at = (): GeoPoint | null => p.pointer?.() ?? null;
  const secs = (s: number | null | undefined): string => (s === null || s === undefined ? "" : ` for ${Math.round(s)} s`);
  const trouble = createMemo((): string | null => {
    const link = ctx.link();
    if (env.linkAge() !== null) return `No connection${secs(env.linkAge())}`;
    if (link === "off") return "SignalK is off";
    if (link === "connecting") return "Connecting…";
    if (ctx.gps() === "stale") return `No GPS${secs(pos()?.staleAge?.() ?? env.fixAge())}`;
    if (ctx.gps() === "acquiring") return "Waiting for GPS";
    return null;
  });
  const read = (i: Instrument | undefined): string | null => {
    const r = i?.read({ density: 0, band: "rail", room: "strip" });
    return !r || r.state === "null" ? null : `${r.value}${i!.id === "cursor.rng" ? " " : ""}${r.unit ?? ""}`;
  };
  const first = (): string => {
    const q = at();
    if (q) return `${formatAxis(q.lat, "lat", 3)} ${formatAxis(q.lng, "lon", 3)}`;
    return pos()?.graphics?.lines?.()?.join(" ") ?? "—";
  };
  const second = (): string => {
    const bad = trouble();
    if (at()) {
      const to = bad ? null : [read(brg()), read(rng())].filter(Boolean).join(", ");
      return `Pointer${to ? ` ${to}` : ""}${bad ? `. ${bad}` : ""}`;
    }
    return bad ?? (ctx.gps() === "fix" ? "GPS and connection OK" : "Connected, GPS age unknown");
  };
  return (
    <div class="pc-status" classList={{ "pc-bad": !!trouble(), "pc-old": !!trouble() && !at() }} style={{ width: `${STATUS_W}px` }}>
      <span class="pc-ic" aria-hidden="true">
        <Show
          when={at()}
          fallback={
            <svg viewBox="0 0 24 24" width="17" height="17">
              <path d="M12 3c4 5 4 10 2.5 17h-5C8 13 8 8 12 3z" />
            </svg>
          }
        >
          <Pointer size={15} />
        </Show>
      </span>
      <div>
        <b>{first()}</b>
        <i role="status">{second()}</i>
      </div>
    </div>
  );
}
