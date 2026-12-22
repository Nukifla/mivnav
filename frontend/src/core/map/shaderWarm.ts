// Compile last time's shaders while the map is still starting.
//
// MapLibre compiles a program the first time a layer needs it and waits for
// the result, so the first frames of a chart (27 programs) stall one by one,
// just when the workers want answers. The GPU process can do that work on its
// own time: given the same sources as soon as the context exists, it has them
// in its program cache when MapLibre asks. Nothing waits on these; a wrong or
// outdated list costs a little GPU time and is replaced by this session's.

import type { Map as MLMap } from "maplibre-gl";
import { remember, remembered } from "../bootMemory";

interface Program {
  vertex: string;
  fragment: string;
  attributes: [number, string][];
}

const KEY = "shaders";
/** When this session's list is taken: well after the first screen is drawn. */
const SETTLED_MS = 10_000;

export function warmShaders(map: MLMap): () => void {
  const gl = (map as unknown as { painter?: { context?: { gl?: WebGL2RenderingContext } } }).painter?.context?.gl;
  if (!gl?.linkProgram) return () => {};

  const ahead: WebGLProgram[] = [];
  for (const { vertex, fragment, attributes } of remembered<Program[]>(KEY) ?? []) {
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
    if (vertex && fragment) used.set(vertex + fragment, { vertex, fragment, attributes });
    linkProgram.call(gl, program);
  };

  const timer = setTimeout(() => {
    for (const program of ahead) gl.deleteProgram(program);
    if (used.size > 0) remember(KEY, [...used.values()]);
    Object.assign(gl, { createShader, shaderSource, attachShader, bindAttribLocation, linkProgram });
  }, SETTLED_MS);
  return () => clearTimeout(timer);
}
