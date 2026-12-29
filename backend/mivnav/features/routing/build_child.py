# SPDX-License-Identifier: GPL-2.0-only
"""The child process that decodes a chart set, keeps its charts for the router and
builds the squares of the map they reach into (:mod:`.chart_map`).

Run by :mod:`.artifact_build` as ``python -I <this file>``, never imported by the
server: it imports only the standard library and ``chartcore``. A child, so that the
kernel (``oom_score_adj`` 1000), the parent's watchdog or a cancel can kill it
without the server, and its heap goes back to the OS when it exits.

Protocol. The job arrives as one JSON line on stdin (it holds secret keys, so never
argv)::

    {"set_id", "sequence", "out_path", "key_hex": str|null,
     "cells": [{"path", "key", "name", "kept_as"}], "daemon_exe": str|null,
     "work_dir": str|null, "s52_path": str|null,
     "squares": [{"square": [x, y], "file": [path, id, sequence],
                  "charts": [[[path, id, sequence], [name]]]}]}

(``squares``: those to build once the charts are kept.)

Events go back as JSON lines on the original stdout (``ev`` names the kind):
``log``, ``progress``, ``decoded``, ``estimate``, ``report``, ``error``.
``estimate`` carries ``decoded_bytes``; after it the child waits for one line on
stdin: ``go`` builds, anything else (or EOF) exits. Everything else the process
prints goes to stderr.

``daemon_exe`` is set only for a set with encrypted cells. The child then runs its
own ``oexserverd`` for the decode stage and stops it before it says ``decoded``; the
parent holds its own daemon stopped until then
(:class:`.artifact_build._DaemonLoan`).
"""

from __future__ import annotations

import json
import os
import sys
import time

_out = None


def _emit(ev: str, **fields) -> None:
    line = json.dumps({"ev": ev, **fields}, separators=(",", ":")) + "\n"
    _out.write(line)
    _out.flush()


def _set_oom_score() -> None:
    # Raising our own score needs no privilege. With 1000 the kernel or a
    # cgroup OOM picks this process before the server.
    try:
        with open("/proc/self/oom_score_adj", "w") as f:
            f.write("1000")
    except OSError as e:
        print(f"mivnav build child: could not set oom_score_adj: {e}", file=sys.stderr)
    try:
        os.nice(10)
    except OSError:
        pass


def main() -> int:
    global _out
    # Keep stdout for the protocol only: anything else that writes to fd 1
    # (a stray print, a Rust println) goes to stderr instead.
    _out = os.fdopen(os.dup(1), "w", buffering=1)
    os.dup2(2, 1)
    sys.stdout = sys.stderr

    _set_oom_score()
    job = json.loads(sys.stdin.readline())

    import chartcore

    key = bytes.fromhex(job["key_hex"]) if job.get("key_hex") else None
    specs = job["cells"]

    s52 = None
    if job.get("s52_path"):
        try:
            s52 = chartcore.S52.load(job["s52_path"])
        except Exception as e:  # noqa: BLE001 — the server degrades the same way
            _emit("log", msg=f"S-52 tables unusable ({e}); decoding without them")

    daemon = None
    t0 = time.monotonic()
    cells = []
    failed: list[str] = []
    try:
        if job.get("daemon_exe"):
            daemon = chartcore.Daemon(job["daemon_exe"], job["work_dir"])
            daemon.start()
            if not daemon.wait_for_state("running", 30.0):
                _emit("error", msg=f"oexserverd did not start: {daemon.last_error()}")
                return 2
        for i, spec in enumerate(specs):
            try:
                cell = chartcore.Cell.open(spec["path"], spec["key"], daemon, s52)
                # The router keeps a small part of each: never hold them all.
                cells.append((spec["kept_as"], chartcore.mesh_slim(cell)))
                del cell
            except Exception as e:  # noqa: BLE001 — collected, the parent fails the job
                failed.append(spec["name"])
                print(f"mivnav build child: {spec['name']} would not decode: {e}", file=sys.stderr)
            _emit("progress", done=i + 1, total=len(specs), task="decoding cells")
    finally:
        if daemon is not None:
            daemon.stop()
            daemon.wait_for_state("unknown", 20.0)
            del daemon
    decoded_bytes = sum(len(kept) for _, kept in cells)
    _emit(
        "decoded",
        cells=len(cells),
        failed=failed,
        seconds=time.monotonic() - t0,
        decoded_bytes=decoded_bytes,
    )
    if failed or not cells:
        return 3

    _emit("estimate", decoded_bytes=decoded_bytes)
    if sys.stdin.readline().strip() != "go":
        return 4

    os.makedirs(os.path.dirname(job["out_path"]), exist_ok=True)
    t1 = time.monotonic()
    made = {"bytes": 0, "polygons": 0, "triangles": 0, "marks": 0, "dropped_edges": 0}
    made["bytes"] = chartcore.mesh_keep_charts(
        job["out_path"], job["set_id"], job["sequence"], cells, key=key
    )
    cells.clear()
    squares = job["squares"]
    for i, want in enumerate(squares):
        _emit("progress", done=i, total=len(squares), task="building the map")
        t2 = time.monotonic()
        one = chartcore.mesh_square(
            tuple(want["file"]),
            tuple(want["square"]),
            [(tuple(file), names) for file, names in want["charts"]],
            key=key,
        )
        for what in made:
            made[what] += one[what]
        x, y = want["square"]
        print(
            f"square {x} {y}: {one['triangles']} triangles, {time.monotonic() - t2:.1f}s",
            file=sys.stderr,
        )
    _emit("report", seconds=time.monotonic() - t1, squares=len(squares), **made)
    return 0


if __name__ == "__main__":
    try:
        code = main()
    except Exception as e:  # noqa: BLE001 — reported, then a non-zero exit
        if _out is not None:
            _emit("error", msg=f"{type(e).__name__}: {e}")
        else:
            print(f"mivnav build child: {e}", file=sys.stderr)
        code = 1
    sys.exit(code)
