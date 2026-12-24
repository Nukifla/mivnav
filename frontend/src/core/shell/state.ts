// The new dashboard's shared state, made once in App.tsx: the app's commands
// need it as much as Shell.tsx does.

import { createSignal, untrack, type Accessor, type Setter } from "solid-js";
import { owningTab } from "../chrome/config";
import { deviceSetting } from "../persist";
import type { ModeState } from "../chrome/modes";
import { createCorner, type Corner } from "./corner/state";
import type { ShellCtx } from "./ctx";
import { MENU_W } from "./corner/place";
import { createMotion, SPRING } from "./motion";

export interface ShellDeps
  extends Pick<ShellCtx, "reg" | "widgetReg" | "chrome" | "setChrome" | "menu" | "gps" | "link" | "yielded"> {
  /** Opens what has a tool of its own instead of a page (the anchor). True
   * when it did. */
  openTool?: (instrumentId: string) => boolean;
  modes: ModeState;
}

export interface ShellState {
  ctx: ShellCtx;
  setSize: Setter<{ w: number; h: number }>;
  setTopUsed: Setter<number>;
  corner: Corner;
}

export function createShellState(d: ShellDeps): ShellState {
  const [size, setSize] = createSignal(
    { w: 0, h: 0 },
    { equals: (a, b) => a.w === b.w && a.h === b.h },
  );
  const [topUsed, setTopUsed] = createSignal(0);
  const [isOpen, setIsOpen] = createSignal(false);
  const [barAsked, setBarAsked] = createSignal(0);
  const [foldAsked, setFoldAsked] = createSignal(0);
  const [request, setRequest] = createSignal<{ tab: string; n: number }>();
  const open = createMotion(0, SPRING.sheet);
  const [stage, setStage] = deviceSetting<0 | 1>("shell.shelfStage", { coerce: (raw) => (raw === 0 ? 0 : 1) });
  const [low, setLowTo] = createSignal(0);
  const tucked = (): boolean => stage() === 0 && low() < 0;
  const shut = (): number => (tucked() ? low() : 0);
  const setOpen = (yes: boolean, velocity?: number): void => {
    setIsOpen(yes);
    void open.to(yes ? 1 : untrack(shut), velocity === undefined ? undefined : { velocity });
  };
  const corner = createCorner({
    size,
    coarse: () => d.chrome().pointerCoarse,
    topUsed,
    modes: d.modes,
    dashboard: isOpen,
    closeDashboard: () => setOpen(false),
    onOpen: () => {
      // On a phone, and on a narrow tablet, there is no room for both.
      const { w } = untrack(corner.free);
      if (untrack(isOpen) && untrack(corner.device) !== "pc" && w < MENU_W.tablet + 130) setOpen(false);
    },
  });
  return {
    setSize,
    setTopUsed,
    corner,
    ctx: {
      reg: d.reg,
      widgetReg: d.widgetReg,
      chrome: d.chrome,
      setChrome: d.setChrome,
      menu: d.menu,
      gps: d.gps,
      link: d.link,
      yielded: d.yielded,
      open,
      isOpen,
      setOpen,
      tucked,
      setTucked: (yes) => void setStage(yes ? 0 : 1),
      shut,
      low,
      setLow(v) {
        if (v === untrack(low)) return;
        setLowTo(v);
        if (!untrack(isOpen) && open.target() !== untrack(shut)) open.set(untrack(shut));
      },
      show(id) {
        if (d.openTool?.(id)) return;
        const tab = owningTab(untrack(d.chrome), id);
        if (tab) setRequest((r) => ({ tab: tab.id, n: (r?.n ?? 0) + 1 }));
        setOpen(true);
      },
      request,
      showBar() {
        // On a phone the open dashboard leaves the bar only its line.
        if (untrack(corner.device) === "phone" && untrack(isOpen)) setOpen(false);
        setBarAsked((n) => n + 1);
      },
      barAsked,
      foldBar: () => void setFoldAsked((n) => n + 1),
      foldAsked,
      corner,
      topUsed,
      size,
    },
  };
}

/** Is the new dashboard in use on this device? */
export const shellOn = (chrome: Accessor<{ shell?: { on: boolean } }>): boolean => chrome().shell?.on ?? false;
