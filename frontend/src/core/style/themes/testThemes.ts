// For tests of the optional theme fields: a theme file on the server may use
// ones the built-in themes don't.

import type { ThemeDef } from "./types";
import { DAY } from "../colors";
import { resetThemes, setThemes, themeList } from "./source";

/** Run `body` with Day changed by `patch`; `undefined` removes a field. */
export function withDay<T>(patch: Partial<ThemeDef>, body: () => T): T {
  const ok = setThemes(themeList().map((t) => (t.id === DAY ? { ...t, ...patch } : t)));
  if (!ok) throw new Error("the changed Day theme was refused");
  try {
    return body();
  } finally {
    resetThemes();
  }
}
