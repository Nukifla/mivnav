// The info-at-point surface: the TOP-ranked hit's detail (./rank.ts), never a
// bare list, with the rest reachable beside it (desktop: ranked list below;
// phone: swipe carousel). Reuses ../Panel.tsx, not a MapLibre popup — see
// docs/architecture/info-panel.md for the full layout/placement rationale.

import { createMemo, For, mergeProps, Show, type Accessor, type Component, type JSX } from "solid-js";
import { isCompact } from "../media";
import Sheet, { SHEET_Z } from "../chrome/Sheet";
import { createHitDetail } from "./detail";
import { HitCarousel, HitSlide } from "./HitCarousel";
import { HitIcon } from "./HitIcon";
// The phone sheet's PEEK detent. InfoMarker measures the real box instead;
// only a fit-BEFORE-open caller predicts with it (./surface.ts).
import { INFO_SHEET_MIN_PX, INFO_SHEET_PEEK } from "./surface";
import type { InfoState } from "./state";
import { cover } from "../shell/geometry";
import type { InfoHit, InfoPoint, InfoProvider } from "./types";
import "./info.css";

interface InfoPanelProps {
  state: InfoState;
  providers: readonly InfoProvider[];
  /** "Go here": route the boat to a point and follow it. Absent → no button. */
  goHere?: (to: InfoPoint, label?: string) => void;
  /** Is there a fix to route FROM? Absent → assume yes. */
  canGoHere?: Accessor<boolean>;
  /** Is a route currently being FOLLOWED? When so, "Go here" confirms (two-tap)
   * before it replaces that passage. Absent → assume not following. */
  isFollowing?: Accessor<boolean>;
  /** "Measure": enter the measure tool anchored at this point. Absent → no
   * button. Needs no fix — it measures point→point, not from the boat. */
  measureFrom?: (from: InfoPoint) => void;
  /** "Add mark": drop a new mark at this point. Absent → no button. */
  addMark?: (at: InfoPoint) => void;
  /** "New route from here" (open water): start the manual route editor
   * with this point as point 1. Absent → no button. */
  newRouteFrom?: (at: InfoPoint) => void;
}

/**
 * PC and tablet placement: bottom-left, above the man-overboard button. See
 * docs/architecture/info-panel.md. `!p-0` overrides the card's own padding so
 * the list's divider reaches the frame. `left-3.5` and `w-[300px]` are
 * restated in ./surface.ts (`INFO_CARD_*`) — test-pinned.
 */
export const DESKTOP_CLASS = "hi hi-card left-3.5 bottom-[116px] w-[300px] !p-0 overflow-hidden";

/**
 * Most hits carry a synchronous `subtitle` and show it straight away. The
 * weather wind hit has none — its glance needs an async resolve — so a
 * subtitle-less hit resolves its detail lazily instead of showing blank.
 */
const ListRowSubtitle: Component<{ hit: InfoHit; providers: readonly InfoProvider[] }> = (props) => {
  const detail = props.hit.subtitle ? undefined : createHitDetail(props.providers, () => props.hit);
  const subtitle = () => props.hit.subtitle ?? detail?.()?.subtitle;
  return (
    <Show when={subtitle()}>
      {(s) => <span>{s()}</span>}
    </Show>
  );
};

/** The PC and tablet way to the other hits: a ranked list under the detail. */
const HitList: Component<{ state: InfoState; providers: readonly InfoProvider[] }> = (props) => (
  <For each={props.state.hits()}>
    {(listed, i) => (
      <button
        type="button"
        class="hi-row"
        aria-current={i() === props.state.index() ? "true" : undefined}
        onClick={() => props.state.select(i())}
      >
        <HitIcon hit={listed} providers={props.providers} class="size-5 shrink-0" chipClass="size-5 text-[11px]" />
        <div>
          <b>{listed.title}</b>
          <ListRowSubtitle hit={listed} providers={props.providers} />
        </div>
        <Show when={listed.priority === "danger"}>
          <i>Danger</i>
        </Show>
      </button>
    )}
  </For>
);

/** `state`, still holding what it showed after it has closed: the card slides
 * away with its contents rather than emptying first. */
function lingering(state: InfoState): InfoState {
  const last = createMemo<{ hits: InfoHit[]; index: number }>(
    (prev) => (state.open() || !prev ? { hits: state.hits(), index: state.index() } : prev),
  );
  const hits = createMemo(() => last().hits);
  const index = createMemo(() => last().index);
  return { ...state, hits, index, current: createMemo(() => hits()[index()]) };
}

const InfoPanel: Component<InfoPanelProps> = (given) => {
  const props = mergeProps(given, { state: lingering(given.state) });
  const current = () => props.state.current();
  const multi = () => props.state.hits().length > 1;

  // Not shown here: every slide names its own subject.
  const title = () => current()?.title ?? "Info";

  // The single detail every surface shares; desktop/phone differ only in the
  // CONTAINER around it.
  const detail = (): JSX.Element => (
    <HitSlide
      providers={props.providers}
      hit={current}
      goHere={props.goHere}
      canGoHere={props.canGoHere}
      isFollowing={props.isFollowing}
      measureFrom={props.measureFrom}
      addMark={props.addMark}
      newRouteFrom={props.newRouteFrom}
      closeButton={!isCompact()}
      onClose={() => props.state.close()}
    />
  );

  return (
    // Fork D5: phone info sheet is NON-MODAL (chart stays interactive
    // underneath). See docs/architecture/info-panel.md.
    <Sheet
      open={props.state.open()}
      onOpenChange={(open) => !open && props.state.close()}
      title={title()}
      detents={[INFO_SHEET_PEEK, 1]}
      // `dismissable` defaults to `modal`; a non-modal sheet needs it explicit
      // or a drag-down can't close it.
      dismissable
      // Above co-existing mode sheets, below modal read drawers — see SHEET_Z.
      z={SHEET_Z.info}
      minShown={INFO_SHEET_MIN_PX}
      glide
      phoneClass="hi hi-sheet"
      bodyClass="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pb-[max(1rem,env(safe-area-inset-bottom))]"
      desktop={{ kind: "floating-card", class: DESKTOP_CLASS }}
    >
      <Show
        when={isCompact()}
        fallback={
          // Desktop stack sizing (viewport cap, list vs detail share) — see
          // docs/architecture/info-panel.md.
          <div
            class="hi-stack flex flex-col overflow-hidden"
            style={{ "max-height": `calc(100dvh - ${136 + cover().top + cover().bottom}px)` }}
          >
            <div class="hi-scroll" classList={{ "hi-shared": multi() }}>
              {detail()}
            </div>
            <Show when={multi()}>
              <div class="hi-scroll hi-list">
                <HitList state={props.state} providers={props.providers} />
              </div>
            </Show>
          </div>
        }
      >
        <Show when={multi()} fallback={detail()}>
          <HitCarousel
            state={props.state}
            providers={props.providers}
            goHere={props.goHere}
            canGoHere={props.canGoHere}
            isFollowing={props.isFollowing}
            measureFrom={props.measureFrom}
            addMark={props.addMark}
            newRouteFrom={props.newRouteFrom}
          />
        </Show>
      </Show>
    </Sheet>
  );
};

export default InfoPanel;
