import { THEME_BY_ID } from "../../core/style/colors";
import type { ChartSettings } from "../../core/style/settings";

export const isDarkPalette = (palette: ChartSettings["palette"]): boolean => THEME_BY_ID[palette]?.dark === true;
