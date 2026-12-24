// The corner buttons and the menu, as the rest of the app needs to know them:
// the PC's strip has the Menu button, the MOB button moves with the menu.

import { createMemo, createSignal, untrack, type Accessor } from "solid-js";
import type { ModeState } from "../../chrome/modes";
import { cover } from "../geometry";
import { createMotion, SPRING, type Motion } from "../motion";
import { deviceOf, type Device } from "./place";

interface Size {
  w: number;
  h: number;
}
const sameSize = { equals: (a: Size, b: Size) => a.w === b.w && a.h === b.h };

export interface Corner {
  device: Accessor<Device>;
  menuOpen: Accessor<boolean>;
  /** `find`: ready to type. */
  openMenu: (find?: boolean) => void;
  closeMenu: (velocity?: number) => void;
  toggleMenu: () => void;
  /** Bumped when the menu should take the keys for its search field. */
  findAsked: Accessor<number>;
  /** 0 closed .. 1 open. */
  menu: Motion;
  /** The open menu: `h` is how far it reaches up from the pane's foot. */
  panel: Accessor<Size>;
  setPanel: (s: Size) => void;
  /** What MOB takes at the bottom left. */
  left: Accessor<Size>;
  setLeft: (s: Size) => void;
  /** What the tool that is on takes at the bottom right, 0 without one. */
  tool: Accessor<Size>;
  setTool: (s: Size) => void;
  modes: ModeState;
  /** A phone's open dashboard leaves only a strip of chart: MOB and Follow are
   * away until it closes. */
  away: Accessor<boolean>;
  /** On a phone the open dashboard leaves only a strip of it: closes that. */
  showChart: () => void;
  /** Px of chart that can be seen. */
  free: Accessor<Size>;
}

export function createCorner(d: {
  size: Accessor<Size>;
  coarse: Accessor<boolean>;
  topUsed: Accessor<number>;
  modes: ModeState;
  dashboard: Accessor<boolean>;
  closeDashboard: () => void;
  /** Before the menu opens. */
  onOpen: () => void;
}): Corner {
  const device = createMemo(() => deviceOf(d.size().w, d.size().h, d.coarse()));
  const [menuOpen, setMenuOpen] = createSignal(false);
  const [findAsked, setFindAsked] = createSignal(0);
  const [panel, setPanel] = createSignal<Size>({ w: 0, h: 0 }, sameSize);
  const [left, setLeft] = createSignal<Size>({ w: 0, h: 0 }, sameSize);
  const [tool, setTool] = createSignal<Size>({ w: 0, h: 0 }, sameSize);
  const menu = createMotion(0, SPRING.snap);
  const free = createMemo<Size>(
    () => ({
      w: d.size().w - cover().left - cover().right,
      h: d.size().h - d.topUsed() - cover().bottom,
    }),
    { w: 0, h: 0 },
    sameSize,
  );
  const openMenu = (find = false): void => {
    if (find) setFindAsked((n) => n + 1);
    if (untrack(menuOpen)) return;
    d.onOpen();
    setMenuOpen(true);
  };
  const closeMenu = (velocity?: number): void => {
    if (!untrack(menuOpen)) return;
    setMenuOpen(false);
    void menu.to(0, velocity === undefined ? undefined : { velocity });
  };
  return {
    device,
    menuOpen,
    openMenu,
    closeMenu,
    toggleMenu: () => (untrack(menuOpen) ? closeMenu() : openMenu()),
    findAsked,
    menu,
    panel,
    setPanel,
    left,
    setLeft,
    tool,
    setTool,
    modes: d.modes,
    away: createMemo(() => device() === "phone" && d.dashboard() && !menuOpen()),
    showChart: () => untrack(device) === "phone" && untrack(d.dashboard) && d.closeDashboard(),
    free,
  };
}
