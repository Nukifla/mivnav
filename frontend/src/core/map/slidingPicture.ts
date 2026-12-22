// Dragging and flicking slide a picture of the chart instead of drawing the
// chart again in every frame.
//
// While a finger (or mouse) moves the chart, it is drawn into a picture larger
// than the screen, a few layers per frame, and each frame only shows the latest
// finished picture at the right offset: one draw call, however full the chart.
// Before the chart runs off it, or a few times a second, the next one is started,
// centred where the chart will be.
//
//   frame:    [slide A][slide A][slide A][slide B][slide B] ...
//   meanwhile [sources, labels, layers 1-9, 10-20, ... of B][... of C]
//
// All of a picture is drawn with one frozen camera, tile set and label
// placement, so MapLibre's own per-frame updates are held off meanwhile. Not
// for zooming or rotating, nor for a chart that moves by itself. The chart at
// rest is always drawn the normal way.
//
// Not public API; if anything is missing the chart is drawn normally. See
// docs/architecture/smooth-map.md.

import type { Map as MLMap } from "maplibre-gl";
import { layersWithContent } from "./skipEmptyLayers";

/** Work on the next picture per frame, or this share of a long frame. */
const WORK_MS = 4;
const WORK_SHARE = 0.25;
/** The same while there is no picture to show. */
const FIRST_MS = 10;
/** Margin around the screen, each side: share of it, at least so many CSS px. */
const MARGIN = 0.3;
const MARGIN_PX = 200;
/** No larger pictures than this (device px): two of them are kept. */
const MAX_PIXELS = 14_000_000;

/** Slower than this is a finger held still; a new picture only this often. */
const STILL_PX_MS = 0.02;
const STILL_FOR_MS = 500;
const MAX_AGE_MS = 250;
/** A new flick may start with a picture up to this old. */
const KEEP_MS = 2000;
/** The buffers are made this long after the chart is up: clear of the boot. */
const PREPARE_MS = 3000;
/** The chart's speed is taken over this long. */
const SPEED_MS = 50;
/** Layers per slice: each slice has a fixed cost, a large one runs over. */
const MIN_SLICE = 3;
const MAX_SLICE = 16;

type LngLatClass = new (lng: number, lat: number) => { lng: number; lat: number };
interface Transform {
  width: number;
  height: number;
  zoom: number;
  bearing: number;
  pitch: number;
  center: { lng: number; lat: number };
  clone(): Transform;
  resize(width: number, height: number, constrain?: boolean): void;
  setCenter(center: { lng: number; lat: number }): void;
}
interface Context {
  gl: WebGL2RenderingContext;
  setDirty(): void;
  unbindVAO?(): void;
  clear(what: { color?: unknown; depth?: number; stencil?: number }): void;
  bindFramebuffer: { set(fb: WebGLFramebuffer | null): void };
}
interface Painter {
  context: Context;
  transform: Transform;
  width: number;
  height: number;
  pixelRatio: number;
  render(style: Style, options: unknown): void;
  setBaseState(): void;
}
interface Style {
  _loaded?: boolean;
  _order: string[];
  _layers: Parameters<typeof layersWithContent>[0]["_layers"];
  tileManagers: Parameters<typeof layersWithContent>[0]["tileManagers"];
  placement?: { commitTime: number };
  pauseablePlacement?: { isDone(): boolean };
  _updateSources(t: Transform): void;
  _updatePlacement(t: Transform, ...rest: unknown[]): boolean;
}
interface Inner {
  transform: Transform;
  painter: Painter;
  style?: Style;
  terrain?: unknown;
  _update?(): void;
}

interface Picture {
  fb: WebGLFramebuffer;
  texture: WebGLTexture;
  /** Mercator centre of what it shows, 0..1. */
  x: number;
  y: number;
  zoom: number;
}

const mercX = (lng: number) => (lng + 180) / 360;
const mercY = (lat: number) => (1 - Math.asinh(Math.tan((lat * Math.PI) / 180)) / Math.PI) / 2;
const lngOf = (x: number) => x * 360 - 180;
const latOf = (y: number) => (Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) * 180) / Math.PI;

export interface SlideHooks {
  /** Pictures are used from now on, or no longer. */
  sliding?: (on: boolean) => void;
  /** Ready tiles may join: a picture starts. */
  beforePicture?: () => void;
  /** Spare ms in a frame, for getting tiles ready. */
  spare?: (ms: number) => void;
}

export function slidingPicture(map: MLMap, hooks: SlideHooks = {}): () => void {
  const inner = map as unknown as Inner;
  const painter = inner.painter;
  const gl = painter?.context?.gl;
  if (!painter || typeof painter.render !== "function" || typeof gl?.blitFramebuffer !== "function") return () => {};

  const drawChart = painter.render;
  let program: { it: WebGLProgram; scale: WebGLUniformLocation | null; offset: WebGLUniformLocation | null; vao: WebGLVertexArrayObject } | undefined;
  let depth: WebGLRenderbuffer | undefined;
  let spare: Picture[] = [];
  let size = { w: 0, h: 0 }; // device px of a picture

  let sliding = false;
  let front: Picture | undefined;
  /** The picture being drawn. */
  let next: { picture: Picture; camera: Transform; stage: "start" | "labels" | "layers"; layers: string[]; at: number; from: number } | undefined;
  let perSlice = 8;
  /** How long a picture takes, ms, and the speed of the chart, Mercator/ms. */
  let buildMs = 120;
  let doneAt = 0;
  let speed = { x: 0, y: 0 };
  let trail: { x: number; y: number; t: number }[] = [];
  let placementArgs: unknown[] = [false, 0, true];

  // ---- the pictures ----
  const makePictures = (): boolean => {
    const { width, height } = inner.transform;
    const ratio = painter.pixelRatio;
    const w = Math.round((width + 2 * Math.max(MARGIN_PX, width * MARGIN)) * ratio);
    const h = Math.round((height + 2 * Math.max(MARGIN_PX, height * MARGIN)) * ratio);
    if (w * h > MAX_PIXELS || Math.max(w, h) > gl.getParameter(gl.MAX_TEXTURE_SIZE)) return false;
    if (size.w === w && size.h === h && spare.length + (front ? 1 : 0) + (next ? 1 : 0) === 2) return true;
    dropPictures();
    size = { w, h };
    depth = gl.createRenderbuffer()!;
    gl.bindRenderbuffer(gl.RENDERBUFFER, depth);
    gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_STENCIL, w, h);
    for (let i = 0; i < 2; i++) {
      const texture = gl.createTexture()!;
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, w, h);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      const fb = gl.createFramebuffer()!;
      gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_STENCIL_ATTACHMENT, gl.RENDERBUFFER, depth);
      spare.push({ fb, texture, x: 0, y: 0, zoom: 0 });
    }
    const ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    painter.context.setDirty();
    return ok;
  };
  const dropPictures = () => {
    for (const p of [...spare, front, next?.picture]) {
      if (!p) continue;
      gl.deleteFramebuffer(p.fb);
      gl.deleteTexture(p.texture);
    }
    if (depth) gl.deleteRenderbuffer(depth);
    depth = undefined;
    spare = [];
    front = next = undefined;
    size = { w: 0, h: 0 };
  };

  // ---- showing one ----
  const setUpProgram = () => {
    const shader = (type: number, source: string) => {
      const s = gl.createShader(type)!;
      gl.shaderSource(s, source);
      gl.compileShader(s);
      return s;
    };
    const it = gl.createProgram()!;
    gl.attachShader(it, shader(gl.VERTEX_SHADER, `#version 300 es
uniform vec2 u_scale; uniform vec2 u_offset; out vec2 v_at;
void main() {
  vec2 p = vec2(gl_VertexID & 1, gl_VertexID >> 1);
  v_at = p * u_scale + u_offset;
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`));
    gl.attachShader(it, shader(gl.FRAGMENT_SHADER, `#version 300 es
precision highp float; uniform sampler2D u_picture; in vec2 v_at; out vec4 color;
void main() { color = texture(u_picture, v_at); }`));
    gl.linkProgram(it);
    program = { it, scale: gl.getUniformLocation(it, "u_scale"), offset: gl.getUniformLocation(it, "u_offset"), vao: gl.createVertexArray()! };
  };
  /** Where the screen lies in a picture, device px from its lower left. */
  const placeIn = (p: Picture) => {
    const t = inner.transform;
    const world = 512 * 2 ** t.zoom * painter.pixelRatio;
    let dx = mercX(t.center.lng) - p.x;
    dx -= Math.round(dx);
    const x = Math.round((size.w - painter.width) / 2 + dx * world);
    const y = Math.round((size.h - painter.height) / 2 - (mercY(t.center.lat) - p.y) * world);
    return { x, y, covers: x >= 0 && y >= 0 && x + painter.width <= size.w && y + painter.height <= size.h };
  };
  const show = (p: Picture, x: number, y: number, into: WebGLFramebuffer | null = null) => {
    if (!program) setUpProgram();
    painter.context.unbindVAO?.();
    gl.bindFramebuffer(gl.FRAMEBUFFER, into);
    gl.viewport(0, 0, painter.width, painter.height);
    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.STENCIL_TEST);
    gl.disable(gl.CULL_FACE);
    gl.colorMask(true, true, true, true);
    gl.useProgram(program!.it);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, p.texture);
    gl.uniform2f(program!.scale, painter.width / size.w, painter.height / size.h);
    gl.uniform2f(program!.offset, x / size.w, y / size.h);
    gl.bindVertexArray(program!.vao);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.bindVertexArray(null);
    painter.context.setDirty();
    painter.setBaseState();
  };

  // ---- drawing the next one ----
  const start = (style: Style): boolean => {
    const picture = spare.pop();
    if (!picture) return false;
    const now = inner.transform;
    const camera = now.clone();
    const ratio = painter.pixelRatio;
    // Shown from when it is done until the one after it is: aim for the middle,
    // but keep covering what is on screen now, in case the chart stops here.
    const world = 512 * 2 ** now.zoom * ratio;
    const reach = (px: number, room: number) => Math.max(-room, Math.min(room, px)) / world;
    const ahead = buildMs * 1.4;
    picture.x = mercX(now.center.lng) + reach(speed.x * ahead * world, (size.w - painter.width) * 0.45);
    picture.y = mercY(now.center.lat) + reach(speed.y * ahead * world, (size.h - painter.height) * 0.45);
    picture.zoom = now.zoom;
    camera.resize(size.w / ratio, size.h / ratio, false);
    camera.setCenter(new (now.center.constructor as LngLatClass)(lngOf(picture.x), latOf(picture.y)));
    // MapLibre keeps the camera within the world: near its edge it moves ours.
    if (Math.abs(camera.zoom - now.zoom) > 1e-9 || Math.abs(mercY(camera.center.lat) - picture.y) * world > 0.5) {
      spare.push(picture);
      return false;
    }
    hooks.beforePicture?.();
    updateSources.call(style, camera);
    next = { picture, camera, stage: "start", layers: [], at: 0, from: performance.now() };
    return true;
  };

  const slice = (style: Style, options: unknown) => {
    const n = next!;
    const { context } = painter;
    // An overlay's tile may have come in since: its labels need a place before
    // it is drawn (MapLibre throws otherwise). Cheap when none has. With the
    // whole list of layers still in place: it forgets the labels of others.
    updatePlacement.call(style, n.camera, ...placementArgs);
    const kept = { order: style._order, transform: painter.transform, map: inner.transform, width: painter.width, height: painter.height };
    const { bindFramebuffer } = context;
    const setFb = bindFramebuffer.set;
    const clear = context.clear;
    const first = n.at === 0;
    style._order = n.layers.slice(n.at, n.at + perSlice);
    n.at += perSlice;
    painter.transform = inner.transform = n.camera;
    painter.width = size.w;
    painter.height = size.h;
    // MapLibre draws "to the screen": here that is the picture.
    bindFramebuffer.set = (fb) => setFb.call(bindFramebuffer, fb ?? n.picture.fb);
    if (!first) context.clear = (what) => clear.call(context, { depth: what.depth, stencil: what.stencil });
    const from = performance.now();
    try {
      drawChart.call(painter, style, options);
    } finally {
      style._order = kept.order;
      painter.transform = kept.transform;
      inner.transform = kept.map;
      painter.width = kept.width;
      painter.height = kept.height;
      delete (bindFramebuffer as Partial<typeof bindFramebuffer>).set;
      if (bindFramebuffer.set !== setFb) bindFramebuffer.set = setFb;
      context.clear = clear;
      context.setDirty();
      painter.setBaseState();
    }
    const ms = performance.now() - from;
    if (ms > WORK_MS * 0.8) perSlice = Math.max(MIN_SLICE, Math.floor(perSlice * 0.7));
    else if (ms < WORK_MS * 0.4) perSlice = Math.min(MAX_SLICE, perSlice + 1);
  };

  /** Will the chart run off this picture before another could be done, or is
   * it getting old (new tiles, moving ships)? */
  const needsNext = (p: Picture): boolean => {
    const age = performance.now() - doneAt;
    const world = 512 * 2 ** inner.transform.zoom * painter.pixelRatio;
    const vx = speed.x * world;
    const vy = -speed.y * world;
    if (Math.hypot(vx, vy) < STILL_PX_MS) return age > STILL_FOR_MS;
    const { x, y } = placeIn(p);
    const left = (at: number, room: number, v: number) => (Math.abs(v) < 1e-6 ? Infinity : (v > 0 ? room - at : at) / Math.abs(v));
    const time = Math.min(left(x, size.w - painter.width, vx), left(y, size.h - painter.height, vy));
    return age > MAX_AGE_MS || time < buildMs * 2 + 60;
  };

  const work = (style: Style, options: unknown, ms: number) => {
    const until = performance.now() + ms;
    if (!next && front && !needsNext(front)) return hooks.spare?.(ms);
    if (!next && !start(style)) return;
    while (next && performance.now() < until) {
      if (next.stage === "start") {
        next.stage = "labels";
        if (style.placement) style.placement.commitTime = -1e9; // place labels anew, now
        updatePlacement.call(style, next.camera, ...placementArgs);
        continue;
      }
      if (next.stage === "labels") {
        if (style.pauseablePlacement && !style.pauseablePlacement.isDone()) {
          updatePlacement.call(style, next.camera, ...placementArgs);
          continue;
        }
        next.stage = "layers";
        next.layers = layersWithContent(style, next.camera.zoom);
      }
      slice(style, options);
      if (next.at >= next.layers.length) {
        buildMs = buildMs * 0.6 + (performance.now() - next.from) * 0.4;
        if (front) spare.push(front);
        front = next.picture;
        doneAt = performance.now();
        next = undefined;
        return; // the next one starts in the next frame
      }
    }
    const left = until - performance.now();
    if (left > 0.5) hooks.spare?.(left);
  };

  // ---- when ----
  const canSlide = () => {
    const t = inner.transform;
    // A layer that draws by itself may be animated: a picture would freeze it.
    const { _layers: layers = {} } = inner.style ?? {};
    for (const id in layers) {
      const l = layers[id] as { type: string; implementation?: { drawsStill?: boolean }; isHidden(zoom: number): boolean };
      if (l.type === "custom" && !l.implementation?.drawsStill && !l.isHidden(t.zoom)) return false;
    }
    return !inner.terrain && t.bearing === 0 && t.pitch === 0 && !map.isZooming() && !map.isRotating() && document.visibilityState !== "hidden";
  };
  const putAway = () => {
    if (sliding || !front) return;
    spare.push(front);
    front = undefined;
  };
  const begin = () => {
    if (sliding || !inner.style || !inner.style._loaded || !canSlide()) return;
    // Flick after flick: go on with the last picture, unless the ships on it
    // have moved on. It is replaced at once (see needsNext).
    if (front && (performance.now() - doneAt > KEEP_MS || front.zoom !== inner.transform.zoom || !placeIn(front).covers)) putAway();
    doneAt = -Infinity;
    if (!makePictures()) return;
    install(inner.style);
    sliding = true;
    hooks.sliding?.(true);
    trail = [];
    speed = { x: 0, y: 0 };
    map.triggerRepaint();
  };
  const stop = () => {
    if (!sliding) return;
    sliding = false;
    hooks.sliding?.(false);
    if (next) spare.push(next.picture);
    next = undefined;
    // front stays: the next flick may start with it
    inner._update?.();
  };

  let updateSources: Style["_updateSources"];
  let updatePlacement: Style["_updatePlacement"];
  const installed = new WeakSet<Style>();
  const install = (style: Style) => {
    if (installed.has(style)) return;
    installed.add(style);
    const sources = (updateSources = style._updateSources);
    const placement = (updatePlacement = style._updatePlacement);
    style._updateSources = function (t) {
      if (!sliding) return sources.call(this, t);
    };
    style._updatePlacement = function (t, ...rest) {
      if (!sliding) return placement.call(this, t, ...rest);
      placementArgs = rest;
      return true; // not finished: keep the frames coming
    };
  };

  let frameAt = 0;
  painter.render = function (style, options) {
    if (sliding && !canSlide()) {
      stop();
      // This frame's own updates were held off, thinking we were sliding.
      style._updateSources(inner.transform);
      style._updatePlacement(inner.transform, ...placementArgs);
    }
    if (!sliding) return drawChart.call(painter, style, options);
    const now = performance.now();
    const x = mercX(inner.transform.center.lng);
    const y = mercY(inner.transform.center.lat);
    // Over a few touch events: a single frame may see none, or all of one.
    trail.push({ x, y, t: now });
    while (trail.length > 2 && now - trail[1].t > SPEED_MS) trail.shift();
    const since = now - trail[0].t;
    speed = since > 0 ? { x: (x - trail[0].x) / since, y: (y - trail[0].y) / since } : { x: 0, y: 0 };
    const frame = now - frameAt < 200 ? now - frameAt : 0;
    frameAt = now;
    if (front && !placeIn(front).covers) stats.missed++;
    const at = front && placeIn(front);
    if (front && at?.covers) {
      show(front, at.x, at.y);
      stats.slid++;
    } else {
      updatePlacement.call(style, inner.transform, ...placementArgs);
      drawChart.call(painter, style, options);
      stats.drawn++;
    }
    // Until there is something to slide, get there quickly.
    work(style, options, Math.max(at?.covers ? WORK_MS : FIRST_MS, frame * WORK_SHARE));
  };
  const stats = { slid: 0, drawn: 0, missed: 0, get buildMs() { return buildMs; }, get perSlice() { return perSlice; } };
  (map as unknown as { __slide?: object }).__slide = stats;

  // Only a chart being dragged (and its run-out): a touch may just as well move
  // a route point, which has to be drawn as it goes.
  map.on("dragstart", begin);
  map.on("moveend", stop);
  const resized = () => {
    stop();
    putAway();
  };
  map.on("resize", resized);
  const lost = () => {
    sliding = false;
    program = depth = front = next = undefined;
    spare = [];
    size = { w: 0, h: 0 };
  };
  map.on("webglcontextlost", lost);
  map.on("styledata", putAway); // other colours, other layers

  // The first flick shouldn't wait for a shader and 40 MB of buffers.
  let preparing: ReturnType<typeof setTimeout> | undefined;
  const prepare = () => {
    preparing = setTimeout(() => {
      if (map.isMoving()) return prepare();
      if (sliding || !inner.style || !makePictures()) return;
      setUpProgram();
      // Used once, into a picture: that is when a shader is really compiled.
      show(spare[0], 0, 0, spare[1].fb);
    }, PREPARE_MS);
  };
  map.once("load", prepare);

  return () => {
    clearTimeout(preparing);
    stop();
    map.off("styledata", putAway);
    painter.render = drawChart;
    map.off("dragstart", begin);
    map.off("moveend", stop);
    map.off("resize", resized);
    map.off("webglcontextlost", lost);
    dropPictures();
  };
}
