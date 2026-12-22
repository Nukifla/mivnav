// Compile the shaders of earlier sessions while the map is still starting.
//
// MapLibre compiles a program the first time a layer needs it and waits for
// the result, so the first frames of a chart (27 programs) stall one by one,
// just when the workers want answers. The GPU process can do that work on its
// own time: given the same sources as soon as the context exists, it has them
// in its program cache when MapLibre asks. Nothing waits on these; a wrong or
// outdated list costs a little GPU time and fades out of memory.
//
// The whole session is remembered, not just its start: a program first needed
// at another zoom used to stall the chart mid-gesture, every session again.

import type { Map as MLMap } from "maplibre-gl";
import { remember, remembered } from "../bootMemory";

interface Program {
  vertex: string;
  fragment: string;
  attributes: [number, string][];
  /** Sessions since it was last used. */
  unused?: number;
}

const KEY = "shaders";
/** When the warmed copies are let go: MapLibre has its own by now. */
const SETTLED_MS = 10_000;
/** Write the list this long after the last new program: never mid-gesture. */
const SAVE_MS = 5_000;
/** Forget a program nobody has needed for this many sessions, and never keep
 * more than MAX (the boat's few themes and zooms need ~50). */
const MAX_UNUSED = 8;
const MAX = 120;

/** What to remember: everything used now, then what earlier sessions used. */
export function mergeShaders(used: readonly Program[], before: readonly Program[]): Program[] {
  const id = (p: Program) => p.vertex + p.fragment;
  const now = new Set(used.map(id));
  const kept = before
    .filter((p) => !now.has(id(p)))
    .map((p) => ({ ...p, unused: (p.unused ?? 0) + 1 }))
    .filter((p) => p.unused <= MAX_UNUSED);
  return [...used, ...kept].slice(0, MAX);
}

export function warmShaders(map: MLMap): () => void {
  const gl = (map as unknown as { painter?: { context?: { gl?: WebGL2RenderingContext } } }).painter?.context?.gl;
  if (!gl?.linkProgram) return () => {};

  const before = remembered<Program[]>(KEY) ?? [];
  const ahead: WebGLProgram[] = [];
  for (const { vertex, fragment, attributes } of before) {
    const program = gl.createProgram();
    if (!program) break;
    for (const [type, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]] as const) {
      const shader = gl.createShader(type);
      if (!shader) continue;
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
      gl.deleteShader(shader); // goes with the program
    }
    for (const [index, name] of attributes) gl.bindAttribLocation(program, index, name);
    gl.linkProgram(program);
    ahead.push(program);
  }
  gl.flush();

  const sources = new WeakMap<WebGLShader, string>();
  const types = new WeakMap<WebGLShader, number>();
  const building = new WeakMap<WebGLProgram, Partial<Program> & { attributes: [number, string][] }>();
  const used = new Map<string, Program>();
  const of = (program: WebGLProgram) => {
    let p = building.get(program);
    if (!p) building.set(program, (p = { attributes: [] }));
    return p;
  };
  let saving: ReturnType<typeof setTimeout> | undefined;
  const save = () => {
    if (map.isMoving?.()) saving = setTimeout(save, SAVE_MS);
    else remember(KEY, mergeShaders([...used.values()], before));
  };
  const { createShader, shaderSource, attachShader, bindAttribLocation, linkProgram } = gl;
  gl.createShader = (type) => {
    const shader = createShader.call(gl, type);
    if (shader) types.set(shader, type);
    return shader;
  };
  gl.shaderSource = (shader, source) => {
    sources.set(shader, source);
    shaderSource.call(gl, shader, source);
  };
  gl.attachShader = (program, shader) => {
    of(program)[types.get(shader) === gl.VERTEX_SHADER ? "vertex" : "fragment"] = sources.get(shader);
    attachShader.call(gl, program, shader);
  };
  gl.bindAttribLocation = (program, index, name) => {
    of(program).attributes.push([index, name]);
    bindAttribLocation.call(gl, program, index, name);
  };
  gl.linkProgram = (program) => {
    const { vertex, fragment, attributes } = of(program);
    if (vertex && fragment) {
      used.set(vertex + fragment, { vertex, fragment, attributes });
      clearTimeout(saving);
      saving = setTimeout(save, SAVE_MS);
    }
    linkProgram.call(gl, program);
  };

  const timer = setTimeout(() => {
    for (const program of ahead) gl.deleteProgram(program);
  }, SETTLED_MS);
  return () => {
    clearTimeout(timer);
    clearTimeout(saving);
  };
}
