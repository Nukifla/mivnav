import { createMemo, Match, Show, Switch, type Component } from "solid-js";
import type { AlarmIcon, AlarmPicture } from "./types";

const PATH = {
  depth: "M29 6v30M16 25l13 13 13-13M8 51h42",
  anchor: "M29 14V49M20 22H38M9 33Q11 49 29 49T49 33M9 33l-5 5M9 33l6 4M49 33l5 5M49 33l-6 4M29 4a5 5 0 1 0 .01 0Z",
  mob: "M29 6a23 23 0 1 0 .01 0ZM29 19.5a9.5 9.5 0 1 0 .01 0ZM13 13l9 9M45 13l-9 9M13 45l9-9M45 45l-9-9",
  warn: "M29 8L53 49H5ZM29 23V35M29 41.5v.5",
} as const;

/** The alarm's own sign, 58 × 58. */
export const Sign: Component<{ icon: AlarmIcon }> = (p) => (
  <svg width="58" height="58" viewBox="0 0 58 58" aria-hidden="true">
    <Show when={p.icon.kind === "dial" && p.icon} fallback={<path class="stroke" d={PATH[p.icon.kind as keyof typeof PATH]} />}>
      {(d) => (
        <>
          <circle class="stroke thin" cx="29" cy="29" r="21" />
          <Show when={(d() as { deg: number | null }).deg !== null} fallback={<path class="stroke" d="M29 19v11M29 38v.5" />}>
            <path fill="currentColor" d="M29 29L18 1q11 6 22 0z" transform={`rotate(${Math.round((d() as { deg: number }).deg)} 29 29)`} />
          </Show>
        </>
      )}
    </Show>
  </svg>
);

const BOAT = "M0-10C5-4 5 4 3 9H-3C-5 4-5-4 0-10Z";
const f = (v: number) => v.toFixed(1);

/** The way past us, with the closest point no further out than the ring. */
export function passPath(at: readonly [number, number], way: readonly [number, number]): { track: string; gap: string } {
  const far = Math.hypot(at[0], at[1]);
  const len = Math.hypot(way[0], way[1]) || 1;
  // Its share of the ring says how near it is; never on top of the boat.
  const k = far > 1e-6 ? (22 * Math.min(1, Math.max(0.6, far / 0.12))) / far : 0;
  const [x, y] = [at[0] * k, -at[1] * k];
  const [ux, uy] = [way[0] / len, -way[1] / len];
  const [ex, ey] = [x + ux * 36, y + uy * 36];
  const barb = (s: number) => `${f(ex - ux * 8 - uy * 5 * s)} ${f(ey - uy * 8 + ux * 5 * s)}`;
  return { track: `M${f(x - ux * 36)} ${f(y - uy * 36)}L${f(ex)} ${f(ey)}M${barb(1)}L${f(ex)} ${f(ey)}L${barb(-1)}`, gap: `M0 0L${f(x)} ${f(y)}` };
}

/** The last minutes' depths, 88 × 60 with the bottom filled, and the limit. */
export function depthPath(samples: readonly number[], limit: number): { bottom: string; limitY: number; last: number } {
  const deep = Math.max(limit * 1.15, ...samples);
  const y = (m: number) => -30 + (Math.max(0, m) / deep) * 56;
  const pts = samples.length > 1 ? samples : [...samples, ...samples];
  const line = pts.map((m, i) => `${f(-44 + (i / Math.max(1, pts.length - 1)) * 88)} ${f(y(m))}`).join("L");
  return { bottom: pts.length ? `M${line}` : "", limitY: y(limit), last: pts.length ? y(pts.at(-1)!) : 0 };
}

export const Picture: Component<{ of: AlarmPicture }> = (p) => {
  const as = <K extends AlarmPicture["kind"]>(k: K) => (p.of.kind === k ? (p.of as Extract<AlarmPicture, { kind: K }>) : undefined);
  const ring = () => <circle r="43" opacity=".35" stroke-width="1.5" />;
  const boat = () => <path d={BOAT} fill="currentColor" stroke="none" />;
  return (
    <svg class="ac-picture" width="92" height="92" viewBox="-46 -46 92 92" aria-hidden="true">
      <Switch>
        <Match when={as("pass")}>
          {(it) => {
            const d = createMemo(() => passPath(it().at, it().way));
            return <>{ring()}<path d={d().track} /><path stroke-dasharray="3 3" d={d().gap} />{boat()}</>;
          }}
        </Match>
        <Match when={as("depth")}>
          {(it) => {
            const d = createMemo(() => depthPath(it().samples, it().limit));
            return (
              <>
                <path opacity=".15" fill="currentColor" stroke="none" d={d().bottom && `${d().bottom}V34H-44Z`} />
                <path d={d().bottom} />
                <path stroke-dasharray="4 4" opacity=".7" d={`M-44 ${f(d().limitY)}H44`} />
                <circle cx="42" cy={d().last} r="4" fill="currentColor" />
              </>
            );
          }}
        </Match>
        <Match when={as("bearing")}>
          {(it) => (
            <>
              {ring()}
              {boat()}
              <g transform={`rotate(${Math.round(it().deg)})`}><path stroke-dasharray="3 3" d="M0-14V-26" /><circle cy="-33" r="5.5" /></g>
            </>
          )}
        </Match>
      </Switch>
    </svg>
  );
};
