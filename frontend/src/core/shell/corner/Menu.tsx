// The menu: a sheet on a phone, beside the shelf on a tablet, over the strip on
// a PC. The tools come from the registry, the rest from `ctx.menu()`. Typing
// finds places and every command.

import Maximize from "lucide-solid/icons/maximize";
import Minimize from "lucide-solid/icons/minimize";
import SearchIcon from "lucide-solid/icons/search";
import X from "lucide-solid/icons/x";
import { createEffect, createMemo, createSignal, For, on, onCleanup, onMount, Show, untrack, type Accessor, type Component, type JSX } from "solid-js";
import { Dynamic } from "solid-js/web";
import { useBackDismiss } from "../../chrome/backStack";
import { commandKeybindings, GOOD_MATCH, paletteCommands, scoreCommand, type Command } from "../../chrome/command";
import type { GeoPoint } from "../../chrome/geo";
import { modeIcon } from "../../chrome/modeIcons";
import { isModeHidden, type Mode } from "../../chrome/registry";
import { keyText } from "../../chrome/shortcuts";
import { createFullscreen } from "../../fullscreen";
import { HitIcon } from "../../info/HitIcon";
import type { InfoHit, InfoProvider } from "../../info/types";
import type { SearchResult } from "../../search/client";
import { createSearch, prettyCategory } from "../../search/createSearch";
import type { MenuItem } from "../ctx";
import { cover } from "../geometry";
import { bindDrag } from "../motion";
import { STRIP_H } from "../pc/layout";
import type { ShellState } from "../state";
import { MENU_RIGHT, MENU_W, menuMax, mergeFound, mobSize } from "./place";
import "./corner.css";

export interface MenuFind {
  commands: Accessor<readonly Command[]>;
  run: (c: Command) => void;
  providers: readonly InfoProvider[];
  toInfoHit: (r: SearchResult) => InfoHit | undefined;
  /** The middle of the chart: nearest first. */
  center: Accessor<GeoPoint | undefined>;
  pick: (r: SearchResult) => void;
}

export interface CornerMenuProps {
  state: ShellState;
  find: MenuFind;
}

/** Stays while the menu slides out. */
export const CornerMenu: Component<CornerMenuProps> = (p) => {
  const c = p.state.corner;
  const [shown, setShown] = createSignal(false);
  createEffect(() => c.menuOpen() && setShown(true));
  onCleanup(c.menu.onRest((v) => v === 0 && !untrack(c.menuOpen) && setShown(false)));
  return (
    <Show when={shown()}>
      <Panel {...p} />
    </Show>
  );
};

/** Commands shown over the places. */
const MOST_COMMANDS = 5;

const Panel: Component<CornerMenuProps> = (p) => {
  const c = p.state.corner;
  const { ctx } = p.state;
  const device = untrack(c.device);
  const pc = device === "pc";
  const full = createFullscreen();
  let panel!: HTMLDivElement;
  let body!: HTMLDivElement;
  let input!: HTMLInputElement;
  let closeButton!: HTMLButtonElement;
  // The strip does not take the focus when it is clicked.
  const opener = pc && untrack(c.findAsked) === lastFind ? null : document.activeElement;
  const [query, setQuery] = createSignal("");
  /** What an on-screen keyboard hides of the page. */
  const [keyboard, setKeyboard] = createSignal(0);
  const close = (): void => c.closeMenu();

  useBackDismiss(c.menuOpen, close, { escape: false });
  // Another screen shape is another menu.
  createEffect(on(c.device, close, { defer: true }));

  // ── Moving ──
  const measure = (): void => c.setPanel({ w: panel.offsetWidth, h: panel.offsetHeight + untrack(keyboard) });
  onMount(() => {
    onCleanup(
      c.menu.track(panel, (v) => {
        const away = (1 - v) * 103;
        if (device === "phone") return { transform: `translate3d(0%, ${away.toFixed(3)}%, 0)`, opacity: 1 };
        if (device === "tablet") return { transform: `translate3d(${away.toFixed(3)}%, 0%, 0)`, opacity: 1 };
        return { transform: `translate3d(0px, ${((1 - v) * 14).toFixed(2)}px, 0)`, opacity: Math.min(1, Math.max(0, v)) };
      }),
    );
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(panel);
    onCleanup(() => ro.disconnect());
    createEffect(() => c.menuOpen() && void c.menu.to(1));

    if (pc) return;
    let from = 1;
    const x = device === "tablet";
    onCleanup(
      bindDrag(panel, {
        axis: x ? "x" : "y",
        // While typing the field is for moving the caret.
        filter: () => document.activeElement !== input,
        scrollEl: () => body,
        canStart: (d) => (x ? d.dx > 0 : d.dy > 0),
        onStart: () => (from = c.menu.grab()),
        onMove: (d) => c.menu.set(Math.min(1, Math.max(0.01, from - (x ? d.dx / panel.offsetWidth : d.dy / panel.offsetHeight)))),
        onEnd: (d) => {
          const [v, size] = x ? [d.vx, panel.offsetWidth] : [d.vy, panel.offsetHeight];
          if (v > 450 || (c.menu.value() < 0.65 && v > -200)) c.closeMenu(-v / size);
          else void c.menu.to(1, { velocity: -v / size });
        },
      }),
    );
  });

  // ── Focus ──
  createEffect(
    on(c.findAsked, (n, was) => {
      if (was !== undefined && n !== was) input.focus({ preventScroll: true });
    }),
  );
  onMount(() => {
    // A finger that opens the menu does not want the keyboard in its way.
    const find = untrack(c.findAsked) !== lastFind;
    lastFind = untrack(c.findAsked);
    (pc || find ? input : closeButton).focus({ preventScroll: true });
  });
  createEffect(() => {
    if (c.menuOpen()) return;
    lastFind = untrack(c.findAsked);
    if (!panel.contains(document.activeElement) && document.activeElement !== document.body) return;
    input.blur();
    const back = opener instanceof HTMLElement && opener !== document.body && opener.isConnected ? opener : null;
    queueMicrotask(() => (back ?? document.querySelector<HTMLElement>("[data-menu-button]"))?.focus({ preventScroll: true }));
  });

  onMount(() => {
    // A press on the chart only closes; the click it makes is not a question
    // to the chart.
    const onDown = (e: PointerEvent): void => {
      const at = e.target as Element;
      if (!untrack(c.menuOpen) || at.closest("[data-corner], [data-menu-button], .ac")) return;
      close();
      if (!at.closest(".maplibregl-map")) return;
      const eat = (click: MouseEvent): void => {
        off();
        click.stopPropagation();
        click.preventDefault();
      };
      const off = (): void => {
        window.removeEventListener("click", eat, true);
        window.removeEventListener("pointerdown", off, true);
      };
      window.addEventListener("click", eat, true);
      setTimeout(() => window.addEventListener("pointerdown", off, true));
    };
    // Before the app's own: with a tool on, Escape would end that.
    const onEscape = (e: KeyboardEvent): void => {
      if (e.key !== "Escape" || !untrack(c.menuOpen) || e.isComposing || document.querySelector('[aria-modal="true"]')) return;
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat) close();
    };
    window.addEventListener("pointerdown", onDown, true);
    window.addEventListener("keydown", onEscape, true);
    const vv = window.visualViewport;
    const onKeyboard = (): void => void setKeyboard(vv && vv.scale === 1 ? Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop)) : 0);
    vv?.addEventListener("resize", onKeyboard);
    onCleanup(() => {
      window.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("keydown", onEscape, true);
      vv?.removeEventListener("resize", onKeyboard);
    });
  });

  // ── What it finds ──
  const search = createSearch(query, p.find.center);
  const typing = (): boolean => query().trim() !== "";
  const found = createMemo(() => {
    const q = query().trim().toLowerCase();
    if (!q) return null;
    const commands = paletteCommands(p.find.commands())
      .map((item) => ({ item, score: scoreCommand(item, q) }))
      .filter((m) => m.score > 0)
      .sort((a, b) => b.score - a.score);
    const at = search.coordinate();
    return mergeFound(commands, at ? [at, ...search.results()] : search.results(), { good: GOOD_MATCH, most: MOST_COMMANDS });
  });
  createEffect(on(query, () => (body.scrollTop = 0), { defer: true }));

  // ── Keys ──
  const lines = (): HTMLElement[] =>
    [...body.querySelectorAll<HTMLElement>("button:not([disabled])")].filter((b) => b.offsetParent);
  const onKey = (e: KeyboardEvent): void => {
    if (e.key === "Escape" || e.ctrlKey || e.metaKey || e.altKey) return;
    // The chart and the shortcuts must not hear keys meant for this.
    e.stopPropagation();
    const text = e.target === input;
    if (e.key === "Enter" && text) {
      e.preventDefault();
      if (typing()) lines()[0]?.click();
      return;
    }
    const back = e.key === "ArrowUp" || (!text && e.key === "ArrowLeft");
    const on = e.key === "ArrowDown" || (!text && e.key === "ArrowRight");
    if (!back && !on) return;
    e.preventDefault();
    const all = [input, ...lines()];
    const i = all.indexOf(e.target as HTMLElement);
    all[Math.min(all.length - 1, Math.max(0, i + (on ? 1 : -1)))]?.focus();
  };

  // ── Rows ──
  const Row = (q: { icon?: JSX.Element; label: JSX.Element; detail?: string; run: () => void; first?: boolean; on?: boolean }): JSX.Element => (
    <button type="button" class="cc-row" classList={{ "cc-first": q.first, "cc-blue": q.on }} onClick={() => q.run()}>
      <i aria-hidden="true">{q.icon}</i>
      <span>{q.label}</span>
      <Show when={q.detail}>
        <em>{q.detail}</em>
      </Show>
    </button>
  );
  const act = (run: () => void) => () => {
    close();
    run();
  };
  const tools = createMemo(() => [...ctx.reg.modes.values()].filter((m) => !isModeHidden(m)));
  const keyOf = (id: string): string => {
    const cmd = pc ? p.find.commands().find((k) => k.id === id) : undefined;
    const key = cmd && commandKeybindings(cmd)[0];
    return key ? keyText(key) : "";
  };
  const isOn = (m: Mode): boolean => c.modes.active() === m.id;
  const Tool = (q: { m: Mode }): JSX.Element =>
    pc ? (
      <Row
        icon={<Dynamic component={modeIcon(q.m.id)} size={18} />}
        label={q.m.label}
        detail={keyOf(q.m.command ?? `mode-${q.m.id}`)}
        on={isOn(q.m)}
        run={act(() => c.modes.toggle(q.m.id))}
      />
    ) : (
      <button type="button" class="cc-tile" classList={{ "cc-on": isOn(q.m) }} aria-pressed={isOn(q.m)} onClick={act(() => c.modes.toggle(q.m.id))}>
        <Dynamic component={modeIcon(q.m.id)} size={24} aria-hidden="true" />
        <span>{q.m.label}</span>
      </button>
    );
  const group = (g: MenuItem["group"]) => createMemo(() => ctx.menu().filter((i) => i.group === g));
  const more = group("chart");
  const lists = group("lists");
  const picks = group("screen");
  const app = group("app");
  const Item = (q: { i: MenuItem }): JSX.Element => (
    <Row icon={q.i.icon()} label={q.i.label} detail={q.i.detail?.()} run={act(q.i.run)} />
  );
  const Items = (q: { of: readonly MenuItem[] }): JSX.Element => <For each={q.of}>{(i) => <Item i={i} />}</For>;
  const Fullscreen = (): JSX.Element => (
    <Show when={full.buttonVisible()}>
      <Row
        icon={<Dynamic component={full.isFullscreen() ? Minimize : Maximize} size={18} />}
        label={full.isFullscreen() ? "Exit fullscreen" : "Fullscreen"}
        run={act(full.toggle)}
      />
    </Show>
  );
  const Picks = (): JSX.Element => (
    <For each={picks()}>
      {(i) => (
        <div class="cc-pick" classList={{ "cc-wide": (i.choices?.length ?? 0) > 3 }}>
          <div class="cc-pick-l">
            <i aria-hidden="true">{i.icon()}</i>
            <span>{i.label}</span>
          </div>
          <div class="cc-seg" role="group" aria-label={i.label}>
            <For each={i.choices}>
              {(o) => (
                <button type="button" title={o.title} aria-pressed={i.chosen?.() === o.id} onClick={() => i.choose?.(o.id)}>
                  {o.label}
                </button>
              )}
            </For>
          </div>
        </div>
      )}
    </For>
  );
  const Tools = (): JSX.Element => (
    <>
      <For each={tools()}>{(m) => <Tool m={m} />}</For>
      <Show
        when={!pc}
        fallback={<Items of={more()} />}
      >
        <For each={more()}>
          {(i) => (
            <button type="button" class="cc-tile" onClick={act(i.run)}>
              {i.icon()}
              <span>{i.label}</span>
            </button>
          )}
        </For>
      </Show>
    </>
  );
  const Home = (): JSX.Element =>
    pc ? (
      <>
        <div class="cc-two">
          <div>
            <Tools />
          </div>
          <div>
            <Items of={lists()} />
            <Fullscreen />
            <Items of={app()} />
          </div>
        </div>
        <hr />
        <Picks />
      </>
    ) : (
      <>
        <div class="cc-tiles">
          <Tools />
        </div>
        <div class="cc-lists">
          <Items of={lists()} />
        </div>
        <hr />
        <Picks />
        <hr />
        <div class="cc-lists">
          <Items of={app()} />
          <Fullscreen />
        </div>
      </>
    );

  /** `text` with what was typed marked in it. */
  const Marked = (q: { text: string }): JSX.Element => {
    const at = () => q.text.toLowerCase().indexOf(query().trim().toLowerCase());
    const n = () => query().trim().length;
    return (
      <Show when={at() >= 0} fallback={q.text}>
        {q.text.slice(0, at())}
        <mark>{q.text.slice(at(), at() + n())}</mark>
        {q.text.slice(at() + n())}
      </Show>
    );
  };
  const CommandRow = (q: { cmd: Command; first?: boolean }): JSX.Element => (
    <Row
      icon={<Show when={q.cmd.icon}>{(I) => <Dynamic component={I()} size={18} />}</Show>}
      label={<Marked text={q.cmd.label} />}
      detail={keyOf(q.cmd.id)}
      first={q.first}
      run={act(() => p.find.run(q.cmd))}
    />
  );
  const PlaceRow = (q: { r: SearchResult; first?: boolean }): JSX.Element => {
    const hit = p.find.toInfoHit(q.r);
    return (
      <Row
        icon={<Show when={hit}>{(h) => <HitIcon hit={h()} providers={p.find.providers} class="size-[18px]" />}</Show>}
        label={<Marked text={q.r.title?.trim() || "(untitled)"} />}
        detail={q.r.category ? prettyCategory(q.r.category) : undefined}
        first={q.first}
        run={act(() => p.find.pick(q.r))}
      />
    );
  };
  const nothing = (): string => (search.loading() ? "Searching…" : search.failed() ? "Search failed" : "Nothing found");

  const maxH = (): number =>
    menuMax(device, {
      h: ctx.size().h - keyboard(),
      top: ctx.topUsed(),
      bottom: STRIP_H,
      leftH: Math.max(c.left().h, mobSize(device) + 40),
    });
  // Its edge is the shelf's or the strip's: it comes from behind them.
  const frame = (): JSX.CSSProperties =>
    device === "phone"
      ? { inset: "0" }
      : device === "tablet"
        ? { inset: `0 ${cover().right}px 0 0` }
        : { inset: `0 0 ${STRIP_H}px 0` };

  return (
    <div class="cc cc-frame" data-d={device} style={frame()}>
      <div
        ref={panel}
        class="cc-panel"
        data-corner
        role="dialog"
        aria-label="Menu"
        inert={!c.menuOpen()}
        style={{
          "max-height": `${maxH()}px`,
          bottom: `${keyboard()}px`,
          width: device === "phone" ? "100%" : `${MENU_W[device]}px`,
          right: pc ? `${MENU_RIGHT}px` : "0",
          "min-height": typing() ? `${Math.min(maxH(), 320)}px` : undefined,
        }}
        onKeyDown={onKey}
      >
        <div class="cc-head">
          <label class="cc-find">
            <SearchIcon size={pc ? 17 : 20} aria-hidden="true" />
            <input
              ref={input}
              type="text"
              inputmode="search"
              enterkeyhint="go"
              placeholder="Search"
              aria-label="Search"
              autocomplete="off"
              spellcheck={false}
              onInput={(e) => setQuery(e.currentTarget.value)}
            />
            <Show when={!typing() && keyOf("toggle-palette")}>{(k) => <kbd>{k()}</kbd>}</Show>
          </label>
          <button ref={closeButton} type="button" class="cc-close" aria-label="Close menu" onClick={close}>
            <X size={pc ? 18 : 22} aria-hidden="true" />
          </button>
        </div>
        <div ref={body} class="cc-body">
          <Show when={found()} fallback={<Home />}>
            {(r) => (
              <div role="group" aria-label="Results" aria-live="polite">
                <For each={r().commands}>{(k, n) => <CommandRow cmd={k} first={n() === 0} />}</For>
                <For each={r().places}>{(s, n) => <PlaceRow r={s} first={n() === 0 && r().commands.length === 0} />}</For>
                <For each={r().more}>
                  {(k, n) => <CommandRow cmd={k} first={n() === 0 && r().commands.length + r().places.length === 0} />}
                </For>
                <Show when={r().commands.length + r().places.length + r().more.length === 0}>
                  <p class="cc-none">{nothing()}</p>
                </Show>
              </div>
            )}
          </Show>
        </div>
      </div>
    </div>
  );
};

/** `findAsked` as the menu last answered it. */
let lastFind = 0;
