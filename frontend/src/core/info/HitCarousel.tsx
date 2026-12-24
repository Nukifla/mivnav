// One hit's detail, and the phone way to the others: the shared detail slide
// (HitSlide), used for the single-hit tap, the desktop detail and every phone
// carousel slide, plus the horizontal carousel that cycles hits on a phone.

import {
  createEffect,
  createMemo,
  createResource,
  createSignal,
  For,
  Index,
  indexArray,
  onCleanup,
  on,
  onMount,
  Show,
  type Accessor,
  type Component,
} from "solid-js";
import ChevronRight from "lucide-solid/icons/chevron-right";
import Copy from "lucide-solid/icons/copy";
import MapPinPlus from "lucide-solid/icons/map-pin-plus";
import Navigation from "lucide-solid/icons/navigation";
import Ruler from "lucide-solid/icons/ruler";
import RouteIcon from "lucide-solid/icons/route";
import X from "lucide-solid/icons/x";
import { copyText } from "../clipboard";
import { formatCoordinate } from "../coordinate";
import { createPagerDrag, createScrubSelect, useSheetDrag } from "../gesture";
import { beginMotion, createMotion, SPRING, whenCalm } from "../shell/motion";
import { routePlanner } from "../routePlanner";
import { SectionLabel } from "../ui/Text";
import { createHitDetail, hitKey } from "./detail";
import { HitIcon } from "./HitIcon";
import { POINT_PROVIDER_ID } from "./pointProvider";
import type { InfoState } from "./state";
import type {
  InfoDetail,
  InfoHit,
  InfoAction,
  InfoNote,
  InfoNoteBody,
  InfoPoint,
  InfoProvider,
  InfoRow,
} from "./types";

/** Which side of an `InfoNote.alt` toggle is currently shown. `"primary"` is
 * `note.label`/`note.load` (TXTDSC — international, the default); `"alt"` is
 * `note.alt` (NTXTDS — national). */
type NoteLang = "primary" | "alt";

/** State behind one `NoteBlock`. Each side's `load` fires at most once no
 * matter how many times the language is toggled (two independent `wanted`
 * latches) — so a fetched body is reused. Defaults to `"primary"` (TXTDSC, #87-fork).
 * An inline note (`display: "inline"`) starts open with its primary side
 * already wanted, so it loads on mount — still exactly once. */
export function createNoteState(note: InfoNote) {
  const inline = note.display === "inline";
  const [open, setOpen] = createSignal(inline);
  const [lang, setLang] = createSignal<NoteLang>("primary");
  const [primaryWanted, setPrimaryWanted] = createSignal(inline);
  const [altWanted, setAltWanted] = createSignal(false);
  const [primaryBody] = createResource(primaryWanted, () => note.load());
  // A falsy source means createResource fetches nothing until both the
  // toggle exists and has been reached — no non-null assertion needed.
  const [altBody] = createResource(
    () => (altWanted() ? note.alt : undefined),
    (alt) => alt.load(),
  );

  const want = (l: NoteLang) => (l === "alt" ? setAltWanted(true) : setPrimaryWanted(true));

  // An inline note has no disclosure: it is always open.
  const toggleOpen = () => {
    if (inline) return;
    setOpen((o) => !o);
    want(lang());
  };
  const toggleLang = () => {
    const next: NoteLang = lang() === "primary" ? "alt" : "primary";
    setLang(next);
    if (open()) want(next);
  };

  const active = () =>
    lang() === "alt" && note.alt
      ? { label: note.alt.label, body: altBody }
      : { label: note.label, body: primaryBody };

  return { note, inline, open, toggleOpen, lang, toggleLang, active };
}

export type NoteState = ReturnType<typeof createNoteState>;

/**
 * The note states behind the notes of the detail on screen — and they belong
 * to its HIT. A note's state (its load, its body, open/language) is created
 * once per hit and reused for as long as that hit stays shown, so a live
 * re-resolve of the same hit (a fresh `InfoDetail` per tick) neither reloads
 * a note nor rebuilds its nodes. When a DIFFERENT hit is shown in the same
 * slot (the desktop panel swapping to B while A is open, the phone's
 * single-hit sheet likewise), every state is dropped and B's notes get new
 * ones that load B's bodies; coming back to A builds A's afresh.
 *
 * `detail` must only ever be the record OF `hit` (`createHitDetail`
 * guarantees that): the owner is keyed on the hit's identity while a record
 * is present, so the notes can never be paired with another hit's states.
 */
export function createHitNotes(
  hit: Accessor<InfoHit | undefined>,
  detail: Accessor<InfoDetail | undefined>,
): Accessor<NoteState[]> {
  const owner = createMemo(() => {
    const h = hit();
    return h && detail() ? hitKey(h) : undefined;
  });
  // Re-run only when the OWNER changes (a memo'd string, so a tick of the same
  // hit stops here); the re-run disposes the previous hit's states. Within
  // one owner, `indexArray` maps a note slot to a state once, like the `Index`
  // it replaces — later ticks' fresh note objects don't rebuild it.
  const mapper = createMemo(() =>
    owner() === undefined
      ? undefined
      : indexArray(
          () => detail()?.notes ?? [],
          (note) => createNoteState(note()),
        ),
  );
  // Eager, so an inline note starts loading as soon as its record is here,
  // not when something first happens to read the list.
  return createMemo(() => mapper()?.() ?? []);
}

/** What a failed `note.load()` shows. Contract: `InfoNote.load` must reject
 * with prose fit for the panel (see `fetchChartText` in ./chartProvider.ts) —
 * a non-`Error` or message-less rejection falls back to the generic line. */
export function noteError(error: unknown): string {
  const message = error instanceof Error ? error.message.trim() : "";
  return message || "Couldn’t load this note.";
}

/** A loaded `InfoNoteBody`: prose as a TEXT node (never markup), or the
 * provider's own component for a structured body. */
const NoteBody: Component<{ body: InfoNoteBody | undefined }> = (props) => (
  <Show
    when={typeof props.body === "function" ? (props.body as Component) : undefined}
    keyed
    fallback={
      <p class="whitespace-pre-wrap break-words text-xs leading-snug text-fg">
        {props.body as string | undefined}
      </p>
    }
  >
    {(Body) => <Body />}
  </Show>
);

/** One `InfoNote` (./types.ts): fetches its prose on first open; when
 * `note.alt` is present (TXTDSC/NTXTDS pair, #87-fork) adds a toggle to the
 * national-language body. An inline note drops the disclosure button and its
 * label entirely — the body (or its loading/error line) IS the block. */
const NoteBlock: Component<{ state: NoteState }> = (props) => {
  const state = props.state;
  return (
    <div class="space-y-1">
      <Show when={!state.inline}>
        <button
          type="button"
          class="-my-0.5 flex w-full items-center gap-0.5 rounded py-0.5 text-left text-[11.5px] font-semibold text-fg-2 hover:text-fg active:brightness-95 pointer-coarse:min-h-11 focus-ring"
          aria-expanded={state.open()}
          onClick={state.toggleOpen}
        >
          <ChevronRight
            size={13}
            class="shrink-0 transition-transform"
            classList={{ "rotate-90": state.open() }}
          />
          {state.note.label}
        </button>
      </Show>
      <Show when={state.open()}>
        <Show when={state.note.alt}>
          <button
            type="button"
            class="cursor-pointer rounded text-[11px] text-fg-2 underline decoration-dotted underline-offset-2 hover:text-accent focus-ring"
            onClick={state.toggleLang}
          >
            {state.lang() === "alt"
              ? (state.note.altToggle?.alt ?? "National")
              : (state.note.altToggle?.primary ?? "International")}
          </button>
        </Show>
        <Show
          when={!state.active().body.loading}
          fallback={<div class="text-xs text-fg-2">Loading…</div>}
        >
          <Show
            when={!state.active().body.error}
            fallback={
              <div class="text-xs text-alarm">{noteError(state.active().body.error)}</div>
            }
          >
            <NoteBody body={state.active().body()} />
          </Show>
        </Show>
      </Show>
    </div>
  );
};

/** How long a copy's verdict stays on the row before reverting. */
export const COPY_FEEDBACK_MS = 1600;

/** What a tap on a copy row leaves behind. */
export type CopyStatus = "idle" | "copied" | "failed";

/** The word a copy's outcome puts on the row. `undefined` while idle — the row
 * shows its value and the copy icon then, and nothing else. */
export function copyStatusLabel(status: CopyStatus): string | undefined {
  if (status === "copied") return "Copied";
  if (status === "failed") return "Copy failed";
  return undefined;
}

/** `copyText` falls back to `document.execCommand`: the boat is plain HTTP,
 * so there's no `navigator.clipboard`; failure says "Copy failed" rather than
 * silently no-op. Stable `<button>` (only the child swaps), same reason `HitDetailBody` below uses `Index`. */
const CopyableValue: Component<{ row: Accessor<InfoRow> }> = (props) => {
  const [status, setStatus] = createSignal<CopyStatus>("idle");
  let timer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(timer));
  const run = async () => {
    const ok = await copyText(props.row().copy ?? props.row().value);
    setStatus(ok ? "copied" : "failed");
    clearTimeout(timer);
    timer = setTimeout(() => setStatus("idle"), COPY_FEEDBACK_MS);
  };
  return (
    <button
      type="button"
      class="inline-flex cursor-pointer items-center gap-1 rounded underline decoration-dotted underline-offset-2 hover:text-accent focus-ring"
      aria-label={`Copy ${props.row().label}`}
      title="Copy"
      onClick={() => void run()}
    >
      <span>{props.row().value}</span>
      <Show when={status() === "idle"}>
        <Copy size={11} class="shrink-0 opacity-60" />
      </Show>
      {/* Pre-exists the verdict (empty while idle): a screen reader only
          announces a change inside a region it was already watching. */}
      <span
        aria-live="polite"
        class="shrink-0 text-[10px] uppercase tracking-wide no-underline empty:hidden"
        classList={{ "text-alarm": status() === "failed", "text-fg-2": status() === "copied" }}
      >
        {copyStatusLabel(status()) ?? ""}
      </span>
    </button>
  );
};

/** `Index` not `For` (#5th-attempt-carousel-stuck): a fresh `InfoDetail` on
 * every live tick made `For`'s by-reference keys rebuild nodes mid-gesture,
 * killing a touch iOS never retargets and freezing the pager. */
const HitDetailBody: Component<{
  detail: InfoDetail | undefined;
  notes: NoteState[];
}> = (props) => (
  <>
    <Show when={props.detail} fallback={<div class="text-xs text-fg-2">Loading…</div>}>
      {(resolved) => (
        <>
          <Index each={resolved().sections}>
            {(section) => (
              <Show when={section().rows.length > 0}>
                <section class="space-y-1">
                  <Show when={section().label}>
                    <SectionLabel>{section().label}</SectionLabel>
                  </Show>
                  <dl class="space-y-0.5">
                    <Index each={section().rows}>
                      {(row) => (
                        <div
                          class="flex justify-between gap-3"
                          classList={{ "font-semibold text-alarm": row().emphasis }}
                        >
                          <dt class="shrink-0 text-fg-2">{row().label}</dt>
                          <dd class="text-right">
                            <Show when={row().copy === undefined} fallback={<CopyableValue row={row} />}>
                              <Show when={row().onClick} fallback={row().value}>
                                <button
                                  type="button"
                                  class="cursor-pointer rounded underline decoration-dotted underline-offset-2 hover:text-accent"
                                  onClick={() => row().onClick?.()}
                                >
                                  {row().value}
                                </button>
                              </Show>
                            </Show>
                          </dd>
                        </div>
                      )}
                    </Index>
                  </dl>
                </section>
              </Show>
            )}
          </Index>
          {/* `For` over states that are stable per hit (createHitNotes): a tick
              keeps every node; a different hit gets new states, new blocks. */}
          <For each={props.notes}>{(state) => <NoteBlock state={state} />}</For>
          <Show when={resolved().links?.length}>
            <div class="space-y-0.5">
              <Index each={resolved().links}>
                {(link) => (
                  <a
                    href={link().href}
                    target="_blank"
                    rel="noopener noreferrer"
                    class="block break-all text-xs text-accent underline decoration-dotted underline-offset-2 hover:brightness-110 focus-ring"
                  >
                    {link().label}
                  </a>
                )}
              </Index>
            </div>
          </Show>
        </>
      )}
    </Show>
  </>
);

/** Two-tap "Go to" gate, for when it follows at once: `"arm"` on first tap while
 * a route is followed (a mis-tap can't discard a planned passage), `"proceed"`
 * on confirm or when nothing is followed. With a route planner nothing is
 * replaced before Go is pressed there, so one tap is enough. */
export function goHereGate(following: boolean, armed: boolean, planner: boolean): "arm" | "proceed" {
  return following && !armed && !planner ? "arm" : "proceed";
}

/**
 * One hit shown in full: the pressed-point actions ("Go here", "Measure"),
 * then its record (HitDetailBody). Owns the resolve (createHitDetail) so a
 * carousel slide stays live on *its own* hit while neighbours sit idle.
 */
/** One action. Takes an accessor, not a value: `detail` re-resolves at least
 * once a second on a live vessel with new action objects, so anything keyed on
 * the object rebuilds the button mid-press. The mouse-up then lands on a new
 * element, no click fires, and the tap is lost. See `ActionButtons`. */
const ActionButton: Component<{ action: Accessor<InfoAction>; onClose: () => void }> = (props) => {
  const [asking, setAsking] = createSignal(false);
  // Drafts held here, opened from the action once: `detail` re-resolving while
  // someone types must not reset their text.
  const [draft, setDraft] = createSignal<Record<string, string> | undefined>();
  let formEl: HTMLFormElement | undefined;
  const open = () => {
    const form = props.action().form;
    if (form) {
      setDraft(Object.fromEntries(form.fields.map((f) => [f.key, f.value])));
      // Opened to type into: the first text field takes the cursor, its
      // text selected so a default name ("Mark 3") is typed over. Next tick:
      // from `onMount` the write is batched and the form isn't rendered yet.
      queueMicrotask(() => {
        const first = formEl?.querySelector<HTMLInputElement | HTMLTextAreaElement>("input, textarea");
        first?.focus();
        first?.select();
      });
    } else if (props.action().confirm) setAsking(true);
    else perform();
  };
  onMount(() => {
    if (props.action().form?.autoOpen?.()) open();
  });
  const cancel = (): boolean => {
    if (!draft()) return false;
    setDraft(undefined);
    return props.action().form?.cancel?.() ?? false;
  };
  // Escape / the panel closing unmounts an open form: that's a cancel too.
  onCleanup(() => void cancel());
  const perform = () => {
    setAsking(false);
    const action = props.action();
    action.run();
    if (!action.keepOpen) props.onClose();
  };
  return (
    <Show
      when={!draft()}
      fallback={
        <form
          ref={formEl}
          class="flex w-full flex-col gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            const values = draft();
            setDraft(undefined);
            if (values) props.action().form?.submit(values);
          }}
        >
          <Index each={props.action().form?.fields}>
            {(field) => {
              const common = () => ({
                class: "hi-field",
                "aria-label": field().label,
                placeholder: field().label,
                maxLength: field().maxLength,
                value: draft()?.[field().key] ?? "",
                onInput: (e: { currentTarget: { value: string } }) => {
                  const value = e.currentTarget.value;
                  setDraft((d) => ({ ...d, [field().key]: value }));
                },
              });
              const options = field().options;
              if (options) {
                return (
                  <select
                    class="hi-field"
                    aria-label={field().label}
                    value={draft()?.[field().key] ?? ""}
                    onChange={(e) => {
                      const value = e.currentTarget.value;
                      setDraft((d) => ({ ...d, [field().key]: value }));
                    }}
                  >
                    <Index each={options}>
                      {(o) => (
                        <option value={o().value} selected={o().value === draft()?.[field().key]}>
                          {o().label}
                        </option>
                      )}
                    </Index>
                  </select>
                );
              }
              return field().multiline ? (
                <textarea {...common()} rows={3} />
              ) : (
                <input {...common()} />
              );
            }}
          </Index>
          <div class="flex justify-end gap-2">
            <button
              type="button"
              class="hi-b"
              onClick={() => {
                if (cancel()) props.onClose();
              }}
            >
              Cancel
            </button>
            <button type="submit" class="hi-b hi-ink">
              {props.action().form?.submitLabel ?? "Save"}
            </button>
          </div>
        </form>
      }
    >
    <Show
      when={asking() && props.action().confirm}
      fallback={
        <button
          type="button"
          class="hi-b"
          onClick={open}
        >
          <Show when={props.action().icon}>
            {(icon) => {
              const Icon = icon();
              return <Icon class="size-4 shrink-0" />;
            }}
          </Show>
          {props.action().label}
        </button>
      }
    >
      {(confirm) => (
        <div class="hi-btns">
          <span class="font-semibold">{confirm().question}</span>
          <button type="button" class="hi-b hi-red" onClick={perform}>
            {confirm().label}
          </button>
          <button
            type="button"
            class="hi-b"
            onClick={() => setAsking(false)}
          >
            Cancel
          </button>
        </div>
      )}
    </Show>
    </Show>
  );
};

/** A detail's action buttons. `Index`, not `For`: see `ActionButton`. */
const ActionButtons: Component<{
  actions: readonly InfoAction[] | undefined;
  onClose: () => void;
}> = (props) => (
  <Show when={props.actions?.length}>
    <div class="hi-btns">
      <Index each={props.actions}>
        {(action) => <ActionButton action={action} onClose={props.onClose} />}
      </Index>
    </div>
  </Show>
);

/** A subtitle that is nothing but a measure ("6.5 m", "5–10 m"): its number and
 * its unit, for showing it large. */
export function measureParts(subtitle: string | undefined): { value: string; unit: string } | undefined {
  const m = /^([<>≥≤~]?\s?[-−]?\d[\d.,]*(?:\s?[–-]\s?\d[\d.,]*)?)\s?(m|ft|fm|kn)$/.exec(subtitle?.trim() ?? "");
  return m ? { value: m[1]!, unit: m[2]! } : undefined;
}

const HitName: Component<{ title: string; subtitle?: string }> = (props) => {
  const measure = createMemo(() => measureParts(props.subtitle));
  return (
    <div class="hi-name" classList={{ "hi-num": !!measure() }}>
      <h3>{props.title}</h3>
      <Show when={props.subtitle}>
        <p>
          <Show when={measure()} fallback={props.subtitle}>
            {(m) => (
              <>
                {m().value}
                <small>{m().unit}</small>
              </>
            )}
          </Show>
        </p>
      </Show>
    </div>
  );
};

export const HitSlide: Component<{
  providers: readonly InfoProvider[];
  hit: Accessor<InfoHit | undefined>;
  goHere?: (to: InfoPoint, label?: string) => void;
  canGoHere?: Accessor<boolean>;
  /** Is a route currently being FOLLOWED? When so, a "Go to" without a planner
   * arms before it replaces that passage; absent → assume not following. */
  isFollowing?: Accessor<boolean>;
  measureFrom?: (from: InfoPoint) => void;
  /** Drop a new mark here; the new mark opens its own panel. */
  addMark?: (at: InfoPoint) => void;
  /** Start the manual route editor with this (open-water) point as point 1. */
  newRouteFrom?: (at: InfoPoint) => void;
  /** The icon is already shown above (the phone's strip). */
  noIcon?: boolean;
  /** Show a close button: the PC and tablet card, which can't be swiped away. */
  closeButton?: boolean;
  onClose: () => void;
}> = (props) => {
  // Resolved for this hit and kept current for as long as its source says it
  // has changed — an open panel is a claim about *now*. See ./detail.ts.
  const detail = createHitDetail(props.providers, props.hit);
  const notes = createHitNotes(props.hit, detail);

  const target = (): InfoPoint | undefined => props.hit()?.lngLat;
  const label = () => detail()?.title ?? props.hit()?.title;
  const canGo = () => (props.canGoHere ? props.canGoHere() : true);
  const following = () => (props.isFollowing ? props.isFollowing() : false);
  // With no route planner registered (core/routePlanner.ts), App wires the
  // STRAIGHT-line Go to (no router, no hazard check) — the button says which.
  const goTitle = () =>
    routePlanner() ? "Go here" : "Go to — straight line from the boat, not checked for hazards";
  const [armed, setArmed] = createSignal(false);
  const goHere = () => {
    const to = target();
    if (!to || !props.goHere || !canGo()) return;
    if (goHereGate(following(), armed(), !!routePlanner()) === "arm") {
      setArmed(true);
      return;
    }
    setArmed(false);
    props.goHere(to, label());
    props.onClose();
  };
  // No fix needed — measure doesn't touch the boat — so unlike "Go here" it's
  // never disabled where it appears.
  const measure = () => {
    const to = target();
    if (!to || !props.measureFrom) return;
    props.measureFrom(to);
    props.onClose();
  };
  // Not on a mark's own panel — there's already one there. No onClose: the
  // new mark replaces this panel with its own (`Marks.dropAt`).
  const canAddMark = () => !!props.addMark && props.hit()?.providerId !== "marks";
  const addMark = () => {
    const at = target();
    if (!at || !props.addMark) return;
    props.addMark(at);
  };
  // Open water only: anything else has a subject of its own to act on. A route
  // planner does by-hand routes too: one way in, not two.
  const canNewRoute = () => !!props.newRouteFrom && !routePlanner() && props.hit()?.providerId === POINT_PROVIDER_ID;
  const newRoute = () => {
    const at = target();
    if (!at || !props.newRouteFrom) return;
    props.newRouteFrom(at);
    props.onClose();
  };

  return (
    <div class="hi-slide">
      <Show when={detail()?.title ?? props.hit()?.title}>
        {(t) => (
          <div class="hi-head">
            <Show when={!props.noIcon && props.hit()}>
              {(hit) => (
                <div class="hi-tile">
                  <HitIcon hit={hit()} providers={props.providers} class="size-6" chipClass="size-6 text-[13px]" />
                </div>
              )}
            </Show>
            <HitName title={t()} subtitle={detail()?.subtitle ?? props.hit()?.subtitle} />
            {/* A bare spot on the chart is named by its position already. */}
            <Show when={props.hit()?.providerId !== POINT_PROVIDER_ID && target()}>
              {(pt) => (
                <div class="hi-at">
                  <span>{formatCoordinate(pt().lat, pt().lng)}</span>
                </div>
              )}
            </Show>
            <Show when={props.closeButton}>
              <button type="button" class="hi-x" aria-label="Close" title="Close" onClick={() => props.onClose()}>
                <X size={16} />
              </button>
            </Show>
          </div>
        )}
      </Show>
      {/* The subject's own actions (e.g. the route's "Edit route"), carried on
          the detail — each hands the chart back, closing the panel after. */}
      <ActionButtons actions={detail()?.actions} onClose={props.onClose} />
      {/* Hidden when the subject has no point to aim at (a live vessel has no
          coordinate to name); each button appears only when its handler is wired. */}
      <Show when={target()}>
          <div>
            {/* Armed: gives way to an explicit Keep / Replace pair, so a stray
                tap can't silently discard the passage being sailed. */}
            <Show
              when={!armed()}
              fallback={
                <div class="hi-tools">
                  <button type="button" class="hi-b" onClick={() => setArmed(false)}>
                    Keep
                  </button>
                  <button type="button" class="hi-b hi-ink" onClick={goHere}>
                    Replace route?
                  </button>
                </div>
              }
            >
              <div class="hi-tools">
                <Show when={props.goHere}>
                  <button type="button" class="hi-t hi-ink" title={goTitle()} disabled={!canGo()} onClick={goHere}>
                    <Navigation size={15} aria-hidden="true" />
                    {routePlanner() ? "Go here" : "Go to"}
                  </button>
                </Show>
                <Show when={canAddMark()}>
                  <button type="button" class="hi-t" title="Add a mark here" onClick={addMark}>
                    <MapPinPlus size={15} aria-hidden="true" />
                    Mark
                  </button>
                </Show>
                <Show when={canNewRoute()}>
                  <button type="button" class="hi-t" title="New route from here" onClick={newRoute}>
                    <RouteIcon size={15} aria-hidden="true" />
                    Route
                  </button>
                </Show>
                <Show when={props.measureFrom}>
                  <button type="button" class="hi-t" title="Measure from here" onClick={measure}>
                    <Ruler size={15} aria-hidden="true" />
                    Measure
                  </button>
                </Show>
              </div>
            </Show>
            <Show when={props.goHere && !canGo()}>
              <p class="hi-note">No position fix — can’t route from the boat.</p>
            </Show>
            <Show when={armed()}>
              <p class="hi-note">Replaces the route you’re following.</p>
            </Show>
          </div>
      </Show>
      <div class="hi-body">
        <HitDetailBody detail={detail()} notes={notes()} />
      </div>
      <ActionButtons actions={detail()?.footerActions} onClose={props.onClose} />
    </div>
  );
};

/** The carousel position readout: per-hit icons in a row, current one on a
 * plate, rest dimmed. Tap jumps; a drag scrubs live ({@link createScrubSelect}). The
 * strip scrolls rather than squashing icons; the selected one stays in view. */
const CarouselIndicator: Component<{
  state: InfoState;
  providers: readonly InfoProvider[];
}> = (props) => {
  const count = () => props.state.hits().length;
  let rowEl: HTMLElement | undefined;

  const scrub = createScrubSelect({
    count,
    onSelect: (i) => props.state.select(i),
  });

  // `inline: "nearest"` is a no-op while the icon is fully shown, so a
  // mid-strip select never jerks the row; only an edge one nudges it.
  createEffect(() => {
    const i = props.state.index();
    rowEl
      ?.querySelector<HTMLElement>(`[data-scrub-item="${i}"]`)
      ?.scrollIntoView({ block: "nearest", inline: "nearest" });
  });

  return (
    <div
      ref={(el) => {
        rowEl = el;
        scrub.bindRow(el);
      }}
      class="hi-strip"
    >
      <For each={props.state.hits()}>
        {(hit, i) => {
          const selected = () => i() === props.state.index();
          return (
            <button
              type="button"
              data-scrub-item={i()}
              aria-label={`Show ${i() + 1} of ${count()}`}
              aria-current={selected() ? "true" : undefined}
              onClick={() => props.state.select(i())}
            >
              <HitIcon hit={hit} providers={props.providers} class="size-5" chipClass="size-5 text-[11px]" />
            </button>
          );
        }}
      </For>
    </div>
  );
};

/**
 * The phone way to the other hits: a horizontal pager driven by a single
 * hand-rolled recogniser owning BOTH axes ({@link createPagerDrag}). See
 * docs/architecture/pager-drag.md for why it must own `touch-action: none`.
 */
export const HitCarousel: Component<{
  state: InfoState;
  providers: readonly InfoProvider[];
  goHere?: (to: InfoPoint, label?: string) => void;
  canGoHere?: Accessor<boolean>;
  isFollowing?: Accessor<boolean>;
  measureFrom?: (from: InfoPoint) => void;
  addMark?: (at: InfoPoint) => void;
  newRouteFrom?: (at: InfoPoint) => void;
}> = (props) => {
  const sheet = useSheetDrag();
  const [pitch, setPitch] = createSignal(0);
  let viewportEl: HTMLDivElement | undefined;
  let trackEl: HTMLDivElement | undefined;

  // Slide PITCH = gap between adjacent slide starts, measured off two
  // rendered slides; a lone slide falls back to the viewport width.
  const track = createMotion(0, SPRING.snap);
  onCleanup(() => track.dispose());
  const measure = (): void => {
    const kids = trackEl?.children;
    if (kids && kids.length >= 2) {
      setPitch((kids[1] as HTMLElement).offsetLeft - (kids[0] as HTMLElement).offsetLeft);
    } else if (viewportEl) {
      setPitch(viewportEl.clientWidth);
    }
  };

  const pager = createPagerDrag({
    index: props.state.index,
    count: () => props.state.hits().length,
    pitch,
    onSelect: (i) => props.state.select(i),
    // Non-null on this phone-only path; the ref guard below skips binding if
    // ever mounted outside a sheet.
    sheet: sheet!,
    position: () => track.value(),
  });

  // The dashboard's movement (shell/motion): follows the finger, keeps its
  // speed on release, and has the chart hold still meanwhile.
  createEffect(() => {
    if (!pager.dragging()) return;
    const release = beginMotion();
    onCleanup(() => setTimeout(release, 0));
  });
  createEffect(
    on(pager.offset, (x) => {
      if (pager.dragging() || !pager.animate()) track.set(x);
      else void track.to(x, { velocity: pager.velocity() * 1000 || undefined });
    }),
  );
  // Only the slide shown and its neighbours are painted. A step further is
  // prepared once the movement is over.
  const [near, setNear] = createSignal(props.state.index());
  createEffect(on(props.state.index, (i) => onCleanup(whenCalm(() => setNear(i)))));
  const painted = (i: number) => Math.abs(i - near()) <= 1 || i === props.state.index();

  onMount(measure);
  const observe = (el: HTMLElement): void => {
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => measure());
    ro.observe(el);
    onCleanup(() => ro.disconnect());
  };

  return (
    <div>
      <CarouselIndicator state={props.state} providers={props.providers} />
      <div
        ref={(el) => {
          viewportEl = el;
          if (sheet) pager.bindViewport(el);
          observe(el);
        }}
        class="touch-none overflow-hidden"
      >
        {/* Gutter is the flex `gap`, off-screen between settled slides, shown
            only mid-swipe. */}
        <div
          ref={(el) => {
            trackEl = el;
            onCleanup(track.track(el, (x) => ({ transform: `translate3d(${x.toFixed(2)}px,0,0)` })));
          }}
          class="flex gap-4"
        >
          <For each={props.state.hits()}>
            {(listed, i) => (
              <div class="w-full min-w-0 shrink-0" style={{ visibility: painted(i()) ? undefined : "hidden" }}>
                <HitSlide
                  providers={props.providers}
                  hit={() => listed}
                  goHere={props.goHere}
                  canGoHere={props.canGoHere}
                  isFollowing={props.isFollowing}
                  measureFrom={props.measureFrom}
                  addMark={props.addMark}
                  newRouteFrom={props.newRouteFrom}
                  noIcon
                  onClose={() => props.state.close()}
                />
              </div>
            )}
          </For>
        </div>
      </div>
    </div>
  );
};
