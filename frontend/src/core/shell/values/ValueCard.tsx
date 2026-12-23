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

/** What the card may do with this value: one the user added is never urgent,
 * and one that draws itself only opens where there is no room for it. */
export function kindOf(inst: Instrument, chrome: ChromeConfig, widgetReg: WidgetRegistry = BUILT_IN) {
  const stored = chrome.dashboard.widgets[inst.id];
  const kind = stored ? widgetReg.byKind(stored.kind) : widgetReg.staticById(inst.id);
  return { kind, userAdded: !!stored || kind?.kind === "parameterized", own: inst.graphics ? undefined : kind?.render };
}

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
  const kind = createMemo(() => kindOf(p.inst, p.chrome(), p.widgetReg), undefined, { equals: (a, b) => a.kind === b.kind && a.userAdded === b.userAdded && a.own === b.own });
  const view = createMemo(() => {
    const inst = p.inst;
    const { own, userAdded } = kind();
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
      userAdded,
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
