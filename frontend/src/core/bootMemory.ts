// What the server last answered for each input of the first render, so opening
// the app again builds the map at once instead of waiting for the same answers.
//
// Never the last word: every remembered answer is asked for again in the
// background of the same boot, and the boot splash stays up until the server
// has confirmed the chart catalog (App's `chartsSettled`), so a remembered one
// can't pass for a live chart. Nothing live (position, AIS) belongs in here.

const PREFIX = "mivnav.boot.";

export function remembered<T>(key: string): T | undefined {
  try {
    const text = localStorage.getItem(PREFIX + key);
    return text === null ? undefined : (JSON.parse(text) as T);
  } catch {
    return undefined;
  }
}

export function remember(key: string, value: unknown): void {
  try {
    const text = JSON.stringify(value);
    if (localStorage.getItem(PREFIX + key) !== text) localStorage.setItem(PREFIX + key, text);
  } catch {
    // Storage blocked or full: the next boot waits for the server.
  }
}

/** `equals` for a signal holding server data: an identical answer must not
 * count as a change, or confirming a remembered one restyles the map. */
export const sameJson = (a: unknown, b: unknown): boolean => a === b || JSON.stringify(a) === JSON.stringify(b);
