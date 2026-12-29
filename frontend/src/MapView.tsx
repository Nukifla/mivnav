import {
  createEffect,
  createMemo,
  createSignal,
  For,
  on,
  onCleanup,
  onMount,
  Show,
  untrack,
  type Accessor,
  type Component,
  type JSX,
} from "solid-js";
import { Dynamic } from "solid-js/web";
import maplibregl from "maplibre-gl";
import LocateFixed from "lucide-solid/icons/locate-fixed";
import SearchIcon from "lucide-solid/icons/search";
import Maximize from "lucide-solid/icons/maximize";
import Minimize from "lucide-solid/icons/minimize";
import type { LucideIcon } from "lucide-solid";
import { createFullscreen } from "./core/fullscreen";
import { modeIcon } from "./core/chrome/modeIcons";
import { createHoldToFire } from "./core/autopilot";
import type { ChartSet } from "./core/catalog";
import { drawingStatus, isEssentialSource, tileFault, tilesStalled, type TileTally } from "./core/splash";
import { chartEpoch, registerChartProtocol } from "./core/chartProtocol";
import { saveData, scaminBias } from "./core/serverConfig";
import type { GotoTarget } from "./core/chrome/commands";
import type { CursorModel } from "./core/chrome/cursor";
import type { MeasureModel } from "./features/measure";
import { attachMeasureDrag } from "./features/measure/drag";
import type { RegionDrawModel } from "./features/region-draw";
import type { ModeState } from "./core/chrome/modes";
import { attachInfoPanel } from "./core/info/attach";
import type { InfoState } from "./core/info/state";
import { warpToReveal } from "./core/info/marker";
import { measureObscured } from "./core/chrome/Sheet";
import { quietFrames } from "./core/map/quietFrames";
import { installLazyImages } from "./core/map/lazyImages";
import { installQuietWrites } from "./core/map/quietWrites";
import { MapMarker } from "./core/map/MapMarker";
import { drawnSourceIds, styleLayers } from "./core/map/styleRead";
import { scopedQuery } from "./core/info/queryGuard";
import type { InfoAction, InfoHit, InfoPoint, InfoProvider } from "./core/info/types";
import type { AisVessel } from "./core/info/vessel";
import { skipStyleValidation } from "./core/layers/addLayer";
import { createInitialView, DEFAULT_ZOOM, lastBoatView } from "./core/initialView";
import { isCompact, prefersReducedMotion } from "./core/media";
import { ScaleBadgeControl } from "./core/map/scaleBadge";
import { scaleOf } from "./core/map/scaleLine";
import { fitBoth } from "./core/map/fitBoth";
import type { ChartControls } from "./core/shell/corner/controls";
import { FpsCounter } from "./core/map/FpsCounter";
import { HELM, isModeHidden, type Density, type Registry } from "./core/chrome/registry";
import {
  SectorLightLayer,
  SECTOR_LIGHTS_LAYER_ID,
  createSectorLightsOverlay,
} from "./features/sector-lights";
import { sectorOverlayBeforeId } from "./core/style/sectorGate";
import {
  aisOverlay,
  ownShipOverlay,
  ensureOverlays as ensureOverlayLayers,
  wireOverlays,
  type Overlay,
  type OverlayCtx,
} from "./core/layers/overlay";
import { applyMapLayerOrder, encGroupLayerIds } from "./core/layers/mapLayerOrder";
import type { EncGroupId } from "./core/style/encGroups";
import type { SignalKState } from "./core/signalk";
import { buildStyle } from "./core/style/chartStyle";
import { remember, remembered } from "./core/bootMemory";
import { warmGlyphs } from "./core/map/glyphWarm";
import { loadStyleNow } from "./core/map/loadStyleNow";
import { warmShaders } from "./core/map/shaderWarm";
import { calmPlacement } from "./core/map/calmPlacement";
import { paceMessages } from "./core/map/paceMessages";
import { skipEmptyLayers } from "./core/map/skipEmptyLayers";
import { sparseGeojson } from "./core/map/sparseGeojson";
import { slidingPicture } from "./core/map/slidingPicture";
import { hasHoles, loadTilesAhead, spreadOf } from "./core/map/tileAhead";
import { retryTiles } from "./core/map/tileRetry";
import { onWake } from "./core/wake";
import { installAtonIconLoader } from "./core/style/atonIcons";
import { ensureNodataPattern, NODATA_PATTERN_ID } from "./core/style/nodataPattern";
import { TEXT_FONT } from "./core/style/expr";
import {
  DEBUG_CELL,
  DEBUG_CELL_HALO,
  iconRoleColors,
  markerMagenta,
  overlayColors,
  paletteColors,
} from "./core/style/colors";
import type { ChartSettings } from "./core/style/settings";
import { CrosshairMarker } from "./core/map/CrosshairMarker";
import {
  coverStep,
  createFollowMoveGate,
  followMayRecentre,
  holdInside,
  type FollowMoveEvent,
} from "./core/followGate";
import {
  chartCover,
  NO_COVER,
  rideCover,
  sameCover,
  setPane,
  visibleMiddle,
  visibleSize,
  type Cover,
} from "./core/shell/geometry";
import { motionBusy, whenCalm } from "./core/shell/motion/busy";
import { trackUserGestures, userGestureActive } from "./core/map/userGesture";
import type { ChartKeyNav } from "./core/map/keyNav";
import { pluginBandOverlayIds, type PluginMapAttachment } from "./plugins";

// OpenStreetMap's own credit comes with the basemap source.
const MAP_CREDIT =
  '© <a href="https://www.openseamap.org/" target="_blank" rel="noopener">OpenSeaMap</a> contributors';

/** How long the map credits stay open after start. */
const CREDIT_OPEN_MS = 5000;

const SCALE_MAX_WIDTH = 100; // px, matching MapLibre's ScaleControl default

/**
 * Scale bar reading nautical miles, or metres below 1 nm — MapLibre's
 * ScaleControl can't, its metric mode reads km above 1000m (would show "1 km"
 * in the 1000-1852m band). Reuses ScaleControl's CSS classes to look native.
 */
class NauticalScaleControl implements maplibregl.IControl {
  private map!: maplibregl.Map;
  private container!: HTMLElement;
  private shown = { width: "", text: "" };

  getDefaultPosition(): maplibregl.ControlPosition {
    return "bottom-left";
  }

  onAdd(map: maplibregl.Map) {
    this.map = map;
    this.container = document.createElement("div");
    this.container.className = "maplibregl-ctrl maplibregl-ctrl-scale";
    this.shown = { width: "", text: "" };
    map.on("move", this.update);
    this.update();
    return this.container;
  }

  onRemove() {
    this.map.off("move", this.update);
    this.container.remove();
  }

  /** Zoom and latitude the bar was drawn for; nothing else changes it. */
  private drawn = "";

  private readonly update = () => {
    const at = this.map.getCenter();
    const key = `${this.map.getZoom().toFixed(4)}/${at.lat.toFixed(3)}`;
    if (key === this.drawn) return; // a pan frame: no layout work
    this.drawn = key;
    // The bar shows a rounded distance, so it shrinks to keep px ∝ distance.
    const { px, text } = scaleOf(this.map, SCALE_MAX_WIDTH);
    const width = `${px.toFixed(1)}px`;
    // Written only when it says something else: this runs every frame of a
    // pan, and each write makes the browser lay out and paint the page again.
    if (width !== this.shown.width) this.container.style.width = width;
    if (text !== this.shown.text) this.container.textContent = text;
    this.shown = { width, text };
  };
}

interface MapViewProps {
  /**
   * Every chart set the catalog knows about, disabled ones included; see
   * `disabledSets`.
   */
  sets: Accessor<ChartSet[]>;
  /** Set ids the mariner turned off. An "ocharts" set has no source of its
   * own (server composites all subscriptions into one `chart-all` tile), so
   * it stays IN `sets` and is excluded via a client-side layer filter instead. */
  disabledSets: Accessor<string[]>;
  /**
   * Live zoom range for the OSM basemap (`/api/osm_world/catalog`), fed to
   * `buildStyle` so minzoom/maxzoom track what was actually baked.
   */
  osmWorldMinZoom: Accessor<number>;
  osmWorldMaxZoom: Accessor<number>;
  /** `free` while this screen may not show licensed o-charts sets — see
   * core/ochartsDevice.ts. Absent means `all`. */
  ochartsUnion?: Accessor<"all" | "free">;
  settings: Accessor<ChartSettings>;
  signalk: SignalKState;
  debugLayers: Accessor<boolean>;
  /** "Tile boundaries" device toggle — the maplibre tile-boundary grid. */
  debugTiles: Accessor<boolean>;
  /** "Cell coverage" device toggle — outlines each o-charts cell (GET
   * /api/debug/cells) so a detail seam reads as a cell boundary. */
  debugCells: Accessor<boolean>;
  /** "FPS counter" device toggle. See FpsCounter.tsx. */
  fpsDebug: Accessor<boolean>;
  /**
   * Chart modes (`chrome/modes.ts`). With one set, a click asks the active
   * mode before the info probe. Omitted, every click probes.
   */
  modes?: ModeState;
  /** Measure overlay's data. Layers install regardless — an empty source is
   * free, and a conditional layer would go missing on the load that needs it. */
  measure?: MeasureModel;
  /**
   * Region-draw overlay's data: the "Draw on map" box preview. Like `measure`,
   * layers install regardless; hover feeds only while its mode is active.
   */
  regionDraw?: RegionDrawModel;
  /** Where the pointer is. This file is the only thing that knows. */
  cursor?: CursorModel;
  /** Tap tolerance in screen px, live. `chrome/modes.ts` `tapRadius(pointerCoarse)`. */
  tapRadius?: Accessor<number>;
  /** Display density (a SETTING, not a breakpoint) — sizes drawn route
   * handles. Defaults to `HELM`. */
  density?: Accessor<Density>;
  /** Programmatic go-to (command palette). A signal, not a raw map handle:
   * the move reuses `createInitialView`'s camera path, and each non-null
   * value is a FRESH object so re-selecting the same coordinate still fires. */
  goto?: Accessor<GotoTarget | null>;
  /** Programmatic "select this" for the info panel (search results). Each
   * non-null, freshly-built `InfoHit[]` opens the panel via the same `show()`
   * a map tap uses (captured below). `null` is idle; no self-clear, unlike `goto`. */
  showInfoHits?: Accessor<InfoHit[] | null>;
  /** Programmatic "centre on boat". A counter (not boolean) App bumps, so a
   * repeat command re-centres after a manual pan; drives the SAME
   * `centreBoat()` the on-screen button uses. Initial bump skipped (`defer`). */
  centre?: Accessor<number>;
  /** True once the chart catalog has settled: it arrived, or the server said
   * there is none. A failed fetch is NOT settled — App holds the splash on it
   * and readiness waits for the retry. Gates `onReady`; absent = settled. */
  chartsSettled?: Accessor<boolean>;
  /** Fired ONCE when the map is ready to navigate by: loaded, catalog
   * settled, and the first `idle` after that — style applied, every visible
   * tile fetched and drawn. App takes the boot splash down on it. */
  onReady?: () => void;
  /** What boot is waiting on, for the splash while `onReady` hasn't fired:
   * the map starting up, which tiled sources are still drawing, tile
   * failures. App passes core/splash.ts `setSplashStatus`. */
  onBootStatus?: (text: string, detail?: string) => void;
  /** Boot failed rather than slowed: tiles came back failed, or none came.
   * Fired instead of `onReady`, which can still follow if tiles turn up. */
  onBootFault?: (text: string, detail: string) => void;
  /** "Go here": the route planner opens with this target when one is
   * registered (core/routePlanner.ts), else the straight-line `goStraight`
   * follows at once; `canGoHere` gates it on a fix. */
  goHere?: (to: InfoPoint, label?: string) => void;
  canGoHere?: Accessor<boolean>;
  /** Is a route currently FOLLOWED? So a "Go to" that follows at once (no
   * planner) confirms (two-tap) before replacing the followed passage. */
  isFollowing?: Accessor<boolean>;
  /** Keyboard chart navigation (arrows pan, +/- zoom): App owns the key
   * routing, this component binds the map to it. core/map/keyNav.ts. */
  keyNav?: ChartKeyNav;
  /** Enter the measure tool anchored at a pressed point. Needs no fix — it
   * measures point→point, not from the boat. */
  measureFrom?: (from: InfoPoint) => void;
  /** Drop a new mark at a pressed point (it opens its own panel). */
  addMark?: (at: InfoPoint) => void;
  /** Map wiring of the route planner and of plugins
   * (`PluginInstance.attachMap`, src/plugins.ts), run once the map exists. */
  attachMaps?: readonly ((map: maplibregl.Map) => PluginMapAttachment | void)[];
  /**
   * Feature overlays (`chrome/feature.ts`). Merged after `baseOverlays`;
   * z-order comes from each overlay's own `z` (layers/overlay.ts), not array
   * position.
   */
  overlays?: readonly Overlay[];
  /** The fixed layer order, bottom→top (`layerOrder`, core/style/look.ts).
   * Applied below the safety z-hoist, so AIS/route/measure/own-ship stay on top. */
  bandOrder?: readonly string[];
  /**
   * Feature info-at-point providers (`chrome/feature.ts`). Passed to
   * `attachInfoPanel` as `opts.providers`, slotting between the built-in
   * chart/point sources (which stay inside `info/attach.tsx`).
   */
  providers?: readonly InfoProvider[];
  /** Extra buttons on a vessel's info panel. */
  vesselActions?: (v: AisVessel) => readonly InfoAction[];
  /** Swap the global wind unit (m/s ⇄ kn). Wired to the wind readouts, which
   * are tap-to-swap. */
  onToggleWindUnit?: () => void;
  /** Chrome registry, used ONLY to enumerate chart-mode tools (`reg.modes`)
   * for the PHONE tool stack. Absent → no tool stack. Toggling routes through
   * `props.modes`, so this is read-only enumeration. */
  reg?: Registry;
  /** Open the search overlay — same path Ctrl/Cmd-F and the command palette
   * use. Absent → no Search button. */
  onSearch?: () => void;
  /** The new dashboard's own buttons (core/shell/corner), instead of the
   * column here, the zoom control and the scale bar. */
  buttons?: Accessor<((c: ChartControls) => JSX.Element) | null>;
  /** Px the route bar and alarms take at the top: the buttons stay below. */
  topUsed?: Accessor<number>;
  /** Chart's current view centre, reported on every move — App forwards it to
   * the search overlay so a query sorts nearest-first server-side
   * (backend/mivnav/api/search.py). */
  onCenterChange?: (c: InfoPoint) => void;
}

/** How long the go-to marker lingers before it clears itself. */
const GOTO_MARKER_MS = 6000;

/** How long essential tiles may all be missing before boot calls it a fault.
 * Well under SPLASH_MAX_MS, or the cap would dismiss onto the empty map first. */
const TILE_STALL_MS = 10_000;

/** Source types whose tiles gate boot readiness (MapView's `onReady`). */
const TILED_SOURCE_TYPES = new Set(["vector", "raster", "raster-dem"]);

/** Follow-boat recentre timing: a LINEAR ease so maplibre coalesces the fix
 * stream (~1-5 Hz) into one continuous glide instead of pulsing speed on
 * every restart. Reduced motion skips the ease (`setCenter`). Centre only. */
const FOLLOW_EASE_MS = 800;
const FOLLOW_EASING = (t: number) => t;

// A usable coastal-navigation zoom for the one-shot centre action; it zooms in
// to at least this but never out. The continuous follow-hold never touches zoom.
const CENTRE_ZOOM = 14;

/** How far inside the viewport edge the boat must stay for follow to survive
 * a pan — a boat within this margin of any edge is treated as let go, since a
 * lock with no room to move reads as clinging, not following. */
const FOLLOW_EDGE_MARGIN = 24; // px

/** The boat's held spot is kept this far inside a small visible part: more than
 * the margin above, so rounding never reads it as out of frame. */
const FOLLOW_HOLD_MARGIN = FOLLOW_EDGE_MARGIN + 12;

/** Nearer its spot than this, the boat needs no camera move. Without it a boat
 * at rest keeps the map drawing every frame for moves nobody can see. */
const FOLLOW_MIN_MOVE_PX = 0.5;

/** The one glide after the shell has covered or uncovered chart. */
const COVER_GLIDE_MS = 450;
const COVER_GLIDE_EASING = (t: number) => 1 - (1 - t) ** 3;

/** How often the view centre is reported during a move, ms. */
const CENTRE_REPORT_MS = 250;

/** Upper bound on the map's render resolution; see the `pixelRatio` option. */
const MAX_PIXEL_RATIO = 2;
const cappedPixelRatio = () => Math.min(globalThis.devicePixelRatio || 1, MAX_PIXEL_RATIO);

/** Follow-boat pan geometry, pure so it's unit-testable without a live map:
 * given the boat's projected screen point and container size, whether it's
 * still in frame and its pixel offset from centre (`[0,0]` = centred). Both
 * for the part of the container `hidden` leaves visible. */
export function followFrame(
  point: { x: number; y: number },
  size: { width: number; height: number },
  margin = 0,
  hidden: Cover = NO_COVER,
): { inFrame: boolean; offset: [number, number] } {
  const inFrame =
    point.x >= hidden.left + margin &&
    point.x <= size.width - hidden.right - margin &&
    point.y >= hidden.top + margin &&
    point.y <= size.height - hidden.bottom - margin;
  const mid = visibleMiddle(size, hidden);
  return { inFrame, offset: [point.x - mid.x, point.y - mid.y] };
}

/** The chart style for the current props. Reactive (reads every input), so
 * `wireMap`'s effect re-applies it on change; also the map's CONSTRUCTOR
 * style, so the first load already has the charts (see MapView's onMount). */
function mapStyle(props: MapViewProps): maplibregl.StyleSpecification {
  return buildStyle(props.sets(), props.settings(), {
    debug: props.debugLayers(),
    // A serving-detail config change bumps this epoch, forcing a new ENC
    // source URL so setStyle(diff) reloads past the URL-keyed cache.
    chartEpoch: chartEpoch(),
    // Boat-wide SCAMIN bias: tracked so the "Chart detail" sliders' save
    // regenerates the style against the server's effective-scamin boundary.
    chartDetail: scaminBias(),
    saveData: saveData(),
    // A disabled o-charts set stays in `props.sets()` (needed for the union)
    // and is excluded here instead; see `disabledSets`'s prop doc.
    disabledSets: props.disabledSets(),
    osmWorldMinZoom: props.osmWorldMinZoom(),
    osmWorldMaxZoom: props.osmWorldMaxZoom(),
    ochartsUnion: props.ochartsUnion?.(),
  });
}

/**
 * Bind `props` to a live map: every effect and map hook MapView owns.
 *
 * Split out from the component so it can be driven against a Map-shaped test
 * double. Must be called under a reactive owner; the caller owns the map's
 * construction and disposal.
 */
export function wireMap(
  map: maplibregl.Map,
  props: MapViewProps,
  /** JSON of the style the map was CONSTRUCTED with, if it was built with
   * `mapStyle(props)`: the first post-`load` apply then skips an identical
   * re-apply, which is not free (maplibre serialises + validates + diffs). */
  constructedStyle?: string,
  /** The map was constructed at the boat's last known position. */
  atLastBoat = false,
): PluginMapAttachment[] {
  const [loaded, setLoaded] = createSignal(false);
  // Filled once the base wiring below is in place (see the end of this
  // function); `resolveLayerIds` reads it lazily.
  const pluginAttachments: PluginMapAttachment[] = [];

  // Permanently north-up: a rotated chart misreads bearings, so rotation is
  // disabled everywhere. Pinch-zoom survives — only its rotation half drops.
  map.dragRotate.disable();
  map.touchZoomRotate.disableRotation();
  // MapLibre's keyboard handler is off altogether, which takes its Shift-arrow
  // rotate/pitch with it. Arrow-key pan and +/- zoom are ours
  // (core/map/keyNav.ts): MapLibre's only hears a focused canvas, and
  // follow-boat undoes its pans.
  map.keyboard.disable();

  // Point symbols are fetched/registered on demand; the style declares no
  // `sprite:` at all, making this loader authoritative rather than a fallback
  // (core/style/atonIcons.ts). Installed before any style loads.
  installLazyImages(map); // before the ATON loader, which claims every id
  const atonIcons = installAtonIconLoader(map, {
        // As sharp as the map is drawn, not sharper: each tile carries its own
        // copy of its symbols, and at a phone's ratio of 3 they are over twice
        // the size.
        devicePixelRatio: cappedPixelRatio(),
    iconColors: iconRoleColors(props.settings().palette),
    remembered: remembered<Record<string, string>>("icons"),
    remember: (documents) => remember("icons", documents),
  });
  const confirmIcons = setTimeout(() => void atonIcons.confirm(), 15000); // well clear of the boot
  onCleanup(() => clearTimeout(confirmIcons));
  // Icon ids are palette-neutral, so a theme switch changes no `icon-image` and
  // `setStyle(diff)` keeps stale-coloured images unless this re-pushes them.
  createEffect(() => {
    void atonIcons.refresh(iconRoleColors(props.settings().palette));
  });

  // The style's one fill pattern (AP(NODATA03) over UNSARE), needed because
  // there is no `sprite:`. Registered on `style.load` (not
  // `styleimagemissing`) so it's always there before the UNSARE fill asks for
  // it.
  const nodataInk = () => paletteColors(props.settings().palette).CHGRD;
  map.on("style.load", () => ensureNodataPattern(map, nodataInk()));
  createEffect(() => {
    if (map.hasImage(NODATA_PATTERN_ID)) ensureNodataPattern(map, nodataInk());
  });

  // Dynamic overlays live outside the generated style: the sector-arc custom
  // layer can't be JSON, and live GeoJSON must not be diffed away on setStyle.
  const sectorLayer = new SectorLightLayer();

  const overlayCtx: OverlayCtx = {
    settings: props.settings,
    signalk: props.signalk,
    density: () => props.density?.() ?? HELM,
  };
  // measure/route stay off the ctx (those overlays close over their own
  // model) but stay as props for the map-coupled hooks below (hover, stop-pin
  // drag).

  // Feature overlays (route, measure, `props.overlays`) merge after the base
  // overlays here, but final stacking is each overlay's own `z`
  // (layers/overlay.ts), where the safety-critical z invariants live.
  const baseOverlays: readonly Overlay[] = [
    createSectorLightsOverlay(sectorLayer),
    aisOverlay,
    ownShipOverlay,
  ];
  const overlays: readonly Overlay[] = [...baseOverlays, ...(props.overlays ?? [])];

  // Overlays that move with the band instead of anchoring it. "track" must be
  // in here: as the lowest fixed overlay it would become the anchor, and the
  // band pass would seat the track against itself.
  const BAND_OVERLAY_IDS = new Set([
    "satellite",
    "poi",
    "forecast",
    ...pluginBandOverlayIds(),
    "sector-lights",
    "notices",
    "track",
  ]);
  const fixedOverlays = () => {
    const band = new Set([...BAND_OVERLAY_IDS, ...(props.bandOrder ?? [])]);
    return overlays.filter((o) => !band.has(o.id));
  };
  // A band id → its live maplibre layer ids. "enc:aids" also carries the
  // sector-lights custom layer, and the weather or a plugin's overlay whatever extra layers
  // it names (`bandLayerIds`) — appended last so they move together.
  const resolveLayerIds = (id: string): string[] => {
    if (id.startsWith("enc:")) {
      const ids = encGroupLayerIds(map, id.slice(4) as EncGroupId);
      if (id === "enc:aids" && map.getLayer?.(SECTOR_LIGHTS_LAYER_ID)) {
        ids.push(SECTOR_LIGHTS_LAYER_ID);
      }
      return ids;
    }
    if (id === "openseamap") return map.getLayer?.("openseamap") ? ["openseamap"] : [];
    const ov = overlays.find((o) => o.id === id);
    const ids = ov ? [...ov.layerIds] : [];
    for (const a of pluginAttachments) {
      for (const lid of a.bandLayerIds?.(id) ?? []) if (map.getLayer?.(lid)) ids.push(lid);
    }
    return ids;
  };
  // The anchor: the lowest fixed overlay layer present — the band is placed
  // just beneath it, keeping the fixed safety overlays on top.
  const anchorId = (): string | undefined => {
    const ids = [...fixedOverlays()]
      .sort((a, b) => a.z - b.z)
      .flatMap((o) => [...o.layerIds]);
    return ids.find((lid) => !!map.getLayer?.(lid));
  };
  const applyBandOrder = () =>
    untrack(() => {
      const order = props.bandOrder;
      if (!order || !loaded()) return;
      applyMapLayerOrder(map, order, resolveLayerIds, anchorId());
    });
  const seatSectorLights = () =>
    untrack(() => {
      if (!map.getLayer?.(SECTOR_LIGHTS_LAYER_ID)) return;
      const before = sectorOverlayBeforeId(
        styleLayers(map).map((l) => l.id),
        encGroupLayerIds(map, "aids"),
        [SECTOR_LIGHTS_LAYER_ID],
      );
      if (before) map.moveLayer(SECTOR_LIGHTS_LAYER_ID, before);
      else map.moveLayer(SECTOR_LIGHTS_LAYER_ID);
    });

  // The band goes below the hoisted fixed overlays, then the sector arcs back
  // onto their ENC group.
  const seatBand = () => {
    applyBandOrder();
    seatSectorLights();
  };
  const ensureOverlays = () =>
    untrack(() => {
      ensureOverlayLayers(map, overlays, overlayCtx);
      seatBand();
    });
  map.on("style.load", () => {
    if (loaded()) ensureOverlays();
  });

  // After the style's first frame, not on `load`: that waits for every tile in
  // view, and own ship and AIS have no reason to. Not before that frame either:
  // it is what asks for the chart tiles, which load while this runs. (`load` as
  // well, for a map whose style was already in when this ran.)
  const start = () => {
    map.off("render", start);
    if (loaded()) return;
    setLoaded(true);
    ensureOverlays();
  };
  map.on("style.load", () => {
    if (!loaded()) map.on("render", start);
  });
  map.on("load", start);

  // Opening view: the boat if it has a fix, the catalog otherwise (initialView.ts).
  // A memo, not a bare accessor: a plain accessor would hand `createInitialView`
  // a fresh array identity on every tick even when filtered contents are unchanged.
  const visibleSets = createMemo(() =>
    props.sets().filter((s) => !props.disabledSets().includes(s.id)),
  );
  createInitialView(map, { loaded, sets: visibleSets, self: props.signalk.self, atLastBoat });

  // Skip when content-equal to the last-applied style: re-applying an
  // identical style removes and re-adds the imperative sources (a plugin's
  // wash), aborting their fetches.
  let lastStyleJson: string | undefined = constructedStyle;
  createEffect(() => {
    const style = mapStyle(props);
    if (!loaded()) return;
    const json = JSON.stringify(style);
    if (json === lastStyleJson) return; // content-equal: an upstream re-emit, not a real change
    lastStyleJson = json;
    map.setStyle(style, { diff: true });
  });

  // maplibre's native `showTileBoundaries`; guarded because the test FakeMap
  // has no such field.
  createEffect(() => {
    const on = props.debugTiles();
    if ("showTileBoundaries" in map) map.showTileBoundaries = on;
  });

  // Outlines every o-charts cell's coverage (GET /api/debug/cells) so a detail
  // seam reads as a cell boundary rather than a tile edge. Added imperatively
  // and re-added on `style.load` so a settings-driven setStyle doesn't drop
  // it. The licensed sets' outlines are o-charts data too: the server only
  // sends them to a screen that may see them, and the overlay is dropped and
  // re-fetched when the o-charts union changes (`?free=true` on the free
  // union), so a lost device slot or server clears them along with the
  // licensed tiles.
  const CELL_SRC = "debug-cells";
  const CELL_LINE = `${CELL_SRC}-line`;
  const CELL_LABEL = `${CELL_SRC}-label`;
  /** Bumped on every removal: a fetch begun before it must not add its answer. */
  let cellGen = 0;
  const removeCellOverlay = (): void => {
    cellGen++;
    if (typeof map.getLayer !== "function") return;
    for (const id of [CELL_LABEL, CELL_LINE]) if (map.getLayer(id)) map.removeLayer(id);
    if (map.getSource(CELL_SRC)) map.removeSource(CELL_SRC);
  };
  const addCellOverlay = async (): Promise<void> => {
    if (typeof map.addSource !== "function" || map.getSource(CELL_SRC)) return;
    const gen = cellGen;
    const free = props.ochartsUnion?.() === "free";
    let data: unknown;
    try {
      const res = await fetch(`/api/debug/cells${free ? "?free=true" : ""}`, { cache: "no-store" });
      if (!res.ok) return;
      data = await res.json();
    } catch {
      return; // debug aid — a fetch failure just leaves the overlay off
    }
    // Toggled off, or the union changed, mid-fetch.
    if (gen !== cellGen || !props.debugCells() || !loaded() || map.getSource(CELL_SRC)) return;
    map.addSource(CELL_SRC, { type: "geojson", data } as maplibregl.GeoJSONSourceSpecification);
    map.addLayer({
      id: CELL_LINE,
      type: "line",
      source: CELL_SRC,
      paint: { "line-color": DEBUG_CELL, "line-width": 1.5, "line-opacity": 0.9, "line-dasharray": [2, 2] },
    });
    map.addLayer({
      id: CELL_LABEL,
      type: "symbol",
      source: CELL_SRC,
      layout: {
        "symbol-placement": "line-center",
        "text-field": ["get", "label"],
        "text-font": TEXT_FONT,
        "text-size": 11,
        "text-max-angle": 90,
      },
      paint: { "text-color": DEBUG_CELL, "text-halo-color": DEBUG_CELL_HALO, "text-halo-width": 1.5 },
    });
  };
  createEffect(() => {
    props.ochartsUnion?.(); // tracked: a union change re-fetches (see above)
    removeCellOverlay();
    if (props.debugCells() && loaded()) void addCellOverlay();
  });
  map.on("style.load", () => {
    // setStyle drops non-style layers; re-add if the overlay is on.
    if (loaded() && props.debugCells()) void addCellOverlay();
  });

  // Every overlay's live upkeep: one `update` effect per overlay, scoped to
  // its own tracked reads (layers/overlay.ts). Always data through setData,
  // never a style rebuild: a rebuild re-adds the sources and makes the symbols
  // flash.
  wireOverlays(map, overlays, overlayCtx, loaded, seatBand);

  // Hover: unconditional, not gated on the readout being configured on — a
  // signal write per mousemove is nothing, and gating it here would mean
  // reimplementing the kernel's `desktopOnly` filter. A touch device never fires it.
  const regionDrawActive = () => props.modes?.active() === "region-draw";

  if (props.cursor || props.regionDraw) {
    const onMove = (e: maplibregl.MapMouseEvent) => {
      const at = { lng: e.lngLat.lng, lat: e.lngLat.lat };
      props.cursor?.set(at);
      if (regionDrawActive()) props.regionDraw?.hover(at);
    };
    const onOut = () => {
      props.cursor?.set(null);
      props.regionDraw?.hover(null);
    };
    map.on("mousemove", onMove);
    map.on("mouseout", onOut);
    onCleanup(() => {
      map.off("mousemove", onMove);
      map.off("mouseout", onOut);
    });
  }

  if (props.measure) {
    const measure = props.measure;
    attachMeasureDrag(map, measure);
    // An end tapped behind the sheet or nav band comes into view. Never during
    // a drag: `warpToReveal` keeps still while a hand is on the chart.
    createEffect(
      on(
        () => measure.b(),
        (p) => {
          if (!p || !isCompact()) return;
          warpToReveal(map, p, measureObscured(map.getContainer()));
        },
      ),
    );
  }

  if (props.regionDraw) {
    const regionDraw = props.regionDraw;
    // A desktop `mouseout` may never fire: a stale hover would leave a
    // phantom preview rectangle for the NEXT time this mode opens.
    createEffect(() => {
      if (!regionDrawActive()) regionDraw.hover(null);
    });
  }

  // In a mode the chart is an input surface. Set on the canvas directly
  // because MapLibre only writes cursor during a drag/hover — there's no API
  // for "the resting cursor".
  createEffect(() => {
    const active = !!props.modes?.active();
    const canvas = map.getCanvas?.();
    if (canvas) canvas.style.cursor = active ? "crosshair" : "";
  });

  // The route planner's, the weather's and plugins' own map wiring, under this same owner.
  for (const attach of props.attachMaps ?? []) {
    const attachment = attach(map);
    if (attachment) pluginAttachments.push(attachment);
  }
  // A plugin's custom layer may have been added after the band order was
  // applied on `load`; re-seat once now.
  if (loaded() && pluginAttachments.length) applyBandOrder();
  return pluginAttachments;
}

// Transparent map-control treatment (no solid FAB fill): a chrome-coloured
// halo keeps the icon legible over any chart (chrome is white by day, near-
// black at night, so the halo is always the icon's opposite tone).
const MAP_CTRL_BASE =
  "focus-ring pointer-events-auto grid size-10 place-items-center rounded-full bg-transparent transition-colors disabled:opacity-50 pointer-coarse:size-11";
const MAP_CTRL_HALO =
  "drop-shadow(0 0 1.5px var(--color-chrome)) drop-shadow(0 0 3px var(--color-chrome))";

/** One phone map-control tool button — a chart-mode tool. Circular,
 * FAB-sized, transparent with the shared halo; accent-tinted when active. */
const MapToolButton: Component<{
  icon: LucideIcon;
  label: string;
  active: boolean;
  onClick: () => void;
}> = (props) => (
  <button
    type="button"
    aria-label={props.label}
    aria-pressed={props.active}
    title={props.label}
    onClick={props.onClick}
    class={`${MAP_CTRL_BASE} ${props.active ? "text-accent" : "text-fg hover:text-accent"}`}
    style={{ filter: MAP_CTRL_HALO }}
  >
    <Dynamic component={props.icon} size={20} aria-hidden="true" />
  </button>
);

const MapView: Component<MapViewProps> = (props) => {
  let container!: HTMLDivElement;

  // `attachInfoPanel`'s return, captured in onMount, so `showInfoHits` can
  // drive the SAME `InfoState.show()` a map tap does rather than re-querying
  // the map for a feature that may not even be rendered yet.
  const [infoState, setInfoState] = createSignal<InfoState | undefined>();
  // Chart-mode tools for the phone stack, enumerated from the registry so a
  // feature's mode gets a button for free. `hidden` modes (region-draw,
  // reachable only from Settings) are excluded here but still enter/leave/pill
  // through `modes`.
  const modeList = () => (props.reg ? [...props.reg.modes.values()].filter((m) => !isModeHidden(m)) : []);
  const overlay = () => overlayColors(props.settings().palette);
  // Follow/centre controls stay mounted-but-disabled without a fix (mirroring
  // HitCarousel's "Go here") rather than vanishing with no explanation.
  const hasFix = () => !!props.signalk.self();

  // Transient go-to pin's live point. Set by the goto effect (onMount, which
  // also drives the camera and self-remove timer).
  const [gotoShown, setGotoShown] = createSignal<{ lng: number; lat: number } | null>(null);

  // Follow-boat is a persistent state: off-screen it pauses and resumes on
  // re-entry; a pan never disengages it. On by default; an opening with the
  // boat off-screen just starts paused, so it can't yank the view.
  const [followActive, setFollowActive] = createSignal(true);
  // `buttonVisible()` hides it on iOS (no Fullscreen API) and an installed
  // Android PWA (manifest already forces fullscreen).
  const fullscreen = createFullscreen();
  // Boat's target pixel offset from the centre of the VISIBLE chart (what the
  // shell leaves, core/shell/geometry.ts) while following,
  // `[dx, dy]`; `[0,0]` = centred. Down is +y (MapLibre screen coordinates).
  const [followOffset, setFollowOffset] = createSignal<[number, number]>([0, 0]);
  // Set in onMount — the follow handlers need the real map; `wireMap`'s
  // FakeMap has none of this.
  let mapRef: maplibregl.Map | undefined;
  // The follow gate's `cancel`, also set in onMount (`centreBoat` is defined
  // before the gate exists).
  let cancelCrewMove = () => {};
  // Set in onMount: give the map the shell's current cover as its padding
  // without moving the picture, and keep follow off a camera move of our own.
  let matchCover = () => {};
  let holdFollowFor = (_ms: number) => {};
  const ownButtons = createMemo(() => props.buttons?.() ?? null);
  const [badge, setBadge] = createSignal<HTMLElement>();
  // The same map as a SIGNAL, so JSX pinned markers can render the moment the
  // map exists. Kept apart from `mapRef` because reading that from JSX isn't reactive.
  const [readyMap, setReadyMap] = createSignal<maplibregl.Map>();
  // Plugins' map chrome, from `wireMap`'s attachments.
  const [pluginViews, setPluginViews] = createSignal<(() => JSX.Element)[]>([]);

  // Follow geometry against the LIVE map: where the boat projects on screen
  // and whether it's inside the margin-inset frame. ONE definition shared by
  // the pause gate, pan-end re-snap and desktop activate, so "on-screen"
  // means the same thing everywhere. The map's padding is the cover it was
  // last given, which is what its centre and every `offset` count from.
  const projectBoat = (): { inFrame: boolean; offset: [number, number] } | null => {
    const boat = props.signalk.self();
    const m = mapRef;
    if (!boat || !m) return null;
    const el = m.getContainer();
    return followFrame(
      m.project([boat.lng, boat.lat]),
      { width: el.clientWidth, height: el.clientHeight },
      FOLLOW_EDGE_MARGIN,
      m.getPadding() as Cover,
    );
  };

  // One-shot ease to centre with the offset reset, tagged AUTO so the pan-end
  // handler never reads it as the crew panning. Desktop Centre button and the
  // phone tap's centre half; if follow IS active, the reset offset makes it
  // hold the boat centred from here on.
  const centreBoat = () => {
    const boat = props.signalk.self();
    const m = mapRef;
    if (!boat || !m) return;
    cancelCrewMove();
    matchCover();
    setFollowOffset([0, 0]);
    m.easeTo(
      {
        center: [boat.lng, boat.lat],
        // Zoom IN to a usable level, never out — unlike the continuous
        // follow-hold recentre, this one-shot centre adjusts zoom.
        zoom: Math.max(m.getZoom(), CENTRE_ZOOM),
        offset: [0, 0],
        duration: prefersReducedMotion() ? 0 : FOLLOW_EASE_MS,
        easing: FOLLOW_EASING,
      },
      { mivnavAuto: true },
    );
    // A fix landing mid-ease would replace it and leave the zoom half way.
    holdFollowFor(FOLLOW_EASE_MS);
  };

  // Follow button gesture split (phone and desktop): tap activates and
  // centres, hold past the threshold deactivates, so a thumb-brush can't drop
  // the lock. Same abort/fire shape as the autopilot's hold-to-engage.
  const releaseHold = createHoldToFire({
    durationMs: 500,
    onFire: () => setFollowActive(false),
  });
  onCleanup(() => releaseHold.dispose());
  const followTap = () => {
    setFollowActive(true);
    centreBoat();
  };

  onMount(() => {
    registerChartProtocol();
    const initialStyle = untrack(() => mapStyle(props));
    // Stringified BEFORE maplibre gets the object (it may normalise it).
    const initialStyleJson = JSON.stringify(initialStyle);
    const start = lastBoatView();
    const map = new maplibregl.Map({
      container,
      // The full style, charts included (core/catalog.ts `prefetchCatalog`).
      // Diffing the charts in after `load` freezes the main thread for
      // seconds: maplibre's diff adds each layer via `addLayer`, which
      // re-serialises the whole style per layer to validate it (O(n²)). Loaded
      // here it's one pass.
      style: initialStyle,
      // Where the boat last was, so the first tiles loaded are the ones
      // wanted. The fixed fallback only shows on a new screen with no fix and
      // no charts: the boat or the catalog takes the camera as soon as either
      // can (createInitialView).
      center: start?.center ?? [12.6, 55.9],
      zoom: start?.zoom ?? DEFAULT_ZOOM,
      // North-up, always (`wireMap` disables every rotation gesture). Pitch
      // is off for the same reason — a tilted chart misreads bearings.
      bearing: 0,
      attributionControl: false,
      touchPitch: false,
      pitchWithRotate: false,
      // 0: each tile load restarts a 300 ms symbol crossfade, keeping
      // overdrawn parent tiles alive through a continuous zoom.
      fadeDuration: 0,
      // Keep far more decoded tiles around per source. MapLibre sizes its
      // out-of-view tile cache as (tiles across + 1) × (tiles down + 1) ×
      // maxTileCacheZoomLevels (default 5): only ~30 tiles on a phone, so one
      // zoom out-and-back re-fetches and re-parses what was just on screen.
      // maxTileCacheSize only ever lowers that size, so the multiplier grows
      // it and maxTileCacheSize caps it on a large viewport. 180, not more:
      // loading ahead (core/map/tileAhead.ts) fills it within minutes, and a
      // tablet has to hold it.
      maxTileCacheZoomLevels: 30,
      maxTileCacheSize: 180,
      // Phones report a device pixel ratio of ~3, which means 9 device pixels
      // per CSS pixel through every chart layer on every frame. 2 looks the
      // same on a phone screen at under half the fill.
      pixelRatio: cappedPixelRatio(),
      // Our own generated style: checked in dev, not re-checked in production
      // (it costs as much as building it).
      validateStyle: !import.meta.env.PROD,
    });
    quietFrames(map);
    skipStyleValidation(map);
    sparseGeojson(map); // before anything adds an overlay source
    calmPlacement(map);
    paceMessages(map, () => hasHoles(map));
    skipEmptyLayers(map);
    onCleanup(
      loadTilesAhead(map, {
        source: isEssentialSource,
        // The basemap may come off the internet: no guessing on a metered link.
        mayLoad: (id) => id !== "osm-world" || !saveData(),
      }),
    );
    installQuietWrites(map);
    const tileRetry = retryTiles(map);
    onCleanup(tileRetry.dispose);
    onCleanup(onWake(tileRetry.recover));
    // Back up, that is: the first connect of all has lost nothing.
    let wasUp = false;
    createEffect(
      on(
        () => props.signalk.linkDownSince() === null,
        (up) => {
          if (up && wasUp) tileRetry.recover();
          wasUp ||= up;
        },
      ),
    );
    // The shell may be up already: open with the boat's last place in the
    // middle of what it leaves visible.
    const syncPane = () => setPane({ width: container.clientWidth, height: container.clientHeight });
    syncPane();
    map.on("resize", syncPane);
    const cover0 = untrack(chartCover);
    if (!sameCover(cover0, NO_COVER)) {
      map.jumpTo({ center: map.getCenter(), padding: cover0 }, { mivnavAuto: true });
    }
    onCleanup(
      slidingPicture(map, {
        sliding: (on) => {
          const spread = spreadOf(map);
          if (spread) spread.byPicture = on;
        },
        beforePicture: () => spreadOf(map)?.join(),
        spare: (ms) => spreadOf(map)?.prepare(ms),
      }),
    );
    loadStyleNow(map, initialStyle);
    onCleanup(warmShaders(map));
    onCleanup(warmGlyphs(map, initialStyle.glyphs));
    // A fixed pixelRatio no longer follows devicePixelRatio by itself, and
    // that changes at runtime (browser zoom, moving to another monitor) —
    // both fire `resize` on the window.
    const syncPixelRatio = () => {
      const want = cappedPixelRatio();
      if (map.getPixelRatio() !== want) map.setPixelRatio(want);
    };
    window.addEventListener("resize", syncPixelRatio);
    onCleanup(() => window.removeEventListener("resize", syncPixelRatio));
    // Map credits (ODbL), open for a few seconds and then folded into an "i"
    // button. Settings > Display carries the full text.
    map.addControl(
      new maplibregl.AttributionControl({ compact: true, customAttribution: MAP_CREDIT }),
      "bottom-left",
    );
    // The shell's MOB button sits in the same corner (index.css).
    createEffect(() => container.classList.toggle("mivnav-own-buttons", !!ownButtons()));
    const foldCredit = setTimeout(() => {
      container
        .querySelector<HTMLElement>(".maplibregl-compact-show .maplibregl-ctrl-attrib-button")
        ?.click();
    }, CREDIT_OPEN_MS);
    onCleanup(() => clearTimeout(foldCredit));
    // No compass control: the chart is permanently north-up.
    // Overscale: a line of text stacked above the scale bar
    // (core/map/scaleBadge.ts); nothing drawn over the chart.
    const scaleBadge = new ScaleBadgeControl({
      disabledSets: () => props.disabledSets(),
      union: () => props.ochartsUnion?.() ?? "all",
    });
    createEffect(() => {
      if (ownButtons()) {
        setBadge(scaleBadge.onAdd(map));
        onCleanup(() => {
          scaleBadge.onRemove();
          setBadge(undefined);
        });
        return;
      }
      const scale = new NauticalScaleControl();
      map.addControl(scale, "bottom-left");
      map.addControl(scaleBadge, "bottom-left");
      onCleanup(() => {
        map.removeControl(scaleBadge);
        map.removeControl(scale);
      });
    });
    // MapLibre's corners hold the zoom buttons and the scale; they stay put in
    // the DOM and move with the shell by transform.
    for (const corner of ["bottom-left", "bottom-right"] as const) {
      const el = container.querySelector<HTMLElement>(`.maplibregl-ctrl-${corner}`);
      if (el) onCleanup(rideCover(el, corner));
    }
    createEffect(
      on(
        () => [props.disabledSets(), props.ochartsUnion?.(), props.sets()],
        () => scaleBadge.refresh(),
        { defer: true },
      ),
    );

    // Zoom buttons gated on `isCompact` not `density`: a helm tablet is
    // coarse but wide and keeps them (gloves pinch badly). `showCompass:
    // false` — nothing to reset, the chart is permanently north-up.
    const zoom = new maplibregl.NavigationControl({ showCompass: false });
    createEffect(() => {
      const want = !isCompact() && !ownButtons();
      if (want && !map.hasControl(zoom)) map.addControl(zoom, "bottom-right");
      else if (!want && map.hasControl(zoom)) map.removeControl(zoom);
    });

    // Follow-boat mode: here (not `wireMap`) because it drives the real
    // camera.
    mapRef = map;
    setReadyMap(map);
    // Who owns the chart while a person touches it (follow recentre and the
    // reveal-warp stand down) — core/map/userGesture.ts.
    onCleanup(trackUserGestures(map));
    // The crew's camera moves: every move that is not our own recentre (pan,
    // any zoom by any input, key, deliberate go-to), from start to end. Each
    // one re-bases the held offset on where it left the boat, so the chart is
    // never glided back to an older spot; only the follow button
    // (`centreBoat`) centres.
    let crewMovedSinceCover = false;
    const crewMove = createFollowMoveGate(() => {
      crewMovedSinceCover = true;
      if (!followActive()) return;
      const frame = projectBoat();
      if (!frame) return;
      if (frame.inFrame) setFollowOffset(frame.offset);
      // else: off-screen — leave paused (do NOT disengage).
    });
    cancelCrewMove = crewMove.cancel;
    const visible = () =>
      visibleSize(
        { width: container.clientWidth, height: container.clientHeight },
        map.getPadding() as Cover,
      );
    const recentre = (duration = FOLLOW_EASE_MS, easing = FOLLOW_EASING) => {
      const boat = props.signalk.self();
      if (!boat) return;
      // With part of the chart covered the held spot may be under the shell.
      const offset = sameCover(map.getPadding() as Cover, NO_COVER)
        ? followOffset()
        : holdInside(followOffset(), visible(), FOLLOW_HOLD_MARGIN);
      const now = projectBoat();
      if (
        now &&
        Math.hypot(now.offset[0] - offset[0], now.offset[1] - offset[1]) < FOLLOW_MIN_MOVE_PX
      )
        return;
      const center: [number, number] = [boat.lng, boat.lat];
      // Tagged AUTO so it's never read as the crew panning; centre only, so
      // the crew's zoom is untouched (initialView/goto/info-marker's rule).
      map.easeTo(
        {
          center,
          offset,
          duration: prefersReducedMotion() ? 0 : duration,
          easing,
        },
        { mivnavAuto: true },
      );
    };
    // A camera move of our own that a fix must not cut short, set right after
    // it starts. Over at its `moveend`, or when the crew takes the chart; the
    // timer is for a move that had nowhere to go.
    let ownMove: ReturnType<typeof setTimeout> | undefined;
    const endOwnMove = () => {
      clearTimeout(ownMove);
      ownMove = undefined;
    };
    holdFollowFor = (ms) => {
      endOwnMove();
      if (prefersReducedMotion()) return;
      ownMove = setTimeout(() => {
        ownMove = undefined;
        follow();
      }, ms + 200);
    };
    const follow = () => {
      if (!followActive() || ownMove !== undefined) return;
      // A route is being planned: the chart holds still under the hands.
      if (props.modes?.current()?.holdsChart) return;
      const frame = projectBoat();
      // Stands down for a crew move in flight (pan / zoom / go-to), for
      // fingers on the glass or a held mouse button (an easeTo would CANCEL
      // that gesture — core/map/userGesture.ts), and PAUSES with the boat
      // off-screen (stay active, no move).
      if (
        !followMayRecentre({
          crewMoving: crewMove.moving(),
          userGesture: userGestureActive(map),
          inFrame: frame?.inFrame,
        })
      )
        return;
      recentre();
    };
    // By value: a snapshot that brings no new position is no reason to look.
    const boatAt = createMemo<[number, number] | null>(
      () => {
        const b = props.signalk.self();
        return b ? [b.lng, b.lat] : null;
      },
      null,
      { equals: (a, b) => a === b || (!!a && !!b && a[0] === b[0] && a[1] === b[1]) },
    );
    // Gliding the chart draws every frame, so it lets a shell movement finish
    // first. One wait at a time: fixes keep coming, and must not push it on.
    let followWait: (() => void) | undefined;
    createEffect(() => {
      if (!followActive()) return;
      followOffset(); // a crew move's re-based offset wakes the follow
      boatAt(); // re-runs on every fix that moves the boat
      if (followWait) return;
      let ran = false;
      const cancel = whenCalm(() => {
        ran = true;
        followWait = undefined;
        untrack(follow);
      });
      if (!ran) followWait = cancel;
    });

    // The shell's cover becomes the map's own padding, so everything that says
    // "centre" (go-to, fits, the zoom buttons, keys) means the visible part.
    const setPadding = (centre?: maplibregl.LngLat) => {
      const padding = untrack(chartCover);
      const mid = visibleMiddle(
        { width: container.clientWidth, height: container.clientHeight },
        padding,
      );
      // By default the new middle's own position: the picture stays still.
      map.jumpTo({ center: centre ?? map.unproject([mid.x, mid.y]), padding }, { mivnavAuto: true });
    };
    const coverIsSet = () => sameCover(untrack(chartCover), map.getPadding() as Cover);
    matchCover = () => {
      if (!coverIsSet()) setPadding();
    };
    let opening = true; // nobody has seen the chart yet (boot, below)
    let coverFrame = 0;
    let coverRetry: ReturnType<typeof setTimeout> | undefined;
    let coverWait: (() => void) | undefined;
    const applyCover = () => {
      coverWait = undefined;
      if (coverIsSet()) return;
      if (opening) return setPadding(map.getCenter());
      if (motionBusy()) {
        coverWait = whenCalm(applyCover);
        return;
      }
      // A jump would cancel the crew's own gesture or go-to: wait for its end.
      if (crewMove.moving() || userGestureActive(map)) {
        coverRetry = setTimeout(applyCover, 100);
        return;
      }
      const before = projectBoat();
      endOwnMove();
      setPadding();
      if (!followActive() || !before || props.modes?.current()?.holdsChart) return;
      const now = projectBoat()!;
      const step = coverStep({
        shownBefore: before.inFrame,
        crewMoved: crewMovedSinceCover,
        shownNow: now.inFrame,
      });
      if (step === "adopt") setFollowOffset(now.offset);
      else if (step === "glide") {
        recentre(COVER_GLIDE_MS, COVER_GLIDE_EASING);
        holdFollowFor(COVER_GLIDE_MS);
      }
    };
    const stopCoverWork = () => {
      cancelAnimationFrame(coverFrame);
      clearTimeout(coverRetry);
      coverWait?.();
      coverWait = undefined;
    };
    createEffect(
      on(
        chartCover,
        () => {
          crewMovedSinceCover = false;
          stopCoverWork();
          // Next frame: parts of the shell that change together give one glide.
          coverFrame = requestAnimationFrame(() => untrack(applyCover));
        },
        { defer: true },
      ),
    );
    onCleanup(() => {
      stopCoverWork();
      endOwnMove();
      followWait?.();
    });

    const onDragStart = () => crewMove.dragstart();
    const onMoveStart = (e?: FollowMoveEvent) => {
      if (!e?.mivnavAuto) {
        opening = false;
        endOwnMove();
      }
      crewMove.movestart(e);
    };
    const onMoveEnd = (e?: FollowMoveEvent) => {
      crewMove.moveend(e);
      if (e?.mivnavAuto && ownMove !== undefined) {
        endOwnMove();
        untrack(follow); // what the boat did meanwhile
      }
    };
    map.on("dragstart", onDragStart);
    map.on("movestart", onMoveStart);
    map.on("moveend", onMoveEnd);
    // Arrow keys pan, +/- zoom (core/map/keyNav.ts). Both are untagged camera
    // moves, so the follow gate above treats them like a drag or a wheel zoom.
    // The pan yields to a hand already on the chart (a jump would cancel that
    // drag/pinch). The zoom carries `originalEvent` like the zoom buttons, so
    // the gesture tracker holds background moves off for the length of its
    // ease.
    if (props.keyNav)
      onCleanup(
        props.keyNav.bind({
          panBy: (dx, dy) => {
            if (userGestureActive(map)) return;
            map.panBy([dx, dy], { duration: 0 });
          },
          zoomBy: (delta, e) => {
            const eventData = { originalEvent: e };
            if (delta > 0) map.zoomIn({}, eventData);
            else map.zoomOut({}, eventData);
          },
        }),
      );
    // Search overlay's proximity sort (App.tsx): view centre reported during a
    // move, not just at its end, so a search fired mid-pan gets a fresh point.
    // Throttled: every report re-runs its readers.
    let centreAt = -Infinity;
    const reportCentre = () => {
      centreAt = performance.now();
      props.onCenterChange?.(map.getCenter());
    };
    const onCenterMove = () => {
      if (performance.now() - centreAt >= CENTRE_REPORT_MS) reportCentre();
    };
    reportCentre();
    map.on("move", onCenterMove);
    map.on("moveend", reportCentre);
    onCleanup(() => {
      map.off("dragstart", onDragStart);
      map.off("movestart", onMoveStart);
      map.off("moveend", onMoveEnd);
      map.off("move", onCenterMove);
      map.off("moveend", reportCentre);
      map.off("resize", syncPane);
      mapRef = undefined;
      setReadyMap(undefined);
    });

    if (import.meta.env.DEV || import.meta.env.VITE_PERF) (window as { __mivnav?: object }).__mivnav = { map };

    const attachments = wireMap(map, props, initialStyleJson, start !== undefined);
    setPluginViews(attachments.flatMap((a) => (a.view ? [a.view] : [])));

    // Boot readiness (see `onReady`). Registered after `wireMap` so its own
    // `load` handler has already applied the catalog's style when this runs.
    const [mapLoaded, setMapLoaded] = createSignal(false);
    map.once("style.load", () => setMapLoaded(true));
    let readyArmed = false;
    // Tiles that failed during boot (a chart whose decode 503s, a basemap
    // the server can't serve): counted so the splash can say so rather
    // than sit on "Drawing…". MapLibre reports a source done once its
    // tiles are in OR errored, so these never hold the splash up.
    let bootTileErrors = 0;
    let bootTileStatus = "";
    const tally: Record<string, TileTally> = {};
    const tallyOf = (id: string) => (tally[id] ??= { loaded: 0, failed: 0 });
    const onBootError = (e: { sourceId?: string; tile?: unknown; error?: { status?: number } }) => {
      if (!e.sourceId || !e.tile) return;
      bootTileErrors++;
      const status = e.error?.status;
      bootTileStatus = status ? ` (HTTP ${status})` : "";
      const t = tallyOf(e.sourceId);
      t.failed++;
      if (status) t.status = status;
    };
    // Successes, because "N failed" alone can't tell a gap from a dead source.
    const onBootTile = (e: { sourceId?: string; tile?: unknown }) => {
      if (e.sourceId && e.tile) tallyOf(e.sourceId).loaded++;
    };
    map.on("error", onBootError);
    map.on("sourcedata", onBootTile);
    const reportBoot = (text: string, detail = "") => props.onBootStatus?.(text, detail);
    // The tiled-source ids. `styledata` fires for every icon registered, so
    // this must stay off `getStyle()` (core/map/styleRead.ts).
    let tiled: string[] = [];
    const readSources = () => {
      tiled = drawnSourceIds(map, TILED_SOURCE_TYPES);
    };
    map.on("styledata", readSources);
    // Charts and basemap only: the rest comes from the internet, or is an extra
    // the chart is usable without, and can fill in once the app is open.
    const pendingSources = () => tiled.filter(isEssentialSource).filter((id) => !(map.getSource(id) && map.isSourceLoaded(id)));
    const check = () => {
      const pending = pendingSources();
      if (pending.length > 0) {
        const failed = bootTileErrors
          ? `${bootTileErrors} tile${bootTileErrors === 1 ? "" : "s"} failed${bootTileStatus}`
          : "";
        reportBoot(drawingStatus(pending), failed);
        return;
      }
      const fault = tileFault(tally);
      if (fault) props.onBootFault?.(fault.text, fault.detail);
      else {
        stop();
        props.onReady?.();
      }
    };
    // Not on `load` or `render`: `load` itself waits for tiles, and a map
    // whose tiles failed or never came renders nothing to hang a check on.
    // Either would sit on "Starting map…" until the cap showed a blank map.
    let settledAt: number | undefined;
    const watchdog = setInterval(() => {
      if (!(props.chartsSettled?.() ?? true)) {
        settledAt = undefined;
        return;
      }
      settledAt ??= Date.now();
      if (tiled.length === 0) readSources();
      const pending = pendingSources();
      const fault = pending.length === 0 ? tileFault(tally) : undefined;
      if (fault) props.onBootFault?.(fault.text, fault.detail);
      else if (Date.now() - settledAt >= TILE_STALL_MS && tilesStalled(tally, pending)) {
        props.onBootFault?.("The map isn't loading", "No tiles have arrived — the server may be overloaded.");
      }
    }, 1000);
    const stop = () => {
      opening = false;
      clearInterval(watchdog);
      map.off("render", check);
      map.off("styledata", readSources);
      map.off("error", onBootError);
      map.off("sourcedata", onBootTile);
    };
    onCleanup(stop);
    createEffect(() => {
      if (readyArmed) return;
      if (!mapLoaded()) {
        // chartsSettled pending is App's line (catalog retries); only claim
        // the splash for the map's own start-up once that's settled.
        if (props.chartsSettled?.() ?? true) reportBoot("Starting map…");
        return;
      }
      if (!(props.chartsSettled?.() ?? true)) return;
      readyArmed = true;
      // Not maplibre's `idle`: with live data it never fires, because SignalK
      // re-sets the own-ship/AIS/track GeoJSON several times a second and
      // follow-boat keeps the camera easing. Ready = every tiled source (the
      // charts, OSM, any raster) has its visible tiles in; live GeoJSON and
      // camera motion don't count. Checked per render, after a frame's grace
      // so a just-applied setStyle(sets) has queued its tiles.
      requestAnimationFrame(() => {
        readSources();
        map.on("render", check);
        map.triggerRepaint();
      });
    });
    // Not inside wireMap: that runs against a FakeMap in tests with no
    // container to render into. The panel is DOM.
    setInfoState(attachInfoPanel(map, {
      vesselActions: props.vesselActions,
      settings: props.settings,
      sets: () => props.sets(),
      signalk: props.signalk,
      tapRadius: props.tapRadius,
      // Feature providers, projected from App's `features` list; they slot
      // between the built-in chart/point sources (info/attach.tsx).
      providers: props.providers ?? [],
      // The mode is asked first; the probe runs only if it declines. `pick`
      // hit-tests the mode's own overlay layers so a mode never imports
      // maplibre; absent layers are skipped, not thrown.
      onClick: (query) => {
        const pick = (layers: readonly string[]): readonly string[] => {
          const r = query.radius;
          const box: [[number, number], [number, number]] = [
            [query.point.x - r, query.point.y - r],
            [query.point.x + r, query.point.y + r],
          ];
          return scopedQuery(map, { layerIds: layers })(box)
            .map((f) => f.properties?.id)
            .filter((id): id is string => typeof id === "string");
        };
        return props.modes?.handleClick({ ...query, pick }) ?? false;
      },
      // Cardinality 1: an open panel yields when a mode is entered.
      modeActive: () => !!props.modes?.active(),
      // Getter: read live, never captured.
      get goHere() {
        return props.goHere;
      },
      canGoHere: props.canGoHere,
      isFollowing: props.isFollowing,
      measureFrom: props.measureFrom,
      addMark: props.addMark,
    }));
    // Programmatic go-to. The camera move is DELIBERATELY not tagged AUTO:
    // `initialView.ts`'s `onMoveEnd` then reads it as the crew claiming the
    // camera, so a later GPS fix won't snatch the chart back — and follow-boat
    // reads it as a crew move (`createFollowMoveGate`): no recentre fights it,
    // and at its end the boat keeps its new screen spot or follow pauses.
    let gotoTimer: ReturnType<typeof setTimeout> | undefined;
    const clearGotoTimer = () => {
      if (gotoTimer) clearTimeout(gotoTimer);
      gotoTimer = undefined;
    };
    createEffect(() => {
      const target = props.goto?.();
      if (!target) return;
      const center: [number, number] = [target.lng, target.lat];
      // Into the middle of what the shell leaves visible now.
      untrack(() => matchCover());
      if (target.also) {
        const both = fitBoth(map, target, target.also, untrack(() => props.topUsed?.() ?? 0));
        map.easeTo({ ...both, duration: prefersReducedMotion() ? 0 : 500 });
        return;
      }
      // Keep the crew's working zoom (same rule as initialView.ts/info/marker.ts).
      map.easeTo({ center, duration: prefersReducedMotion() ? 0 : 500 });
      clearGotoTimer();
      setGotoShown({ lng: target.lng, lat: target.lat });
      gotoTimer = setTimeout(() => {
        clearGotoTimer();
        setGotoShown(null);
      }, GOTO_MARKER_MS);
    });
    onCleanup(() => {
      clearGotoTimer();
      setGotoShown(null);
    });

    // Each non-null value opens the SAME `InfoState` a map tap does — `show`,
    // not `probe`, since a search result is always a fresh subject.
    createEffect(() => {
      const hits = props.showInfoHits?.();
      if (!hits) return;
      infoState()?.show(hits);
    });

    // A REQUEST counter, so it fires the SAME `centreBoat()` on every bump;
    // `defer` skips the initial value so mount never hijacks the opening view.
    createEffect(on(() => props.centre?.(), () => centreBoat(), { defer: true }));

    onCleanup(() => map.remove());
  });

  // Height for a button stack standing `foot` px off the visible bottom: with
  // chart covered it wraps into a second column rather than run out of the
  // top. Changes only at rest; `undefined` when nothing is covered.
  const stackRoom = (foot: number): string | undefined => {
    const c = chartCover();
    const top = Math.max(c.top, props.topUsed?.() ?? 0);
    if (sameCover(c, NO_COVER) && top === 0) return undefined;
    return `calc(100% - ${top + c.bottom + foot + 8}px)`;
  };

  const followTitle = () =>
    !hasFix()
      ? "No position fix, nothing to follow"
      : followActive()
        ? "Following: tap to recentre, hold to stop"
        : "Follow boat";
  // Tap vs hold on release: still-holding on pointerup is a TAP
  // (activate+centre); already-fired needs nothing; leaving/
  // cancelling aborts the hold entirely.
  const followPress = {
    onPointerDown: () => releaseHold.start(),
    onPointerUp: () => {
      if (releaseHold.holding()) {
        releaseHold.cancel();
        followTap();
      }
    },
    onPointerLeave: () => releaseHold.cancel(),
    onPointerCancel: () => releaseHold.cancel(),
    // Keyboard (Enter/Space) fires no pointer events: a click with
    // `detail === 0` is that path — treat it as a tap.
    onClick: (e: MouseEvent) => {
      if (e.detail === 0) followTap();
    },
  };
  const controls: ChartControls = {
    map: readyMap,
    badge,
    follow: {
      active: followActive,
      hasFix,
      holding: releaseHold.holding,
      progress: releaseHold.progress,
      title: followTitle,
      press: followPress,
    },
  };

  // The single follow-boat button, shared by the phone and desktop stacks.
  const followButton = () => (
    <button
      type="button"
      aria-label="Follow boat"
      aria-pressed={followActive()}
      disabled={!hasFix()}
      title={followTitle()}
      {...followPress}
      class={`focus-ring pointer-events-auto grid size-10 select-none touch-none place-items-center overflow-hidden rounded-full bg-transparent transition-colors disabled:opacity-50 pointer-coarse:size-11 ${
        followActive() ? "text-accent" : "text-fg hover:text-accent"
      }`}
      style={{ filter: MAP_CTRL_HALO }}
    >
      {/* Hold-to-stop: a ring fills clockwise over the hold duration
          (createHoldToFire's `progress`), so the exit is visible on touch,
          where a `title` is not. */}
      <Show when={releaseHold.holding()}>
        <span
          aria-hidden="true"
          class="pointer-events-none absolute inset-0 rounded-full"
          style={{
            background: `conic-gradient(currentColor ${Math.round(
              releaseHold.progress() * 360,
            )}deg, transparent 0deg)`,
            // `black` (not a hex) keeps the theming ratchet happy; the mask
            // only needs an opaque stop — its colour is never shown.
            "-webkit-mask":
              "radial-gradient(farthest-side, transparent calc(100% - 3px), black calc(100% - 3px))",
            mask: "radial-gradient(farthest-side, transparent calc(100% - 3px), black calc(100% - 3px))",
            opacity: "0.85",
          }}
        />
      </Show>
      <Show when={releaseHold.holding()}>
        <span class="pointer-events-none absolute -top-7 left-1/2 -translate-x-1/2 whitespace-nowrap rounded bg-black/75 px-1.5 py-0.5 text-[10px] font-medium text-on-scrim">
          Hold to stop
        </span>
      </Show>
      <LocateFixed size={20} aria-hidden="true" class="relative" />
    </button>
  );

  return (
    <div class="relative h-full w-full">
      <div ref={container} class="h-full w-full" />
      {/* Plugins' own map chrome (markers, badges) — `attachMap`'s views. */}
      <For each={pluginViews()}>{(view) => view()}</For>
      {/* FPS/frame-time readout, switched on in Settings → Diagnostics. */}
      <Show when={props.fpsDebug() && readyMap()}>
        {(map) => <FpsCounter map={map()} />}
      </Show>
      {/* Transient go-to pin: the magenta "this one, here" ring S-52
          reserves (same as info/InfoMarker.tsx). Clears after a few
          seconds. */}
      <Show when={readyMap()}>
        {(map) => (
          <MapMarker
            map={map()}
            lngLat={() => gotoShown() ?? undefined}
            class="pointer-events-none z-10"
          >
            <CrosshairMarker px={34} r={9.5} inner={13} outer={16.5} color={markerMagenta(props.settings().palette)} halo={overlay().markerHalo} haloWidth={5} innerWidth={2.5} pop />
          </MapMarker>
        )}
      </Show>
      {/* Follow-boat controls, on BOTH surfaces (unlike zoom, you can't
          hand-pan to chase a moving boat). MOUNTED-but-DISABLED with no fix
          (HitCarousel's "Go here" idiom), not hidden. ONE button on both
          (`followButton`): tap=follow+centre, hold=deactivate. */}
      <Show when={!ownButtons()} fallback={ownButtons()?.(controls)}>
        <Show
          when={!isCompact()}
          fallback={
            // PHONE: bottom-aligned vertical stack, `flex-col-reverse` puts the
            // FAB at the bottom with tools ascending above it. Container is
            // pointer-transparent; only the buttons take taps.
            <div
              ref={(el) => onMount(() => onCleanup(rideCover(el, "bottom-right")))}
              class="pointer-events-none absolute bottom-4 right-2.5 z-10 flex flex-col-reverse flex-wrap-reverse content-start items-center gap-2"
              style={{ "max-height": stackRoom(16) }}
            >
            {followButton()}
            {/* Chart-mode tools, registry-driven so a feature's mode gets a
                button for free. */}
            <For each={modeList()}>
              {(mode) => (
                <MapToolButton
                  icon={modeIcon(mode.id)}
                  label={mode.label}
                  active={props.modes?.active() === mode.id}
                  onClick={() => props.modes?.toggle(mode.id)}
                />
              )}
            </For>
            {/* Same overlay Ctrl/Cmd-F and the command palette's Search entry open. */}
            <Show when={props.onSearch}>
              <MapToolButton
                icon={SearchIcon}
                label="Search"
                active={false}
                onClick={() => props.onSearch?.()}
              />
            </Show>
            {/* Hidden on iOS (no Fullscreen API) and installed Android PWA
                (manifest already forces fullscreen). */}
            <Show when={fullscreen.buttonVisible()}>
              <MapToolButton
                icon={fullscreen.isFullscreen() ? Minimize : Maximize}
                label={fullscreen.isFullscreen() ? "Exit fullscreen" : "Enter fullscreen"}
                active={fullscreen.isFullscreen()}
                onClick={() => fullscreen.toggle()}
              />
            </Show>
            </div>
          }
        >
          {/* DESKTOP: same transparent ghost stack as phone. Anchored
              `bottom-[84px]` to clear the maplibre zoom control in this corner. */}
          <div
            ref={(el) => onMount(() => onCleanup(rideCover(el, "bottom-right")))}
            class="pointer-events-none absolute bottom-[84px] right-2.5 pointer-coarse:right-6 pointer-coarse:bottom-[108px] z-10 flex flex-col-reverse flex-wrap-reverse content-start items-center gap-2"
            style={{ "max-height": stackRoom(108) }}
          >
            {followButton()}
            <For each={modeList()}>
              {(mode) => (
                <MapToolButton
                  icon={modeIcon(mode.id)}
                  label={mode.label}
                  active={props.modes?.active() === mode.id}
                  onClick={() => props.modes?.toggle(mode.id)}
                />
              )}
            </For>
            <Show when={props.onSearch}>
              <MapToolButton
                icon={SearchIcon}
                label="Search"
                active={false}
                onClick={() => props.onSearch?.()}
              />
            </Show>
            <Show when={fullscreen.buttonVisible()}>
              <MapToolButton
                icon={fullscreen.isFullscreen() ? Minimize : Maximize}
                label={fullscreen.isFullscreen() ? "Exit fullscreen" : "Enter fullscreen"}
                active={fullscreen.isFullscreen()}
                onClick={() => fullscreen.toggle()}
              />
            </Show>
          </div>
        </Show>
      </Show>
    </div>
  );
};

export default MapView;
