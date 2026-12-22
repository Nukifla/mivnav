// The Solid face of ./view.ts: picks what to build and rebuilds only when its
// size, form or instrument changes.

import { createMemo, onCleanup, untrack, type Accessor, type JSX } from "solid-js";
import { insert } from "solid-js/web";
import type { ChromeConfig } from "../../chrome/config";
import type { Instrument } from "../../chrome/registry";
import { createWidgetRegistry, type WidgetRegistry } from "../../chrome/widget";
import { WIDGETS } from "../../chrome/widgets";
import { useValueEnv } from "./env";
import type { Form, Size } from "./types";
import { createValueView } from "./view";
import "./values.css";

const BUILT_IN = createWidgetRegistry(WIDGETS);

export interface ValueCardProps {
  inst: Instrument;
  size: Size;
  form: Form;
  /** The box in px. `0` for a `row`: it is as wide as its value. */
  w: number;
  h: number;
  /** On screen, or about to be. False: no work at all. */
  active: Accessor<boolean>;
  chrome: Accessor<ChromeConfig>;
  widgetReg?: WidgetRegistry;
}

export function ValueCard(p: ValueCardProps): JSX.Element {
  const env = useValueEnv();
  const fine = createMemo(() => !p.chrome().pointerCoarse);
  const stored = createMemo(() => p.chrome().dashboard.widgets[p.inst.id]);
  const kind = createMemo(() => {
    const reg = p.widgetReg ?? BUILT_IN;
    const w = stored();
    return w ? reg.byKind(w.kind) : reg.staticById(p.inst.id);
  });
  const view = createMemo(() => {
    const inst = p.inst;
    const k = kind();
    const own = inst.graphics ? undefined : k?.render;
    const narrow = p.form === "shelf" || p.form === "row";
    const render = narrow ? undefined : own;
    const o = {
      inst,
      size: p.size,
      form: p.form,
      w: p.w,
      h: p.h,
      fine: fine(),
      env,
      active: () => p.active(),
      userAdded: !!stored() || k?.kind === "parameterized",
      opens: !!own && narrow,
      // A widget that draws itself keeps its old cell, inside the card.
      host: render
        ? (into: HTMLElement) => {
            insert(into, () => render(inst, untrack(p.chrome).density));
            return () => into.replaceChildren();
          }
        : undefined,
    };
    const v = untrack(() => createValueView(o));
    onCleanup(v.dispose);
    return v;
  });
  return <>{view().el}</>;
}
