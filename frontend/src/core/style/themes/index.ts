// The theme barrel. `THEMES`/`THEME_BY_ID` are rebuilt in place: many modules
// hold the imported binding, so object identities must survive. The CSS half of
// a theme is not here; it comes from `GET /api/themes.css`.

import type { Palette } from "../colors";
import { onThemesChanged, themeList } from "./source";
import type { ThemeDef } from "./types";

export type {
  BasemapColors,
  BasemapTint,
  ContourWidth,
  NoticesColors,
  OverlayColors,
  PoiColors,
  RasterDim,
  RouteOverlayColors,
  TextHalo,
  ThemeDef,
  VesselColors,
  ThemeFonts,
} from "./types";

export {
  EMITTED_ICON_ROLES,
  ICON_ROLES,
  ICON_SENTINEL_PREFIX,
  iconRoleSentinel,
  substituteIconRoles,
  type IconRole,
  type IconRoleColors,
  type IconRoleDef,
} from "./iconRoles";

export {
  loadThemes,
  onThemesChanged,
  resetThemes,
  setThemes,
  themeList,
  THEMES_URL,
  trackThemes,
} from "./source";

// The session-only theme-editor override; see override.ts.
export {
  clearThemeOverride,
  getThemeOverride,
  overrideField,
  setThemeOverrideField,
  type ThemeOverridePatch,
} from "./override";

/**
 * Settings-dropdown order (the backend pre-orders). Day/dusk/night roles first,
 * matching the menu's (`THEMES` in ../look.ts).
 */
export const THEMES: readonly ThemeDef[] = [];

/** Index by id; the derived maps in ../colors.ts are built from this. */
export const THEME_BY_ID: Readonly<Record<Palette, ThemeDef>> = {} as Record<Palette, ThemeDef>;

function rebuild(): void {
  const list = themeList();
  const themes = THEMES as ThemeDef[];
  themes.length = 0;
  themes.push(...list);
  const byId = THEME_BY_ID as Record<string, ThemeDef>;
  for (const key of Object.keys(byId)) delete byId[key];
  for (const t of list) byId[t.id] = t;
}

rebuild();
onThemesChanged(rebuild);
