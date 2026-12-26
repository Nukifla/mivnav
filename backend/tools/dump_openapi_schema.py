#!/usr/bin/env python
# SPDX-License-Identifier: GPL-2.0-only
"""Dump the backend's OpenAPI schema, without a running server.

Imports `mivnav.api.app` and calls its `.openapi()`, which is what
`GET /openapi.json` serves. Used by `just openapi-schema` (writes
`frontend/tools/openapi/schema.json`, a gitignored intermediate) and by the
frontend's drift test (`frontend/src/api.generated.test.ts`).

    uv run python tools/dump_openapi_schema.py [output-file]

No argument: writes to stdout. `app`, not `served_app`, which only mounts `app`
under `/api` (see api/app.py); the frontend uses `app`'s own paths.
"""

from __future__ import annotations

import json
import sys

from mivnav import plugins

# The schema (and so the frontend's committed api.generated.ts) describes the
# core API only, not the plugins this checkout happens to have.
plugins.disable()

from mivnav.api.app import app  # noqa: E402


def main() -> None:
    text = json.dumps(app.openapi(), indent=2, sort_keys=True) + "\n"
    if len(sys.argv) > 1:
        with open(sys.argv[1], "w") as f:
            f.write(text)
    else:
        sys.stdout.write(text)


if __name__ == "__main__":
    main()
