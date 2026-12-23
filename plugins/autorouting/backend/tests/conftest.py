# SPDX-License-Identifier: GPL-2.0-only
"""Runs against the host's backend: its test fixtures (``tests.conftest``
in ``backend/``) are reused, but WITH plugins loaded — the host suite runs
without them. Run via ``just test-plugins`` (or, from ``backend/``:
``uv run pytest -c pyproject.toml ../plugins/autorouting/backend/tests``)."""

import pytest

from mivnav import plugins
from tests import conftest as _host
from tests.conftest import charts_dir, client, isolated_runtime  # noqa: F401 — fixtures

if not any(p.id == "autorouting" for p in plugins.plugins()):
    raise RuntimeError("the autorouting plugin did not load (see the log)")


def pytest_configure(config) -> None:
    _host.isolate_user_dirs()


#: The machine key every plugin test seals `.mivnav` artifacts with — the
#: real one comes from `oexserverd -g`, which a test must never run (and,
#: on a dev box without the binary, would download).
TEST_ARTIFACT_KEY = bytes(range(32))


@pytest.fixture(autouse=True)
def _artifact_key():
    from mivnav_plugin_autorouting.artifact_seal import KEYRING, SEALER

    KEYRING.reset()
    KEYRING.source = lambda _ocharts: TEST_ARTIFACT_KEY
    yield
    SEALER.wait(60)
    KEYRING.reset()
    KEYRING.source = None


@pytest.fixture(scope="session", autouse=True)
def _no_auto_build(isolated_runtime):  # noqa: F811 — the host fixture
    """No idle-time auto-build in the plugin tests: a scheduler left
    running by one test must never build into another's directories.
    Its own tests drive :meth:`AutoBuilder.tick` directly."""
    isolated_runtime.config.patch({"plugins": {"autorouting": {"artifact_auto_build": False}}})


@pytest.fixture(autouse=True)
def _nothing_after_plans(monkeypatch):
    """No work a few seconds after a route, when another test may be running."""
    from mivnav_plugin_autorouting import routes

    monkeypatch.setattr(routes._AFTER_PLANS, "then", lambda job: None)
