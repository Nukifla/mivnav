// The coloured wind particles over a downloaded area: one ./windGpu.ts layer,
// fed from memory.

import type { Map as MLMap } from "maplibre-gl";
import { WindGpuLayer, type ColorStop, type Stroke, type WindTexture } from "./windGpu";

export const FORECAST_LAYER_ID = "forecast-flow";
/** The outlines' layer (./map.tsx), which the app keeps under the ships. */
export const AREAS_LAYER_ID = "forecast-areas";
/** Lines of equal value (./map.tsx), the lowest layer of the view's own. */
export const LINES_LAYER_ID = "forecast-lines";
/** Particles are kept this fraction of the view beyond its edges, so they flow
 * in from upwind. */
const FLOW_OVERSCAN = 0.1;
/** m/s; faster wind moves no faster on the screen. */
const FLOW_SPEED_CAP = 15;
/** Fraction of the view's height moved per m/s per second, at any zoom. */
const FLOW_ADVECT_SCREEN_GAIN = 0.004;
/** Chance per frame to start over elsewhere, and the extra for fast ones. */
const FLOW_DROP_RATE = 0.003;
const FLOW_DROP_RATE_BUMP = 0.01;
/** Spreads the particles out again while zooming out. */
const FLOW_ZOOM_BUMP_GAIN = 1.0;
/** Life per second: how fast one fades out before it starts over. */
const FLOW_FADE_RATE = 5;
/** One particle for this much chart, px²: the chart has to stay readable
 * between them, on a phone as on a wide screen. */
const PX_PER_PARTICLE = 650;
const MAX_PARTICLES = 2500;

const particlesFor = (el: { clientWidth: number; clientHeight: number }): number =>
  Math.min(MAX_PARTICLES, Math.max(300, Math.round((el.clientWidth * el.clientHeight) / PX_PER_PARTICLE)));

/** Sizes are CSS px; the layer wants the screen's own. */
const sharp = (s: Stroke): Stroke => ({ ...s, size: s.size * Math.min(2, globalThis.devicePixelRatio || 1) });

export class ForecastFlow {
  private readonly layer: WindGpuLayer;
  private wind: WindTexture | null = null;
  private failed = false;

  constructor(
    private readonly map: MLMap,
    private readonly opts: { reducedMotion: () => boolean; onFail: (why: string) => void; ramp: ColorStop[]; stroke: Stroke },
  ) {
    this.layer = new WindGpuLayer({
      id: FORECAST_LAYER_ID,
      particleCount: particlesFor(map.getContainer()),
      alpha: 1,
      fade: opts.stroke.fade,
      pointSize: opts.stroke.size,
      stroke: sharp(opts.stroke),
      speedCap: FLOW_SPEED_CAP,
      advectScreenGain: FLOW_ADVECT_SCREEN_GAIN,
      overscan: FLOW_OVERSCAN,
      dropRate: FLOW_DROP_RATE,
      dropRateBump: FLOW_DROP_RATE_BUMP,
      zoomBumpGain: FLOW_ZOOM_BUMP_GAIN,
      fadeRate: FLOW_FADE_RATE,
      ramp: opts.ramp,
      paused: () => this.wind === null || opts.reducedMotion() || document.hidden,
    });
    map.on("styledata", this.place);
    map.on("idle", this.place);
    document.addEventListener("visibilitychange", this.wake);
  }

  /** The wind to draw, or `null` for nothing (the layer goes, and with it the
   * constant redrawing). */
  setWind(wind: WindTexture | null): void {
    this.wind = wind;
    this.place();
    if (wind) this.layer.setWind(wind);
  }

  setLook(ramp: ColorStop[], stroke: Stroke): void {
    this.layer.setRamp(ramp);
    this.layer.setStroke(sharp(stroke));
  }

  readonly wake = (): void => this.layer.wake();

  /** Add or remove the layer; a theme change drops it, so this runs again
   * after every style change. */
  private readonly place = (): void => {
    const present = !!this.map.getLayer(FORECAST_LAYER_ID);
    if (!this.wind) {
      if (present) this.map.removeLayer(FORECAST_LAYER_ID);
      return;
    }
    // Without the outlines there is no safe place yet: on top would cover the boat.
    if (present || this.failed || !this.map.getLayer(LINES_LAYER_ID)) return;
    try {
      this.map.addLayer(this.layer, LINES_LAYER_ID);
      this.layer.setWind(this.wind);
    } catch (e) {
      // From the layer itself: this device can't draw it. Anything else is a
      // map that isn't ready, and `idle` tries again.
      if (e instanceof Error && e.message.startsWith("windGpu:")) {
        this.failed = true;
        this.opts.onFail(e.message);
        console.error("the wind can't be drawn on this device", e);
      }
    }
  };

  destroy(): void {
    this.map.off("styledata", this.place);
    this.map.off("idle", this.place);
    document.removeEventListener("visibilitychange", this.wake);
    this.setWind(null);
  }
}
