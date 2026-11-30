# SPDX-License-Identifier: GPL-2.0-only
"""mivnav.memory: returning freed heap to the OS."""

from __future__ import annotations

import sys

import pytest

from mivnav import memory


def test_rss_is_measured_on_linux() -> None:
    if not sys.platform.startswith("linux"):
        pytest.skip("needs /proc")
    rss = memory.rss_bytes()
    assert rss is not None and rss > 1 << 20


def test_trim_returns_what_it_freed_and_never_raises(monkeypatch) -> None:
    freed = memory.trim_heap("a test")
    assert freed is None or freed >= 0

    def boom(_pad):
        raise OSError("no")

    monkeypatch.setattr(memory, "_malloc_trim", boom)
    assert memory.trim_heap() is None


def test_trim_is_a_no_op_off_glibc(monkeypatch) -> None:
    monkeypatch.setattr(memory, "_malloc_trim", None)
    assert memory.trim_heap() is None


def test_a_finished_background_job_trims(monkeypatch) -> None:
    from mivnav.ingest import runner as runner_mod
    from mivnav.ingest.runner import BaseJobStatus, IngestRunner

    calls: list[str] = []
    monkeypatch.setattr(runner_mod, "trim_heap", lambda reason="": calls.append(reason))

    class Runner(IngestRunner[BaseJobStatus]):
        status_cls = BaseJobStatus
        busy_error = RuntimeError
        job_name = "test bake"

    for job in (lambda: None, lambda: (_ for _ in ()).throw(ValueError("x"))):
        r = Runner()
        r._start("x", job)
        r._thread.join(5)
    assert calls == ["test bake", "test bake"]
