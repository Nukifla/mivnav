# SPDX-License-Identifier: GPL-2.0-only
"""The child process that works out a boat's water on some squares of the map
(:mod:`.ready`). Run as ``python -I <this file>``, never imported: only the
standard library and ``chartcore``. Its memory goes when it does, and the
kernel takes it before the server.

One JSON line on stdin (it holds a key, so never argv): ``{"squares": [[path,
id, sequence]], "wanted": [[x, y]], "boat": {…}, "key_hex": str|null}``. One
on stdout: ``{"kept": n}`` or ``{"error": text}``.
"""

from __future__ import annotations

import json
import os
import sys


def main() -> int:
    try:
        with open("/proc/self/oom_score_adj", "w") as f:
            f.write("1000")
        os.nice(15)
    except OSError as e:
        print(f"routing ready child: {e}", file=sys.stderr)
    job = json.loads(sys.stdin.readline())

    import chartcore

    try:
        kept = chartcore.mesh_make_ready(
            [tuple(f) for f in job["squares"]],
            [tuple(s) for s in job["wanted"]],
            chartcore.MeshBoat(**job["boat"]),
            key=bytes.fromhex(job["key_hex"]) if job["key_hex"] else None,
        )
    except ValueError as e:
        print(json.dumps({"error": str(e)}))
        return 1
    print(json.dumps({"kept": kept}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
