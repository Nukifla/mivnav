// A tile that comes in while the chart moves gets ready a few ms per frame.
//
// MapLibre hands a new tile to the GPU whole, in the first frame that shows it:
// every buffer, plus its sheet of symbol images, premultiplied one pixel at a
// time. On a phone that is a 40 ms frame in the middle of a flick. Here such a
// tile counts as not loaded yet (so its stand-in stays, see tileAhead.ts) until
// its parts are over, and at most one tile joins the chart per frame.
//
// Not public API; see docs/architecture/smooth-map.md.

/** GPU work per frame while the chart moves. One part may run over. */
const FRAME_MS = 3;
/** The same while a tile on screen waits: it looks blurred until it joins. */
const URGENT_MS = 7;
/** With long frames, this share of the time instead (see paceMessages.ts). */
const SHARE = 0.2;
/** The same in one go of the browser's spare time, at rest only: between the
 * frames of a flick it makes the next one late. */
const IDLE_MS = 6;
/** No frame for this long is rest, too: a finger held still. */
const RESTING_MS = 200;

/** Bytes of a symbol sheet premultiplied as one part. */
const SHEET_PART = 160_000;

interface Image {
  width: number;
  height: number;
  data: Uint8Array | Uint8ClampedArray;
}
interface Bucket {
  uploadPending(): boolean;
  upload(context: unknown): void;
  /** Symbol buckets only. */
  text?: unknown;
}
type TextureClass = new (context: unknown, image: Image, format: number, options: { premultiply: boolean }) => object;
export interface UploadTile {
  state: string;
  buckets: Record<string, Bucket>;
  hasData(): boolean;
  upload(context: unknown): void;
  loadVectorData?(...args: unknown[]): void;
  imageAtlas?: { image: Image; uploaded?: boolean } | null;
  imageAtlasTexture?: object | null;
  glyphAtlasImage?: Image | null;
  glyphAtlasTexture?: object | null;
}

/** Colour times alpha, as MapLibre does it, but skipping the pixels that are
 * fully clear or fully opaque: nearly all of a symbol sheet. */
export function premultiply(src: Uint8Array | Uint8ClampedArray, out = new Uint8Array(src.length), from = 0, to = src.length): Uint8Array<ArrayBuffer> {
  for (let i = from; i < to; i += 4) {
    const a = src[i + 3];
    if (a === 0) continue;
    if (a === 255) {
      out[i] = src[i];
      out[i + 1] = src[i + 1];
      out[i + 2] = src[i + 2];
    } else {
      out[i] = Math.round((src[i] * a) / 255);
      out[i + 1] = Math.round((src[i + 1] * a) / 255);
      out[i + 2] = Math.round((src[i + 2] * a) / 255);
    }
    out[i + 3] = a;
  }
  return out;
}

const idle = (cb: () => void) =>
  typeof requestIdleCallback === "function" ? requestIdleCallback(cb) : setTimeout(cb, 30);

export class SpreadUpload {
  private readonly held = new Set<UploadTile>();
  /** Tiles that have been on the chart or are ready to be. */
  private readonly done = new WeakSet<UploadTile>();
  /** Symbol sheets being premultiplied. */
  private readonly sheets = new WeakMap<object, { data: Uint8Array<ArrayBuffer>; upTo: number }>();
  private Texture: TextureClass | undefined;
  private idling = false;
  private steppedAt = -1;
  private frameAt = -Infinity;

  constructor(
    private readonly context: () => { gl: { RGBA: number } } | undefined,
    /** A tile became ready: look at the tiles again, soon if it is on screen. */
    private readonly ready: (onScreen: boolean) => void,
    private readonly now: () => number = () => performance.now(),
  ) {}

  isHeld(tile: UploadTile): boolean {
    return this.held.has(tile);
  }

  /** Keep a tile that just arrived off the chart until its parts are uploaded. */
  hold(tile: UploadTile): void {
    if (this.done.has(tile) || this.held.has(tile) || tile.state !== "loaded" || !this.nextPart(tile)) return;
    this.held.add(tile);
    // Own properties over the class's methods; release() takes them off again.
    tile.hasData = () => false;
    tile.upload = () => {};
    const load = tile.loadVectorData;
    if (load) {
      tile.loadVectorData = (...args) => {
        this.release(tile); // new contents: MapLibre must see (and free) the old
        load.apply(tile, args);
      };
    }
    this.whenIdle();
  }

  /** Let it join as it is; MapLibre uploads what is missing itself. */
  release(tile: UploadTile): void {
    if (!this.held.delete(tile)) return;
    const own = tile as Partial<UploadTile>;
    delete own.hasData;
    delete own.upload;
    delete own.loadVectorData;
    this.done.add(tile);
  }

  /** Release everything, uploaded or not: MapLibre does the rest itself. */
  releaseAll(): void {
    for (const tile of [...this.held]) this.release(tile);
  }

  /** While the chart is drawn as pictures (slidingPicture.ts) tiles may only
   * join between two of them: prepare() and join() replace frame(). */
  byPicture = false;

  /** Upload parts for `ms`; nothing joins the chart. */
  prepare(ms: number): void {
    const context = this.context();
    if (!context) return;
    this.frameAt = this.now();
    const until = this.frameAt + ms;
    for (const tile of this.inOrder()) {
      if (tile.state === "unloaded") continue;
      for (let part = this.nextPart(tile); part; part = this.nextPart(tile)) {
        part(context);
        if (this.now() >= until) return;
      }
    }
  }

  /** Every tile that is all there joins. */
  join(): void {
    for (const tile of [...this.held]) if (tile.state === "unloaded" || !this.nextPart(tile)) this.release(tile);
  }

  /** Once per frame, however many sources call it. */
  frame(at: number): void {
    if (at === this.steppedAt || this.byPicture) return;
    this.steppedAt = at;
    const now = this.now();
    // After a rest the time since the last frame is not a frame's length.
    const since = now - this.frameAt;
    const frame = since < RESTING_MS ? since : 0;
    this.frameAt = now;
    const waiting = [...this.held].some((t) => this.urgent(t));
    this.step(Math.max(waiting ? URGENT_MS : FRAME_MS, frame * SHARE));
  }

  /** Upload parts for `ms`, tiles that are on screen (`urgent`) first. A quick
   * device stops after one complete tile: its labels still go up when drawn. */
  private step(ms: number): void {
    const context = this.context();
    if (!context) return this.releaseAll();
    const until = this.now() + ms;
    for (const tile of this.inOrder()) {
      if (tile.state === "unloaded") {
        this.release(tile);
        continue;
      }
      for (let part = this.nextPart(tile); part; part = this.nextPart(tile)) {
        part(context);
        if (this.now() >= until && this.nextPart(tile)) return;
      }
      this.release(tile);
      this.ready(this.urgent(tile));
      if (ms <= IDLE_MS || this.now() >= until) return;
    }
  }

  /** Tiles the view is waiting for. */
  urgent: (tile: UploadTile) => boolean = () => false;
  private inOrder(): UploadTile[] {
    const all = [...this.held];
    return [...all.filter((t) => this.urgent(t)), ...all.filter((t) => !this.urgent(t))];
  }

  private nextPart(tile: UploadTile): ((context: { gl: { RGBA: number } }) => void) | undefined {
    for (const id in tile.buckets) {
      const b = tile.buckets[id];
      // Not symbols: they are sized when labels are placed, after which an
      // upload of the unplaced ones can't be updated any more (it throws).
      if (b.text === undefined && b.uploadPending()) return (context) => b.upload(context);
    }
    const atlas = tile.imageAtlas;
    if (atlas && !atlas.uploaded) {
      const { data } = atlas.image;
      const upTo = this.sheets.get(atlas)?.upTo ?? 0;
      if (!this.Texture || upTo >= data.length) return (context) => this.atlas(tile, context);
      return () => {
        const sheet = this.sheets.get(atlas) ?? { data: new Uint8Array(data.length), upTo };
        const to = Math.min(data.length, sheet.upTo + SHEET_PART);
        premultiply(data, sheet.data, sheet.upTo, to);
        this.sheets.set(atlas, { data: sheet.data, upTo: to });
      };
    }
    if (tile.glyphAtlasImage) {
      return (context) => {
        this.original(tile, context, { glyphAtlasImage: tile.glyphAtlasImage });
        tile.glyphAtlasImage = null;
      };
    }
    return undefined;
  }

  /** The symbol sheet of any tile, held or not, without the slow pixel loop. */
  atlas(tile: UploadTile, context: { gl: { RGBA: number } }): void {
    const atlas = tile.imageAtlas;
    if (!atlas || atlas.uploaded) return;
    if (this.Texture) {
      const { width, height, data } = atlas.image;
      const sheet = this.sheets.get(atlas);
      const ready = sheet ? premultiply(data, sheet.data, sheet.upTo) : premultiply(data);
      this.sheets.delete(atlas);
      tile.imageAtlasTexture = new this.Texture(context, { width, height, data: ready }, context.gl.RGBA, { premultiply: false });
      atlas.uploaded = true;
    } else {
      // The first one goes MapLibre's way, which is how we get at its class.
      this.original(tile, context, { imageAtlas: atlas });
      this.Texture = tile.imageAtlasTexture?.constructor as TextureClass | undefined;
    }
  }

  /** MapLibre's own Tile.upload, given only some parts of the tile. */
  private original(tile: UploadTile, context: unknown, parts: Partial<UploadTile>): void {
    const some: Partial<UploadTile> = { buckets: {}, ...parts };
    (Object.getPrototypeOf(tile) as UploadTile).upload.call(some as UploadTile, context);
    if (some.imageAtlasTexture) tile.imageAtlasTexture = some.imageAtlasTexture;
    if (some.glyphAtlasTexture) tile.glyphAtlasTexture = some.glyphAtlasTexture;
  }

  private whenIdle(): void {
    if (this.idling) return;
    this.idling = true;
    const wait = this.frameAt + RESTING_MS - this.now();
    const go = () =>
      idle(() => {
        this.idling = false;
        if (this.now() - this.frameAt >= RESTING_MS) this.step(IDLE_MS);
        if (this.held.size) this.whenIdle();
      });
    if (wait > 0) setTimeout(go, wait);
    else go();
  }
}
