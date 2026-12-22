// Distance from the anchor over the last hour, as SVG paths. No DOM.

export interface PlotBox {
  w: number;
  h: number;
  /** Samples across the whole width. */
  n: number;
  limitM: number | null;
}
export interface Plot {
  line: string;
  area: string;
  /** Height of the limit, px from the top; null without one. */
  limitY: number | null;
  empty: boolean;
}

/** Room under the curve for its caption, and above it. */
const FOOT = 20;
const HEAD = 6;

/** Newest sample at the right edge. Every gap ends one piece and starts the
 * next: a line across it would claim to know where the boat was. */
export function plotPaths(samples: ArrayLike<number | null>, box: PlotBox): Plot {
  const { w, h, n, limitM } = box;
  let most = Math.max(limitM ?? 0, 12);
  for (let i = 0; i < samples.length; i++) most = Math.max(most, samples[i] ?? 0);
  const top = most * 1.18;
  const y = (m: number) => (h - FOOT - (Math.max(0, m) / top) * (h - FOOT - HEAD)).toFixed(1);
  const x = (i: number) => (w - ((samples.length - 1 - i) / Math.max(1, n - 1)) * w).toFixed(1);
  const base = h - FOOT;
  let line = "";
  let area = "";
  let from = -1;
  const close = (end: number) => {
    if (from < 0) return;
    // A lone sample still counts: round line ends make it a dot.
    if (from === end) line += "h0.01";
    else area += `L${x(end)} ${base}Z`;
    from = -1;
  };
  for (let i = Math.max(0, samples.length - n); i < samples.length; i++) {
    const m = samples[i];
    if (m === null || m === undefined || !Number.isFinite(m)) {
      close(i - 1);
      continue;
    }
    const next = samples[i + 1];
    const alone = from < 0 && (i + 1 >= samples.length || next === null || next === undefined || !Number.isFinite(next));
    if (from < 0) {
      from = i;
      line += `M${x(i)} ${y(m)}`;
      if (!alone) area += `M${x(i)} ${base}L${x(i)} ${y(m)}`;
    } else {
      line += `L${x(i)} ${y(m)}`;
      area += `L${x(i)} ${y(m)}`;
    }
  }
  close(samples.length - 1);
  return { line, area, limitY: limitM === null ? null : Number(y(limitM)), empty: line === "" };
}
