# SPDX-License-Identifier: GPL-2.0-only
"""The ``/routing/mivnav/*`` endpoints that put a chart set on the routing map, and
what they refuse. Through the real HTTP layer and the real DE6OSTIM cell."""

from __future__ import annotations

import dataclasses
import shutil
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from mivnav.api.app import app
from mivnav.api.charts import get_ocharts
from mivnav.api.deps import get_signalk
from mivnav.features.ocharts.service import OchartsService
from mivnav.signalk import SignalKService
from tests.conftest import REPO

_FNC_FIXTURE = REPO / "backend" / "data" / "fnc" / "DE6OSTIM.S57"


@pytest.fixture
def ocharts_with_de6ostim(tmp_path: Path) -> OchartsService:
    set_dir = tmp_path / "ocharts" / "oeuSENC-DE6OSTIM"
    set_dir.mkdir(parents=True)
    shutil.copy(_FNC_FIXTURE, set_dir / "DE6OSTIM.senc")
    (set_dir / "keys.xml").write_text(
        "<keyList><Chart><FileName>DE6OSTIM</FileName>"
        "<RInstallKey>fabricated</RInstallKey></Chart>"
        "<ChartInfo>DE6OSTIM Set</ChartInfo><Edition>2026/01-1</Edition></keyList>"
    )
    return OchartsService(
        sets_dir=tmp_path / "ocharts",
        daemon_dir=tmp_path / "daemon",
        work_dir=tmp_path / "work",
        warm_overview=False,
    )


@pytest.fixture
def client(ocharts_with_de6ostim: OchartsService, isolated_runtime, tmp_path: Path):
    """With a `data_root` of its own: the map lives under it, and `isolated_runtime`
    is session-scoped."""
    signalk = SignalKService(None)
    app.dependency_overrides[get_ocharts] = lambda: ocharts_with_de6ostim
    app.dependency_overrides[get_signalk] = lambda: signalk
    previous = str(isolated_runtime.config.get().data_root)
    isolated_runtime.config.patch({"data_root": str(tmp_path / "artifact-data")})
    yield TestClient(app)
    isolated_runtime.config.patch({"data_root": previous})
    app.dependency_overrides.pop(get_ocharts, None)
    app.dependency_overrides.pop(get_signalk, None)
    signalk.close()


def _build_artifact(client: TestClient, **body) -> dict:
    """Trigger a build and poll to completion, through the real endpoint pair. The
    60 s only detect a hang."""
    resp = client.post("/routing/mivnav/build", json=body)
    assert resp.status_code == 200, resp.text
    deadline = time.monotonic() + 60.0
    while time.monotonic() < deadline:
        status = client.get("/routing/mivnav/build")
        assert status.status_code == 200, status.text
        body_ = status.json()
        if body_["state"] in ("done", "error"):
            return body_
        time.sleep(0.02)
    raise AssertionError("the mivnav artifact build never finished")


def test_build_refuses_an_unknown_chart_set(client: TestClient) -> None:
    resp = client.post(
        "/routing/mivnav/build", json={"chart_set_id": "not-installed"}
    )
    assert resp.status_code == 409, resp.text
    assert "not-installed" in resp.json()["detail"]


def test_build_refuses_a_chart_set_id_that_is_not_a_path_token(
    client: TestClient,
) -> None:
    """A traversal guard: the id reaches a path straight from the request body.
    Refused before the job starts, so the caller gets a 4xx rather than a background
    failure."""
    resp = client.post(
        "/routing/mivnav/build", json={"chart_set_id": "../../etc/passwd"}
    )
    # 409 (no such installed set) is reached first: only an installed set can be built,
    # and the store's id rule excludes anything that is not a plain token.
    assert resp.status_code in (409, 422), resp.text


def test_cancelling_when_nothing_runs_is_a_409(client: TestClient) -> None:
    resp = client.post("/routing/mivnav/build/cancel")
    assert resp.status_code == 409, resp.text


def test_build_status_is_always_pollable_and_well_formed(client: TestClient) -> None:
    """The full typed blob, never a 404: a UI polls it before triggering anything. Not
    necessarily "idle", as the runner is one per process."""
    body = client.get("/routing/mivnav/build").json()
    assert body["state"] in ("idle", "fetch", "bake", "done", "error")
    for key in ("chart_set_id", "path", "error", "detail"):
        assert isinstance(body[key], str), (key, body)
    for key in ("triangles", "bytes", "cell_count"):
        assert isinstance(body[key], int), (key, body)


class _OchartsWithOneUndecodableCell:
    """The real service, with one named cell's file gone after the header scan.

    A file that will not read is dropped at the header scan, so the case "header fine,
    full decode fails" is injected by pointing the scanned cell at a missing file. The
    build decodes in a child process, so the failure has to be in the file it opens."""

    def __init__(self, inner: OchartsService, fail_cell: str, broken_dir: Path) -> None:
        self._inner = inner
        self._fail_cell = fail_cell
        self._broken_dir = broken_dir

    @property
    def s52_source(self):
        return self._inner.s52_source

    def sets(self):
        out = {}
        for set_id, cs in self._inner.sets().items():
            cells = []
            for cell in cs.cells:
                if cell.path.name == self._fail_cell:
                    # Gone since the scan (chartcore's reader takes even a
                    # truncated or junk file as a cell with no features).
                    cell = dataclasses.replace(cell, path=self._broken_dir / cell.path.name)
                cells.append(cell)
            out[set_id] = dataclasses.replace(cs, cells=cells)
        return out


def test_a_cell_that_will_not_decode_fails_the_build_instead_of_publishing_half(
    ocharts_with_de6ostim: OchartsService, client: TestClient, tmp_path: Path
) -> None:
    """A route request drops an undecodable cell and carries on. A build must not:
    nothing would tell that the map covers fewer cells than the set. The build must
    fail, name the cells, and leave nothing behind."""
    broken = _OchartsWithOneUndecodableCell(
        ocharts_with_de6ostim, "DE6OSTIM.senc", tmp_path / "broken"
    )
    app.dependency_overrides[get_ocharts] = lambda: broken

    status = _build_artifact(client)

    assert status["state"] == "error", status
    assert "would not decode" in status["error"], status
    assert "DE6OSTIM.senc" in status["error"], status
    assert status["skipped_cells"] == 1, status
    assert status["cell_count"] == 0, status
    # Nothing published, and the status endpoint still says so.
    assert not (tmp_path / "artifact-data" / "routing" / "mivnav").exists()
    entry = client.get("/routing/mivnav/artifacts").json()["artifacts"][0]
    assert entry["usable"] is False and entry["kind"] == "missing", entry


def test_the_config_guard_refuses_a_chart_config_patch_while_a_build_runs() -> None:
    """A build decodes through the `OchartsService` it was handed; a `PATCH /config`
    touching the ocharts slice or `data_root` would rebuild that service, close the one
    in use and move the output. The same hook as
    `mivnav.features.ocharts.runtime.ocharts_guard`.

    Tests the predicate, because a race against a real 0.4s build would be flaky."""
    from mivnav.features.routing.runtime import routing_guard

    from mivnav.config.model import Config

    class _Runtime:
        def __init__(self, busy: bool) -> None:
            self._busy = busy

        def build_decoding(self) -> bool:
            return self._busy

    current = Config()
    same = Config()
    moved_root = current.model_copy(update={"data_root": current.data_root / "elsewhere"})
    other_ocharts = current.model_copy(
        update={
            "ocharts": current.ocharts.model_copy(
                update={"rescan_interval_s": current.ocharts.rescan_interval_s + 1}
            )
        }
    )

    # Idle: nothing is ever vetoed.
    assert routing_guard(_Runtime(False), current, moved_root) is None
    assert routing_guard(_Runtime(False), current, other_ocharts) is None

    # Busy: only patches that would rebuild the service/move the output.
    assert routing_guard(_Runtime(True), current, same) is None
    for candidate in (moved_root, other_ocharts):
        reason = routing_guard(_Runtime(True), current, candidate)
        assert reason is not None and "build is decoding" in reason, reason
