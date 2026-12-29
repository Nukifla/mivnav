// What the sheet, its parts and the chart get as their one prop.

import type { Accessor } from "solid-js";
import type { Density } from "../../../core/chrome/registry";
import type { Notice } from "../../../core/chrome/notices";
import type { SignalKState } from "../../../core/signalk";
import type { ChartSettings } from "../../../core/style/settings";
import type { Places, Planner } from "./types";
import type { PlannerUi } from "./ui";
import type { Weather } from "./weather/store";

export interface PlannerCtx {
  readonly planner: Planner;
  readonly places: Places;
  readonly ui: PlannerUi;
  readonly weather: Weather;
  readonly signalk: SignalKState;
  readonly settings: Accessor<ChartSettings>;
  readonly palette: Accessor<ChartSettings["palette"]>;
  readonly density: Accessor<Density>;
  readonly device: Accessor<"phone" | "tablet" | "pc">;
  now(): number;
  notify(n: Notice): void;
  /** The host's list of saved routes (leaves the planner). */
  openRouteList(): void;
}
