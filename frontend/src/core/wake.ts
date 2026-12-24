// The moments a lost connection is worth another try right now: the screen is
// looked at again, or the device says it has a network. A phone freezes a page
// in the background, so neither its timers nor its sockets can be trusted then.

/** Calls `fn` at each such moment; returns the undo. May fire twice for one. */
export function onWake(fn: () => void): () => void {
  if (typeof document === "undefined" || typeof window === "undefined") return () => {};
  const onVisible = () => {
    if (document.visibilityState === "visible") fn();
  };
  document.addEventListener("visibilitychange", onVisible);
  // Back/forward cache: restored without a visibilitychange in some browsers.
  const onShow = (e: PageTransitionEvent) => {
    if (e.persisted) fn();
  };
  window.addEventListener("pageshow", onShow);
  window.addEventListener("online", fn);
  return () => {
    document.removeEventListener("visibilitychange", onVisible);
    window.removeEventListener("pageshow", onShow);
    window.removeEventListener("online", fn);
  };
}
