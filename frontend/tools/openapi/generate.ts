/**
 * OpenAPI TypeScript generator: emits `src/api.generated.ts`, the types for
 * `/api/*`, from the backend's own OpenAPI schema.
 *
 * Two steps, because only Python can produce the schema:
 * 1. `just openapi-schema` imports `mivnav.api.app` (no running server; see
 *    `backend/tools/dump_openapi_schema.py`) and writes
 *    `tools/openapi/schema.json`, a gitignored build intermediate.
 * 2. `bun run api` (this file) runs it through `openapi-typescript`, writing
 *    the committed `src/api.generated.ts`.
 *
 * `generate()` is exported so `../../src/api.generated.test.ts` can run the
 * same transform against a freshly dumped schema and diff it against the
 * committed file.
 *
 * - Regenerate: just openapi-schema && cd frontend && bun run api
 * - Validate: cd frontend && bun test src/api.generated.test.ts
 */

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import openapiTS, { astToString, COMMENT_HEADER, type OpenAPI3 } from "openapi-typescript";

const TOOL_DIR = dirname(fileURLToPath(import.meta.url));

/** Written by `just openapi-schema`; gitignored (see `../../.gitignore`). */
export const SCHEMA_FILE = join(TOOL_DIR, "schema.json");
const OUT_FILE = join(TOOL_DIR, "..", "..", "src", "api.generated.ts");

/** Schema JSON -> the exact TypeScript source `bun run api` writes. Pure
 * (given a schema object), so the drift test can call it against a freshly
 * dumped schema without touching `SCHEMA_FILE` or `OUT_FILE`. */
export async function generate(schema: OpenAPI3): Promise<string> {
  return `${COMMENT_HEADER}${astToString(await openapiTS(schema))}`;
}

if (import.meta.main) {
  const schema = JSON.parse(readFileSync(SCHEMA_FILE, "utf8")) as OpenAPI3;
  const out = await generate(schema);
  writeFileSync(OUT_FILE, out);
  console.log(`wrote ${OUT_FILE}`);
}
