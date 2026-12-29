# SPDX-License-Identifier: GPL-2.0-only
"""Session fixtures: a real chart set ingested by the chartcore CLI, and
an isolated Runtime.

The chart set is generated at test time rather than committed — no
binaries in the repo, and the fixture always matches the current chartcore
output format. The cargo build is cached, so after the first compile this
is a ~1s call.
"""

import subprocess
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

REPO = Path(__file__).resolve().parents[2]


def isolate_user_dirs() -> None:
    """Every ``~/.cache`` default under a throwaway directory, for the whole run, before
    any config object exists. A test runtime that forgets to override one of those paths
    must not reach the developer's real caches: the startup licence check may rewrite
    the chart tile cache."""
    import os
    import tempfile

    os.environ["XDG_CACHE_HOME"] = tempfile.mkdtemp(prefix="mivnav-test-cache-")
    # Same for state: the o-charts device list (.devices) defaults to
    # ``$XDG_STATE_HOME/mivnav/devices.json``, and a test registering a device must not
    # take a real slot.
    os.environ["XDG_STATE_HOME"] = tempfile.mkdtemp(prefix="mivnav-test-state-")


def pytest_configure(config: pytest.Config) -> None:
    isolate_user_dirs()
    # The core suite runs without whatever is in <repo>/plugins (a plugin's
    # own tests live, and run, in that plugin — `just test-plugins`).
    from mivnav import plugins

    plugins.disable()


CELL = REPO / "chartcore" / "tests" / "fixtures" / "US5OAKIQ.000"


def isolated_runtime_at(root: Path, features=None):
    """A Runtime whose every path is under ``root``.

    The config/profile paths keep a test run from reading, seeding or rewriting the
    developer's real ``~/.config/mivnav/config.json``; no legacy-credentials reader is
    passed for the same reason. The *data* paths matter just as much: the defaults under
    ``backend/data`` may hold real installed chart sets, and scanning an encrypted one
    starts oexserverd.

    SignalK is off because the shipped default is on: a test runtime would dial
    localhost:3000. Tests that want a connection turn it on and point it at their own
    fake (see test_signalk.py). """
    from mivnav.api.deps import Runtime
    from mivnav.config import ConfigStore, LayoutStore, ProfileStore
    from mivnav.features.route.runtime import build_route_resources
    from mivnav.features.route.store import RouteStore

    config = ConfigStore(root / "config.json")
    config.patch(
        {
            # Every dataset-owning provider's directory (charts/poi/satellite/ocharts)
            # is `data_root/<provider>`.
            "data_root": str(root / "data"),
            # Off by default (Settings → Advanced); tests exercise OSM bakes against
            # stubbed Overpass. test_poi_osm_imports.py covers the default.
            "poi": {"osm_imports": True},
            "ocharts": {
                "daemon_dir": str(root / "ocharts" / "daemon"),
                "work_dir": str(root / "ocharts" / "work"),
                # the default is ~/.cache/mivnav/tiles, a real path a test rendering a
                # union tile would write to (see disk_tiles)
                "tile_disk_dir": str(root / "ocharts" / "tiles"),
                # ...and off: the licence check that opens it asks oexserverd for the
                # system fingerprint, which would download the vendor binary in every
                # test run. Disk-cache tests build their own service with a key.
                "tile_disk_budget_bytes": 0,
            },
            # The default (`default_search_db_path`) is under ~/.cache, a real path
            # tests would read and write: every `GET /datasets` queries it.
            "search": {"db_path": str(root / "search" / "index.sqlite3")},
            "signalk": {"enabled": False},
            # No idle-time `.mivnav` builds: a scheduler left running by one
            # test must never build into another's directories. Its own tests
            # drive `AutoBuilder.tick` directly.
            "routing": {"artifact_auto_build": False},
            # A fresh config seeds a notices dataset (first_start_datasets), and the
            # first `/notices/status` request would fetch the real Niord feed. Notice
            # tests declare their own against a MockTransport (tests/fake_niord.py).
            "datasets": [],
            # A region for the dataset tests to bake.
            "regions": [
                {
                    "id": "solent",
                    "name": "Solent",
                    "bboxes": [
                        {"min_lon": -1.65, "min_lat": 50.68, "max_lon": -1.05, "max_lat": 50.82}
                    ],
                }
            ],
        }
    )
    return Runtime(
        config,
        ProfileStore(root / "profiles.json"),
        # Routes live on SignalK, wired as in production. With SignalK off (below) every
        # route write refuses; a test that saves a route points the config at its own
        # fake server (tests/fake_course.py) or uses `memory_route_store()`.
        RouteStore(lambda: build_route_resources(config.get())),
        LayoutStore(root / "layouts.json"),
        features=features,
    )


@pytest.fixture(scope="session", autouse=True)
def isolated_runtime(tmp_path_factory: pytest.TempPathFactory):
    """Point the whole dependency graph at a throwaway config, for every test, including
    the ones that never mention it.

    Also seeds ``mivnav.api.deps``'s process-wide ``_runtime`` singleton, not only the
    FastAPI override. ``mivnav.api.app._lifespan`` calls ``get_runtime()`` directly,
    bypassing ``app.dependency_overrides``. If a fixture's teardown drops the
    ``get_runtime`` override, that call would lazily build and cache a Runtime from the
    developer's real config; with ``_runtime`` seeded it gets this isolated one. """
    import mivnav.api.deps as deps_module
    from mivnav.api.app import app
    from mivnav.api.deps import get_runtime

    runtime = isolated_runtime_at(tmp_path_factory.mktemp("runtime"))
    app.dependency_overrides[get_runtime] = lambda: runtime
    deps_module._runtime = runtime
    yield runtime
    app.dependency_overrides.pop(get_runtime, None)
    deps_module._runtime = None
    runtime.close()


#: The machine key every test seals `.mivnav` artifacts with — the real one
#: comes from `oexserverd -g`, which a test must never run (and, on a dev box
#: without the binary, would download).
TEST_ARTIFACT_KEY = bytes(range(32))


@pytest.fixture(autouse=True)
def _artifact_key():
    from mivnav.features.routing.artifact_seal import KEYRING, SEALER

    KEYRING.reset()
    KEYRING.source = lambda _ocharts: TEST_ARTIFACT_KEY
    yield
    SEALER.wait(60)
    KEYRING.reset()
    KEYRING.source = None


class MemoryRouteResources:
    """SignalK's route-resource store, as a dict on this side of the socket.

    Satisfies :class:`~mivnav.features.route.store.RouteResources`. It fakes only the
    transport: what goes in and comes back out is the real
    :mod:`mivnav.features.route.wire` encoding, so a store test still proves the round
    trip through the resource format. The wire proper (URLs, bodies, the bearer header)
    is pinned against a real loopback server, tests/fake_course.py.

    Set :attr:`down` to make every call raise, as when SignalK is not answering. """

    def __init__(self) -> None:
        self.resources: dict[str, Any] = {}
        self.down = False

    def _reachable(self) -> None:
        if self.down:
            raise ConnectionError("the SignalK box is not answering")

    def list_route_resources(self) -> dict[str, Any]:
        self._reachable()
        return dict(self.resources)

    def put_route_resource(self, route_id: str, resource: dict[str, Any]) -> None:
        self._reachable()
        self.resources[route_id] = resource

    def delete_route_resource(self, route_id: str) -> bool:
        self._reachable()
        return self.resources.pop(route_id, None) is not None


def memory_route_store(resources: "MemoryRouteResources | None" = None):
    """``(store, resources)`` — a real ``RouteStore`` over a dict box."""
    from mivnav.features.route.store import RouteStore

    resources = resources if resources is not None else MemoryRouteResources()
    return RouteStore(lambda: resources), resources


@pytest.fixture(scope="session")
def charts_dir(tmp_path_factory: pytest.TempPathFactory) -> Path:
    out_dir = tmp_path_factory.mktemp("charts")
    proc = subprocess.run(
        [
            # The GDAL-backed ingest CLI is gated behind `s57-ingest` (required-features
            # on the bin). The shipped wheel is built without it.
            "cargo", "run", "--release", "--quiet",
            "--features", "s57-ingest", "--bin", "chartcore", "--",
            "ingest", str(CELL), "-o", str(out_dir / "US5OAKIQ.pmtiles"),
        ],
        cwd=REPO / "chartcore",
        capture_output=True,
        text=True,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"chartcore ingest failed:\n{proc.stderr}")
    return out_dir


@pytest.fixture(scope="session")
def client(charts_dir: Path, tmp_path_factory: pytest.TempPathFactory, isolated_runtime):
    from mivnav.api.app import app
    from mivnav.api.charts import get_store
    from mivnav.features.ocharts.routes import get_service
    from mivnav.charts.store import ChartStore
    from mivnav.features.ocharts.service import OchartsService

    store = ChartStore(charts_dir)
    # empty o-charts service: the developer machine may have real
    # encrypted sets installed under the default dir — tests must not
    # see them (or touch the daemon)
    empty = tmp_path_factory.mktemp("ocharts-empty")
    service = OchartsService(
        sets_dir=empty / "sets",
        daemon_dir=empty / "daemon",
        work_dir=empty / "work",
        warm_overview=False,
    )
    app.dependency_overrides[get_store] = lambda: store
    app.dependency_overrides[get_service] = lambda: service
    with TestClient(app) as c:
        yield c
    app.dependency_overrides.clear()
