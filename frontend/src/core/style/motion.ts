// Motion tokens, JS side. The canonical values are in index.css `@theme`
// (`--duration-sheet`, `--ease-sheet`, `--duration-close-fallback`); mirrored
// here because the sheets' `setTimeout` fallback needs a number, not `var()`.
// Must stay equal to the CSS tokens.

/**
 * How long a sheet waits for `transitionend` before forcing the unmount.
 * Mirrors `--duration-close-fallback`; must be >= any sheet-settle duration so
 * it never truncates a real transition. Normally never fires.
 */
export const CLOSE_FALLBACK_MS = 420;
