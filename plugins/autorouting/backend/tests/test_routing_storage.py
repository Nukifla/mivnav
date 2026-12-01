# SPDX-License-Identifier: GPL-2.0-only
"""``GET /storage`` lists the precomputed ``.mivnav`` graphs (under
``data_root/routing/mivnav``) as their own "Routing graphs" group, through
the feature's ``cache_dirs`` — the host no longer knows about them."""

from __future__ import annotations

from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from mivnav.api.app import app
from mivnav.api.deps import get_runtime
from tests.conftest import isolated_runtime_at


@pytest.fixture
def sc(tmp_path: Path):
    runtime = isolated_runtime_at(tmp_path)
    previous = app.dependency_overrides.get(get_runtime)
    app.dependency_overrides[get_runtime] = lambda: runtime
    with TestClient(app) as c:
        yield c
    if previous is None:
        app.dependency_overrides.pop(get_runtime, None)
    else:
        app.dependency_overrides[get_runtime] = previous
    runtime.close()


def _write(path: Path, size: int) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(b"x" * size)


def test_routing_graphs_are_their_own_storage_group(sc, tmp_path: Path):
    data = tmp_path / "data"
    _write(data / "routing" / "mivnav" / "fnc-de.mivnav", 50_000)
    _write(data / "routing" / "mivnav" / ".fnc-de.mivnav.tmp.1", 20_000)

    body = sc.get("/storage").json()
    routing = next(g for g in body["groups"] if g["label"] == "Routing graphs")
    assert routing["kind"] == "data"
    names = {i["name"] for i in routing["items"]}
    assert names == {"fnc-de.mivnav", ".fnc-de.mivnav.tmp.1 (unfinished build)"}
    assert routing["bytes"] >= 70_000
    other = next((g for g in body["groups"] if g["label"] == "Other files"), None)
    assert other is None or "routing" not in {i["name"] for i in other["items"]}
