// A drag that Escape takes back. The key is listened for only while something
// is being dragged; it is part of the gesture, not a shortcut.

import { bindDrag, type DragConfig } from "../motion";

export interface Gesture {
  /** Take back what is being dragged, if anything. */
  cancel(): void;
  off(): void;
}

/** After Escape the button is still down: the click it ends in is not one. */
function swallowClick(): void {
  const stop = (): void => {
    window.removeEventListener("click", eat, true);
    window.removeEventListener("pointerdown", stop, true);
  };
  const eat = (e: MouseEvent): void => {
    if (e.detail === 0) return; // from the keyboard
    e.preventDefault();
    e.stopPropagation();
    stop();
  };
  window.addEventListener("click", eat, true);
  window.addEventListener("pointerdown", stop, true);
}

export function bindGesture(el: HTMLElement, cfg: DragConfig & { onCancel: () => void }): Gesture {
  let live = false;
  const onKey = (e: KeyboardEvent): void => {
    if (e.key !== "Escape") return;
    e.preventDefault();
    e.stopPropagation();
    cancel();
  };
  const ended = (): void => {
    live = false;
    window.removeEventListener("keydown", onKey, true);
  };
  const wrapped: DragConfig = {
    ...cfg,
    onStart(d) {
      live = true;
      window.addEventListener("keydown", onKey, true);
      cfg.onStart(d);
    },
    onEnd(d) {
      ended();
      cfg.onEnd(d);
    },
    onCancel() {
      ended();
      cfg.onCancel();
    },
  };
  let unbind = bindDrag(el, wrapped);
  const cancel = (): void => {
    if (!live) return;
    swallowClick();
    unbind(); // ends the press the way a lost pointer does
    unbind = bindDrag(el, wrapped);
  };
  return {
    cancel,
    off() {
      unbind();
      ended();
    },
  };
}
