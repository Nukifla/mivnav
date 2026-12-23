/**
 * One drag for finger, pen and mouse, built on pointer events.
 *
 * Sharing with native scrolling: `touch-action` leaves the other axis to the
 * browser. Inside `scrollEl` both want the same axis, so the browser is allowed
 * to scroll and we claim the gesture (by refusing its touchmove) only when the
 * content has nowhere left to go that way. That is decided once, at the slop.
 * Once the browser scrolls it sends `pointercancel` and the finger is its own.
 */
import { createVelocityTracker, DRAG_SLOP_PX, lockAxis, SNAP_MOMENTUM_MS } from "../../gesture";
import { beginMotion } from "./busy";

export interface DragInfo {
  /** Travel since the drag took hold; the slop itself is not included, so
   * nothing jumps at the start. */
  dx: number;
  dy: number;
  /** px/s over the last moments. */
  vx: number;
  vy: number;
  /** Position in the window. */
  x: number;
  y: number;
  event: PointerEvent;
}

export interface DragConfig {
  axis: "x" | "y" | "both";
  /** Travel before a press becomes a drag. Default 8, for a mouse 4. */
  slop?: number;
  /** Ignore the mouse. */
  touchOnly?: boolean;
  filter?: (e: PointerEvent) => boolean;
  /** Content inside (or equal to) the element that scrolls by itself. */
  scrollEl?: () => HTMLElement | undefined;
  /** Asked once, at the slop, with the travel so far. */
  canStart?: (dir: { dx: number; dy: number }) => boolean;
  /** Asked on press: is the thing under way? Then the press catches it at once,
   * without slop, and letting go again is a drag of zero length, not a tap. */
  moving?: () => boolean;
  onStart(d: DragInfo): void;
  onMove(d: DragInfo): void;
  onEnd(d: DragInfo): void;
  /** The drag was taken away. Without this, `onEnd` is called with no speed. */
  onCancel?(): void;
  onTap?(e: PointerEvent): void;
}

const MOUSE_SLOP_PX = 4;
/** A click belonging to the finished drag comes well within this. */
const CLICK_GUARD_MS = 400;
/** A finger in one place this long has stopped. */
const REST_MS = 50;
/** How often a drag checks that its element still exists. */
const GONE_CHECK_MS = 200;

/** Where a throw lands: the value plus the speed carried a little further. */
export function project(v: number, pxPerSec: number, horizonMs = SNAP_MOMENTUM_MS): number {
  return v + (pxPerSec * horizonMs) / 1000;
}

/** How far the content can still scroll each way, px. */
export interface ScrollRoom {
  up: number;
  down: number;
  left: number;
  right: number;
}

export type Verdict = "wait" | "take" | "leave";

/** What to do with a press that has travelled `dx,dy`. "leave" is final: the
 * gesture belongs to someone else. */
export function decideDrag(p: {
  dx: number;
  dy: number;
  axis: DragConfig["axis"];
  slop: number;
  /** null: no scrolling content under the finger. */
  room: ScrollRoom | null;
}): Verdict {
  const { dx, dy, axis, slop, room } = p;
  if (axis === "both" ? Math.hypot(dx, dy) < slop : lockAxis(dx, dy, slop) === null) return "wait";
  const way = Math.abs(dx) > Math.abs(dy) ? "x" : "y";
  if (axis !== "both" && way !== axis) return "leave";
  if (room) {
    // The finger pulls the content along: moving down reveals what is above.
    const left =
      way === "y" ? (dy > 0 ? room.up : room.down) : dx > 0 ? room.left : room.right;
    // Fractional scroll positions never quite reach the end.
    if (left > 1) return "leave";
  }
  return "take";
}

/** Travel with the slop taken off, along the direction moved. */
export function withoutSlop(dx: number, dy: number, slop: number): { dx: number; dy: number } {
  const d = Math.hypot(dx, dy);
  if (d <= slop) return { dx: 0, dy: 0 };
  const k = (d - slop) / d;
  return { dx: dx * k, dy: dy * k };
}

export function touchActionFor(axis: DragConfig["axis"], scrolls: boolean): string {
  if (scrolls) return "pan-x pan-y";
  return axis === "x" ? "pan-y" : axis === "y" ? "pan-x" : "none";
}

function scrollRoom(el: HTMLElement): ScrollRoom {
  return {
    up: el.scrollTop,
    down: el.scrollHeight - el.clientHeight - el.scrollTop,
    left: el.scrollLeft,
    right: el.scrollWidth - el.clientWidth - el.scrollLeft,
  };
}

/** Pointers already dragging something. With nested draggables the innermost
 * hears first and wins; the others let go. */
const claimed = new Set<number>();
/** Pointers whose press was already used up by a long press: no tap for them. */
const spent = new Set<number>();

const TEXT_FIELDS = "input, textarea, select, [contenteditable]:not([contenteditable=false])";

/** Fields need the press themselves: a mouse selects text, a slider slides. */
function ownsPress(e: PointerEvent): boolean {
  const t = e.target as Partial<Element> | null;
  if (!t || typeof t.closest !== "function") return false;
  return t.closest(e.pointerType === "mouse" ? TEXT_FIELDS : "input[type=range]") !== null;
}

function windowOf(el: HTMLElement): Window {
  return el.ownerDocument.defaultView ?? window;
}

/** Swallows the click that a finished drag leaves behind, and only that one. */
function guardClick(win: Window): void {
  const stop = (): void => {
    clearTimeout(timer);
    win.removeEventListener("click", onClick, true);
    win.removeEventListener("pointerdown", stop, true);
  };
  const onClick = (e: MouseEvent): void => {
    if (e.detail === 0) return; // keyboard or script, not this pointer
    e.preventDefault();
    e.stopPropagation();
    stop();
  };
  const timer = setTimeout(stop, CLICK_GUARD_MS);
  win.addEventListener("click", onClick, true);
  win.addEventListener("pointerdown", stop, true); // a new press is a new click
}

export function bindDrag(el: HTMLElement, cfg: DragConfig): () => void {
  let endPress: (() => void) | null = null;
  let live = false;

  const onDown = (down: PointerEvent): void => {
    if (endPress || down.button !== 0 || !down.isPrimary || claimed.has(down.pointerId)) return;
    const mouse = down.pointerType === "mouse";
    if ((mouse && cfg.touchOnly) || ownsPress(down)) return;
    if (cfg.filter && !cfg.filter(down)) return;

    const id = down.pointerId;
    const win = windowOf(el);
    const slop = cfg.slop ?? (mouse ? MOUSE_SLOP_PX : DRAG_SLOP_PX);
    // Read here, while nothing moves; a mouse never scrolls by dragging.
    const scroller = mouse ? undefined : cfg.scrollEl?.();
    const room = scroller?.contains(down.target as Node | null) ? scrollRoom(scroller) : null;
    const velX = createVelocityTracker();
    const velY = createVelocityTracker();
    let originX = down.clientX;
    let originY = down.clientY;
    let release: (() => void) | null = null;
    let watch: ReturnType<typeof setInterval> | undefined;

    const sample = (e: PointerEvent): void => {
      velX.push(e.timeStamp, e.clientX);
      velY.push(e.timeStamp, e.clientY);
    };
    const info = (e: PointerEvent): DragInfo => ({
      dx: e.clientX - originX,
      dy: e.clientY - originY,
      vx: velX.velocity() * 1000,
      vy: velY.velocity() * 1000,
      x: e.clientX,
      y: e.clientY,
      event: e,
    });
    let last = down;

    const take = (e: PointerEvent): void => {
      live = true;
      claimed.add(id);
      release = beginMotion();
      // Chromium reports a removed element only with the finger's next move.
      watch = setInterval(() => {
        if (!el.isConnected) abort();
      }, GONE_CHECK_MS);
      try {
        el.setPointerCapture(id);
      } catch {
        // Pointer already gone; the window listeners still end the drag.
      }
      cfg.onStart(info(e));
    };

    /** Ends the press whatever state it is in, exactly once. */
    const finish = (how: () => void): void => {
      if (endPress !== abort) return;
      endPress = null;
      const wasLive = live;
      live = false;
      clearInterval(watch);
      for (const [type, fn] of listeners) win.removeEventListener(type, fn, true);
      try {
        if (wasLive) {
          guardClick(win);
          if (el.hasPointerCapture(id)) el.releasePointerCapture(id);
        }
        how();
      } finally {
        if (wasLive) claimed.delete(id);
        // After the callback: the animation it starts takes over seamlessly.
        release?.();
      }
    };

    const abort = (): void => {
      const wasLive = live;
      finish(() => {
        if (!wasLive) return;
        if (cfg.onCancel) cfg.onCancel();
        else cfg.onEnd({ ...info(last), vx: 0, vy: 0 });
      });
    };

    const onMove = (e: PointerEvent): void => {
      if (e.pointerId !== id) return;
      // The release happened where we could not see it, or the element is gone.
      if ((mouse && e.buttons === 0) || !el.isConnected) return abort();
      last = e;
      sample(e);
      if (live) return cfg.onMove(info(e));
      if (claimed.has(id)) return abort();
      const dx = e.clientX - down.clientX;
      const dy = e.clientY - down.clientY;
      const verdict = decideDrag({ dx, dy, axis: cfg.axis, slop, room });
      if (verdict === "wait") return;
      if (verdict === "leave" || (cfg.canStart && !cfg.canStart({ dx, dy }))) return abort();
      const rest = withoutSlop(dx, dy, slop);
      originX = e.clientX - rest.dx;
      originY = e.clientY - rest.dy;
      take(e);
      if (live) cfg.onMove(info(e));
    };

    const onUp = (e: PointerEvent): void => {
      if (e.pointerId !== id) return;
      if (live) {
        // Lifting off repeats the last place: no movement of its own, and as a
        // sample it would brake the throw. After a rest it does count.
        const still = e.clientX === last.clientX && e.clientY === last.clientY;
        if (!still || e.timeStamp - last.timeStamp > REST_MS) sample(e);
        finish(() => cfg.onEnd(info(e)));
      } else {
        const tap = !spent.has(id) && !claimed.has(id);
        finish(() => {
          if (tap) cfg.onTap?.(e);
        });
      }
    };

    const onLost = (e: PointerEvent): void => {
      if (e.pointerId === id) abort();
    };
    /** Touch hands its pointer to the pressed child; losing that is not the end.
     * Only losing ours is, or the element being removed (then it is told to the
     * document). */
    const onLostCapture = (e: PointerEvent): void => {
      if (e.pointerId === id && live && (e.target === el || !el.isConnected)) abort();
    };
    const onOtherDown = (e: PointerEvent): void => {
      if (e.pointerId !== id && e.pointerType === "touch") abort();
    };
    const onHidden = (): void => {
      if (win.document.hidden) abort();
    };
    // A mouse drag must not turn into text selection or a dragged picture.
    const onNative = (e: Event): void => {
      if (mouse) e.preventDefault();
    };

    const listeners = [
      ["pointermove", onMove],
      ["pointerup", onUp],
      ["pointercancel", onLost],
      ["lostpointercapture", onLostCapture],
      ["pointerdown", onOtherDown],
      ["visibilitychange", onHidden],
      ["selectstart", onNative],
      ["dragstart", onNative],
    ] as [string, EventListener][];

    endPress = abort;
    for (const [type, fn] of listeners) win.addEventListener(type, fn, true);
    sample(down);
    if (cfg.moving?.()) take(down);
  };

  // The browser may scroll until a touchmove is refused.
  const onTouchMove = (e: TouchEvent): void => {
    if (live && e.cancelable) e.preventDefault();
  };
  // Blocking touch listeners make scrolling wait for us: only where needed.
  const blocks = Boolean(cfg.scrollEl || cfg.moving);

  const touchAction = el.style.touchAction;
  el.style.touchAction = touchActionFor(cfg.axis, Boolean(cfg.scrollEl));
  el.addEventListener("pointerdown", onDown);
  if (blocks) el.addEventListener("touchmove", onTouchMove, { passive: false });

  return () => {
    endPress?.();
    el.style.touchAction = touchAction;
    el.removeEventListener("pointerdown", onDown);
    if (blocks) el.removeEventListener("touchmove", onTouchMove);
  };
}

/** Calls `cb` when a press stays put for `ms`. The press then no longer counts
 * as a tap or click, but may still go on to become a drag. */
export function longPress(
  el: HTMLElement,
  ms: number,
  cb: (e: PointerEvent) => void,
): () => void {
  let endPress: (() => void) | null = null;

  const onDown = (down: PointerEvent): void => {
    endPress?.();
    if (down.button !== 0 || !down.isPrimary) return;
    const id = down.pointerId;
    const win = windowOf(el);
    const slop = down.pointerType === "mouse" ? MOUSE_SLOP_PX : DRAG_SLOP_PX;
    let fired = false;

    const stop = (): void => {
      endPress = null;
      clearTimeout(timer);
      for (const [type, fn] of listeners) win.removeEventListener(type, fn, true);
      // Later, so a drag on the same press still sees the mark.
      if (fired) setTimeout(() => spent.delete(id), 0);
    };
    const onMove = (e: PointerEvent): void => {
      if (e.pointerId !== id || fired) return;
      if (Math.hypot(e.clientX - down.clientX, e.clientY - down.clientY) >= slop) stop();
    };
    const onEnd = (e: PointerEvent): void => {
      if (e.pointerId !== id) return;
      if (fired && e.type === "pointerup") guardClick(win);
      stop();
    };
    const onOtherDown = (e: PointerEvent): void => {
      if (e.pointerId !== id) stop();
    };
    // Android opens its own menu on a long press and takes the finger away.
    const onMenu = (e: Event): void => {
      if (down.pointerType !== "mouse") e.preventDefault();
    };

    const listeners = [
      ["pointermove", onMove],
      ["pointerup", onEnd],
      ["pointercancel", onEnd],
      ["pointerdown", onOtherDown],
      ["contextmenu", onMenu],
    ] as [string, EventListener][];

    const timer = setTimeout(() => {
      if (!el.isConnected || claimed.has(id)) return stop();
      fired = true;
      spent.add(id);
      cb(down);
    }, ms);
    endPress = stop;
    for (const [type, fn] of listeners) win.addEventListener(type, fn, true);
  };

  el.addEventListener("pointerdown", onDown);
  return () => {
    endPress?.();
    el.removeEventListener("pointerdown", onDown);
  };
}
