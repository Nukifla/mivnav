// "Where to?": pick a place by name or from the list, while the chart beside
// it can be tapped as well. Rows show the straight distance; only the one
// pointed at gets its real way.

import { batch, createEffect, createMemo, createSignal, Index, on, onCleanup, onMount, Show, untrack, type JSX } from "solid-js";
import ArrowLeft from "lucide-solid/icons/arrow-left";
import Star from "lucide-solid/icons/star";
import X from "lucide-solid/icons/x";
import { useBackDismiss } from "../../../../core/chrome/backStack";
import type { GeoPoint } from "../../../../core/chrome/geo";
import { formatCoordinate, parseCoordinate } from "../../../../core/coordinate";
import type { PlannerCtx } from "../ctx";
import type { Place, PlaceRow, Preview, Travel } from "../types";
import { clock, duration, nm1 } from "./format";
import { Glyph, type GlyphName } from "./Glyph";
import { createLatest } from "./latest";
import { boatPlace, leaveSearch, openLastRoute, openSavedRoute, openSearch, pickPlace, startPlace } from "./pick";
import { marked, placeKey, searchRows, type PickRow, type SearchRow } from "./searchRows";
import "./parts.css";

const TRAVEL: readonly (readonly [Travel, string, string])[] = [
  ["engine", "Engine", "The way the router finds, at a set speed"],
  ["sail", "Sail", "By the wind forecast"],
  ["manual", "Manual", "Straight lines between points of your own"],
];
const ASK = 12;
/** A highlight that rests this long gets its way. */
const REST_MS = 60;
/** Less than this is the address bar, not a keyboard. */
const KEYBOARD_PX = 120;

interface Found {
  readonly q: string;
  readonly rows: readonly PlaceRow[];
}
const NONE: Found = { q: "", rows: [] };

/** What is new goes below: no line moves from under the finger. */
const joined = (here: readonly PlaceRow[], came: readonly PlaceRow[]): readonly PlaceRow[] => {
  const had = new Set(here.map(placeKey));
  const more = came.filter((r) => !had.has(placeKey(r)));
  return more.length ? [...here, ...more] : here;
};

/** Survives closing: the next opening has its rows at once. */
const lastNearest = new WeakMap<PlannerCtx, readonly PlaceRow[]>();

export function SearchView(p: {
  ctx: PlannerCtx;
  /** Height of everything in it, px: what the PC sheet grows to. */
  onHeight?: (px: number) => void;
  /** The on-screen keyboard is wanted: a phone gives the view its full height. */
  onTyping?: (on: boolean) => void;
}): JSX.Element {
  const { ctx } = p;
  const { planner, places, ui } = ctx;
  let head!: HTMLDivElement;
  let input!: HTMLInputElement;
  let list!: HTMLDivElement;
  let inner!: HTMLDivElement;
  let foot!: HTMLDivElement;

  const pc = (): boolean => ctx.device() === "pc";
  const active = createMemo(() => planner.open() && ui.view() === "search");
  const kind = (): "to" | "from" | "add" | "change" => ui.searchFor().kind;
  const routed = (): boolean => planner.stops().length > 1;

  const [found, setFound] = createSignal<Found>(NONE);
  const [nearest, setNearest] = createSignal<readonly PlaceRow[]>(lastNearest.get(ctx) ?? []);
  const [near, setNear] = createSignal<GeoPoint | null>(null);
  const [act, setAct] = createSignal(-1);
  const [savedOnly, setSavedOnly] = createSignal(false);
  const [trip, setTrip] = createSignal<{ key: string; way: Preview } | null>(null);
  const [covered, setCovered] = createSignal(0);
  const [failed, setFailed] = createSignal(false);

  const q = createMemo(() => ui.query().trim());
  const position = createMemo<Place | null>(() => {
    const text = q();
    if (!/\d/.test(text)) return null;
    const r = parseCoordinate(text);
    return r.ok ? { ...r.value, name: formatCoordinate(r.value.lat, r.value.lng), kind: "place" } : null;
  });

  /** Asking the list where it is, or telling it, lays the page out: only when
   * it has been scrolled at all. */
  let scrolled = false;
  const toTop = (): void => {
    if (scrolled) list.scrollTop = 0;
    scrolled = false;
  };

  // ── What is in the list ──
  const measureFrom = (): GeoPoint | null => {
    const what = ui.searchFor();
    const stops = planner.stops();
    if (what.kind === "to") return startPlace(ctx) ?? stops[0] ?? null;
    if (what.kind === "from") return planner.boatAt() ?? stops[0] ?? null;
    const i = what.kind === "add" ? stops.length - 1 : stops.findIndex((s) => s.id === what.id);
    return stops[i - 1] ?? planner.boatAt();
  };
  const askNearest = createLatest(
    (at: GeoPoint) => places.nearest(at, ASK),
    (_, rows) => {
      if (!rows) return;
      lastNearest.set(ctx, rows);
      setNearest(rows);
    },
  );
  const askFound = createLatest(
    (text: string) => places.search(text, untrack(near) ?? { lng: 0, lat: 0 }, ASK),
    (text, rows) => {
      if (!untrack(active) || untrack(q) === "") return;
      batch(() => {
        setFailed(!rows);
        const was = untrack(found);
        const all = joined(was.q === text ? was.rows : [], rows ?? []);
        if (was.q !== text || all !== was.rows) setFound({ q: text, rows: all });
      });
      if (enter && text === untrack(q)) choose(first());
    },
  );
  /** Enter came before the answer: take the first row once it is there. */
  let enter = false;

  const settled = (): boolean => savedOnly() || q() === "" || found().q === q();
  /** Not `q` itself: a letter more changes no line before its answer is here. */
  const asking = createMemo(() => (savedOnly() ? q() : q() === "" ? "" : null));
  const rows = createMemo<readonly SearchRow[]>((was) => {
    if (!active()) return was;
    const text = asking();
    // Until the first answer the list stays as it was.
    if (text === null && found().q === "" && !position()) return was;
    return searchRows({
      what: ui.searchFor(),
      q: text ?? (found().q || untrack(q)),
      found: found().rows,
      position: position(),
      nearest: nearest(),
      recent: places.recent(),
      near: near(),
      stops: planner.stops(),
      last: planner.last(),
      saved: planner.savedRoutes(),
      savedOnly: savedOnly(),
      hasBoat: planner.boatAt() !== null,
      tap: `or ${pc() ? "click" : "tap"} the chart${kind() === "to" && planner.travel() === "manual" ? " to draw" : ""}`,
    });
  }, []);
  /** As many lines as were ever needed: a spare one is hidden, not taken away. */
  const lines = createMemo<readonly (SearchRow | null)[]>((was) => {
    const now = rows();
    return now.length >= was.length ? now : [...now, ...Array<null>(was.length - now.length).fill(null)];
  }, []);
  const picks = createMemo(() => rows().flatMap((r, i) => (r.kind === "head" ? [] : [i])));
  const first = (): PickRow | undefined => rows()[picks()[0] ?? -1] as PickRow | undefined;
  /** The highlighted line; typing highlights the first one by itself. */
  const lit = createMemo(() => picks()[act()] ?? -1);
  const litPlace = createMemo<Place | null>(
    () => {
      const r = rows()[lit()];
      return active() && kind() !== "from" && r?.kind === "place" ? r.place : null;
    },
    null,
    { equals: (a, b) => a === b || (!!a && !!b && placeKey(a) === placeKey(b)) },
  );

  /** The sheet around it may still be on its way in, and cannot take the focus. */
  const focusInput = (tries = 30): void => {
    requestAnimationFrame(() => {
      if (!active()) return;
      input.focus({ preventScroll: true });
      if (document.activeElement !== input && tries > 0) focusInput(tries - 1);
    });
  };
  createEffect(
    on([active, () => ui.searchFor(), () => ui.from(), () => planner.boatAt() !== null], ([on], was) => {
      if (!on) return;
      const at = measureFrom();
      setNear(at && { lng: at.lng, lat: at.lat });
      if (at) {
        const here = places.known("", at, ASK);
        if (here.length) setNearest(here);
        askNearest.ask({ lng: at.lng, lat: at.lat });
      }
      if (was && was[0] === on && was[1] === ui.searchFor()) return;
      batch(() => {
        setSavedOnly(false);
        setAct(-1);
        setTrip(null);
        setFailed(false);
      });
      toTop();
      // On a touch screen that would bring up the keyboard over the list.
      if (pc()) focusInput();
    }),
  );
  /** The list follows a letter in the same frame, but not inside the key press:
   * the browser lays the page out there once more by itself. */
  let due = 0;
  const follow = (): void => {
    cancelAnimationFrame(due);
    due = 0;
    const text = untrack(q);
    toTop();
    batch(() => {
      if (text === "") {
        askFound.drop();
        setFound(NONE);
        setAct(-1);
        return;
      }
      setAct(0);
      if (untrack(savedOnly)) return;
      // The harbours around are here already; the server knows the rest.
      const at = untrack(near);
      const here = at ? places.known(text, at, ASK) : [];
      if (here.length) setFound({ q: text, rows: here });
      askFound.ask(text);
    });
  };
  createEffect(
    on(q, (text) => {
      enter = false;
      if (input.value.trim() !== text) input.value = ui.query();
      if (!due) due = requestAnimationFrame(follow);
    }),
  );
  onCleanup(() => cancelAnimationFrame(due));
  createEffect(() => {
    if (active()) return;
    input.blur();
    enter = false;
  });

  // ── The way to the one place pointed at ──
  let asked = 0;
  const show = (to: Place, way: Preview): void => ui.setPreview({ ...way, to });
  createEffect(
    on(litPlace, (to, before) => {
      const mine = ++asked;
      if (!to) {
        // Not ours to clear on closing, nor when the mouse is on the chart.
        if (before && active() && ui.preview()?.to === before) ui.setPreview(null);
        setTrip(null);
        return;
      }
      const what = ui.searchFor();
      const timer = setTimeout(() => {
        const how =
          what.kind === "add" ? { kind: "add" as const } : what.kind === "change" ? { kind: "change" as const, id: what.id } : { kind: "to" as const, from: ui.from() };
        planner.preview(to, how).then(
          (way) => {
            if (!way || mine !== asked || !active()) return;
            setTrip({ key: placeKey(to), way });
            show(to, way);
          },
          () => {},
        );
      }, REST_MS);
      onCleanup(() => clearTimeout(timer));
    }),
  );
  /** Back from the chart to the same row: its way again, without asking. */
  const again = (): void => {
    const to = litPlace();
    const t = trip();
    if (to && t?.key === placeKey(to) && ui.preview()?.to !== to) show(to, t.way);
  };

  // ── Picking ──
  const choose = (r: PickRow | undefined): void => {
    enter = false;
    if (!r) return;
    if (r.kind === "place") pickPlace(ctx, r.place);
    else if (r.kind === "boat") {
      const boat = boatPlace(ctx);
      if (boat) pickPlace(ctx, boat);
    } else if (r.kind === "last") openLastRoute(ctx);
    else openSavedRoute(ctx, r.route);
  };
  // An answer may change the lines between press and release: what was pressed
  // counts.
  let pressed: PickRow | null = null;
  const lineOf = (e: Event): number => {
    const el = (e.target as Element).closest<HTMLElement>("[data-i]");
    return el ? Number(el.dataset.i) : -1;
  };
  const rowAt = (e: Event): PickRow | null => {
    const r = rows()[lineOf(e)];
    return r && r.kind !== "head" ? r : null;
  };
  const onClick = (e: MouseEvent): void => {
    const r = e.detail === 0 ? rowAt(e) : (pressed ?? rowAt(e));
    pressed = null;
    if (!r || !(e.target as Element).closest("[data-i]")) return;
    if ((e.target as Element).closest("[data-back]")) {
      if (r.kind === "route") openSavedRoute(ctx, r.route, true);
    } else choose(r);
  };
  const onMouse = (e: PointerEvent): void => {
    // A list scrolling under a resting mouse is not pointing.
    if (e.pointerType !== "mouse" || (e.movementX === 0 && e.movementY === 0)) return;
    const i = picks().indexOf(lineOf(e));
    if (i < 0) return;
    if (i !== act()) setAct(i);
    else again();
  };
  const onKey = (e: KeyboardEvent): void => {
    if (e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
    const take = (): void => {
      e.preventDefault();
      e.stopPropagation();
    };
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      take();
      const n = picks().length;
      if (!n) return;
      setAct((i) => Math.max(0, Math.min(n - 1, i + (e.key === "ArrowDown" ? 1 : -1))));
      again();
      inner.children[lit()]?.scrollIntoView({ block: "nearest" });
    } else if (e.key === "Enter" && e.target === input) {
      take();
      if (due) follow();
      if (settled()) choose(rows()[lit()] as PickRow | undefined);
      else enter = true;
    } else if (e.key === "Escape" && ui.query() !== "") {
      take();
      ui.setQuery("");
    }
  };

  // ── Going back ──
  const back = (): void => {
    if (savedOnly()) setSavedOnly(false);
    else if (!leaveSearch(ctx)) planner.close();
  };
  useBackDismiss(() => active() && !routed() && kind() !== "to", () => void leaveSearch(ctx));
  useBackDismiss(() => active() && savedOnly(), () => setSavedOnly(false));

  /** The other end: "From Boat" while asking for the target, and vice versa. */
  const other = (): { label: string; name: string } => {
    const stops = planner.stops();
    if (kind() === "from") return { label: "To", name: routed() ? stops[stops.length - 1]!.name || "a point" : "Where to?" };
    const from = ui.from();
    return { label: "From", name: from ? from.name || formatCoordinate(from.lat, from.lng) : planner.boatAt() ? "Boat" : "Choose a start" };
  };
  const toOther = (): void => {
    const stops = planner.stops();
    if (kind() === "to") ui.openSearch({ kind: "from" });
    else if (routed()) openSearch(ctx, { kind: "change", id: stops[stops.length - 1]!.id });
    else ui.openSearch({ kind: "to" });
  };
  const title = (): string => {
    const what = ui.searchFor();
    if (what.kind === "to") return "Where to?";
    if (what.kind === "from") return "Start where?";
    if (what.kind === "add") return "Stop at";
    const s = planner.stops().find((x) => x.id === what.id);
    return `Instead of ${s?.name || "this point"}`;
  };

  // ── Sizes: told by the browser, never asked for ──
  onMount(() => {
    const parts = new Map<Element, number>([[head, 0], [inner, 0], [foot, 0]]);
    const ro = new ResizeObserver((all) => {
      for (const e of all) parts.set(e.target, e.borderBoxSize[0]?.blockSize ?? 0);
      let sum = 0;
      for (const h of parts.values()) sum += h;
      p.onHeight?.(Math.ceil(sum));
    });
    for (const el of parts.keys()) ro.observe(el);
    const view = window.visualViewport;
    const seen = (): void => {
      const hidden = view ? window.innerHeight - view.height - view.offsetTop : 0;
      setCovered(view && view.scale < 1.01 && hidden > KEYBOARD_PX ? Math.round(hidden) : 0);
    };
    view?.addEventListener("resize", seen);
    view?.addEventListener("scroll", seen);
    onCleanup(() => {
      ro.disconnect();
      view?.removeEventListener("resize", seen);
      view?.removeEventListener("scroll", seen);
    });
  });
  const lifted = (): number => (active() && !pc() ? covered() : 0);

  return (
    <div class="rp rp-find" data-device={ctx.device()} style={{ "padding-bottom": lifted() ? `${lifted()}px` : undefined }} on:keydown={onKey}>
      <div ref={head} class="rp-q" data-kind={kind()}>
        <button type="button" class="rp-ib" aria-label={kind() === "to" && !routed() && !savedOnly() ? "Close" : "Back"} onClick={back}>
          <Show when={kind() === "to" && !routed() && !savedOnly()} fallback={<ArrowLeft size={pc() ? 18 : 22} />}>
            <X size={pc() ? 18 : 22} />
          </Show>
        </button>
        <div class="rp-qs">
          <Show when={(kind() === "to" || kind() === "from") && planner.session().kind === "plan"}>
            <button type="button" class="rp-other" onClick={toOther}>
              <span>{other().label}</span>
              <b>{other().name}</b>
            </button>
          </Show>
          <input
            ref={input}
            class="rp-in"
            type="text"
            autocomplete="off"
            autocapitalize="off"
            autocorrect="off"
            spellcheck={false}
            enterkeyhint="go"
            role="combobox"
            aria-expanded="true"
            aria-autocomplete="list"
            aria-controls="rp-list"
            aria-activedescendant={lit() >= 0 ? `rp-o-${lit()}` : undefined}
            aria-label={title()}
            placeholder={title()}
            onInput={(e) => ui.setQuery(e.currentTarget.value)}
            onFocus={() => !pc() && p.onTyping?.(true)}
            onBlur={() => !pc() && p.onTyping?.(false)}
          />
        </div>
        <Show when={kind() === "to" && planner.session().kind === "plan"}>
          <div class="rp-by" role="group" aria-label="Plan for">
            <Index each={TRAVEL}>
              {(t) => (
                <button type="button" aria-pressed={planner.travel() === t()[0]} title={t()[2]} onMouseDown={(e) => e.preventDefault()} onClick={() => planner.setTravel(t()[0])}>
                  {t()[1]}
                </button>
              )}
            </Index>
          </div>
        </Show>
      </div>
      <div
        ref={list}
        class="rp-list pl-scroll"
        id="rp-list"
        role="listbox"
        aria-label={title()}
        aria-busy={!settled()}
        // The input keeps the focus: losing it takes the keyboard away and moves
        // the line from under the finger before the tap is over.
        on:scroll={{ handleEvent: () => (scrolled = true), passive: true }}
        onMouseDown={(e) => e.preventDefault()}
        onPointerDown={(e) => (pressed = rowAt(e))}
        onPointerMove={onMouse}
        onClick={onClick}
      >
        <div ref={inner} class="rp-rows">
          <Index each={lines()}>{(row, i) => <Line row={row()} i={i} lit={lit() === i} />}</Index>
          <Show when={failed() && q() !== "" && !savedOnly()}>
            <div class="rp-hd">
              <span>The search did not answer</span>
            </div>
          </Show>
        </div>
      </div>
      <div ref={foot} class="rp-ft" hidden={kind() !== "to" || lifted() > 0}>
        <button
          type="button"
          class="rp-b"
          aria-pressed={savedOnly()}
          onClick={() =>
            batch(() => {
              ui.setQuery("");
              setSavedOnly((v) => !v);
              setAct(-1);
            })
          }
        >
          <Show when={savedOnly()} fallback={<Star size={17} />}>
            <Glyph name="harbour" size={17} />
          </Show>
          {savedOnly() ? "Harbours" : "Saved routes"}
        </button>
      </div>
    </div>
  );

  /** One line, heading and place in one: its elements stay the same ones while
   * the list changes, because making them is what costs time. */
  function Line(l: { row: SearchRow | null; i: number; lit: boolean }): JSX.Element {
    const head = (): Extract<SearchRow, { kind: "head" }> | null => (l.row?.kind === "head" ? l.row : null);
    const place = (): Extract<SearchRow, { kind: "place" }> | null => (l.row?.kind === "place" ? l.row : null);
    const route = (): Extract<SearchRow, { kind: "route" }> | null => (l.row?.kind === "route" ? l.row : null);
    const name = (): string => {
      const r = l.row;
      switch (r?.kind) {
        case "place":
          return r.place.name || formatCoordinate(r.place.lat, r.place.lng);
        case "boat":
          return "Boat";
        case "last":
          return r.title;
        case "route":
          return r.route.name;
        default:
          return "";
      }
    };
    const parts = createMemo(() => marked(name(), savedOnly() ? q() : found().q));
    const under = createMemo(() => {
      const r = route()?.route;
      if (!r) return "";
      const stops = r.waypoints.filter((w, i, all) => i === 0 || i === all.length - 1 || w.stop);
      return stops.map((w) => w.name).filter(Boolean).join(", ");
    });
    const way = createMemo<Preview | null>(() => {
      if (!l.lit) return null;
      const r = place();
      const t = trip();
      return r && t?.key === placeKey(r.place) ? t.way : null;
    });
    const far = (): string => {
      const w = way();
      if (w) {
        if (w.none) return "";
        return w.extraNm !== undefined ? `+${nm1(Math.max(0, w.extraNm))}` : nm1(w.nm);
      }
      if (l.row?.kind === "last") return nm1(l.row.nm);
      const nm = place()?.nm;
      return nm === null || nm === undefined ? "" : nm1(nm);
    };
    const when = (): string => {
      const w = way();
      if (!w) return "";
      if (w.none) return "no way for your boat";
      return w.extraSecs !== undefined ? `+${duration(Math.max(0, w.extraSecs))}` : `${duration(w.secs)}, ${clock(w.etaMs)}`;
    };
    const icon = (): GlyphName => {
      const r = l.row;
      return r?.kind === "place" ? (r.place.kind === "harbour" ? "harbour" : "place") : r?.kind === "boat" ? "boat" : "route";
    };
    return (
      <div class="rp-li" role="presentation">
        <div class="rp-hd" role="presentation" hidden={!head()}>
          <span>{head()?.text ?? ""}</span>
          <span>{head()?.note ?? ""}</span>
        </div>
        <div class="rp-r" role="presentation" data-i={l.i} hidden={!l.row || !!head()} classList={{ "rp-lit": l.lit && pc() }}>
          <div class="rp-o" role="option" id={`rp-o-${l.i}`} aria-selected={l.lit}>
            <Glyph name={icon()} size={pc() ? 17 : 19} />
            <div class="rp-n">
              <b>
                {parts()[0]}
                <strong>{parts()[1]}</strong>
                {parts()[2]}
              </b>
              <span>{under()}</span>
            </div>
            <div class="rp-w" classList={{ "rp-way1": !!way() }}>
              <b>{far()}</b>
              <span>{when()}</span>
            </div>
          </div>
          <Show when={route()}>
            {(r) => (
              <button type="button" class="rp-ib" data-back tabindex="-1" aria-label={`Open ${r().route.name} in reverse`} title="In reverse">
                <Glyph name="reverse" size={18} />
              </button>
            )}
          </Show>
        </div>
      </div>
    );
  }
}
