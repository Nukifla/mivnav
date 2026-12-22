import { createMemo, type Component } from "solid-js";
import type { Icon } from "./head";

const f = (v: number) => v.toFixed(1);

/** An arrow that runs straight and then bends the way the boat will turn. */
export function bend(deg: number): string {
  const r = (deg * Math.PI) / 180;
  const x = Math.sin(r) * 23;
  const y = 1 - Math.cos(r) * 23;
  const barb = (g: number) => `${f(x + Math.sin(g) * 13)} ${f(y - Math.cos(g) * 13)}`;
  return `M0 26V10Q0 1 ${f(x * 0.42)} ${f(1 + (y - 1) * 0.42)}L${f(x)} ${f(y)}M${barb(r + 2.4)}L${f(x)} ${f(y)}L${barb(r - 2.4)}`;
}

const PATHS = {
  flag: ["M-10 24V-20h22l-6 8 6 8H-10", 5.5],
  anchor: ["M0 -13V22M-9 -5H9M-20 6Q-18 22 0 22T20 6M-20 6l-5 5M-20 6l6 4M20 6l5 5M20 6l-6 4M0 -23a5 5 0 1 0 0.01 0Z", 4.6],
  left: ["M24 0H-20M-4 -17L-21 0 -4 17", 6.5],
  right: ["M-24 0H20M4 -17L21 0 4 17", 6.5],
} as const;

export const Glyph: Component<{ icon: Icon; ref?: (el: SVGSVGElement) => void; class?: string }> = (p) => {
  const d = createMemo(() => (p.icon.kind === "turn" ? bend(p.icon.deg) : PATHS[p.icon.kind][0]));
  const w = () => (p.icon.kind === "turn" ? 6 : PATHS[p.icon.kind][1]);
  return (
    <svg ref={p.ref} class={p.class} width="34" height="32" viewBox="-29 -26 58 54" aria-hidden="true">
      <path d={d()} stroke-width={w()} fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  );
};
