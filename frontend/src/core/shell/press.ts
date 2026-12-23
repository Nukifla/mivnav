// A press on a card as a whole. Cards can hold controls of their own (the
// pilot's buttons), and a press on one of those must never count.

const CONTROL = "button, a[href], input, select, textarea, label, [role=button], [contenteditable]";

const onControl = (e: Event): boolean => (e.target as Partial<Element> | null)?.closest?.(CONTROL) != null;

/** Click, tap, Enter or Space on `el` itself calls `open`. `can` is asked as the
 * press begins: one that stops something moving is not meant for the card. */
export function bindPress(el: HTMLElement, can: () => boolean, open: () => void): () => void {
  let refused = false;
  const onDown = (e: Event): void => void (refused = onControl(e) || !can());
  // The click can land beside the button the press began on, and the other way.
  const onClick = (e: Event): void => {
    const no = refused || onControl(e) || !can();
    refused = false;
    if (!no) open();
  };
  const onKey = (e: KeyboardEvent): void => {
    if (e.target !== el || (e.key !== "Enter" && e.key !== " ") || e.repeat || e.ctrlKey || e.metaKey || e.altKey || !can()) return;
    e.preventDefault();
    e.stopPropagation();
    open();
  };
  el.addEventListener("pointerdown", onDown);
  el.addEventListener("click", onClick);
  el.addEventListener("keydown", onKey);
  return () => {
    el.removeEventListener("pointerdown", onDown);
    el.removeEventListener("click", onClick);
    el.removeEventListener("keydown", onKey);
  };
}
