// What is said about a place: the value the sailor picked first, then what
// belongs with it.

import { cardinal, type WindUnit } from "./units";
import { fieldById, type FieldDef } from "./fields";
import type { PointForecast } from "./packed";

export interface Reading {
  /** The picked value; `null` when the forecast has none here at this hour. */
  value: string | null;
  /** Where it goes to, degrees, for what has a direction. */
  toward: number | null;
  /** Under the value. */
  note: string;
  side: { value: string; note: string } | null;
}

export function readingOf(p: PointForecast, field: FieldDef, unit: WindUnit): Reading {
  const speed = (v: number) => fieldById("wind").format(v, unit);
  const wind = { value: speed(p.wind), note: `Wind ${cardinal(p.from)}` };
  const height = p.waveHeight === null ? null : fieldById("waves").format(p.waveHeight, unit);
  const waves = [
    `Waves${p.waveFrom === null ? "" : ` ${cardinal(p.waveFrom)}`}`,
    ...(p.wavePeriod === null ? [] : [`${Math.round(p.wavePeriod)} s`]),
  ].join(", ");
  const beside = height === null ? null : { value: height, note: waves };
  switch (field.id) {
    case "wind":
      return {
        value: wind.value,
        toward: p.from + 180,
        note: `${wind.note}, ${p.gust === null ? "no gusts for this hour" : `gusts ${speed(p.gust)}`}`,
        side: beside,
      };
    case "gust":
      return {
        value: p.gust === null ? null : speed(p.gust),
        toward: p.from + 180,
        note: `Gusts ${cardinal(p.from)}, wind ${wind.value}`,
        side: beside,
      };
    case "waves":
      return { value: height, toward: p.waveFrom === null ? null : p.waveFrom + 180, note: waves, side: wind };
    default: {
      const v = p[field.id];
      return { value: v === null ? null : field.format(v, unit), toward: null, note: field.label, side: wind };
    }
  }
}
