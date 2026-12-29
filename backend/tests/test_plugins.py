# SPDX-License-Identifier: GPL-2.0-only
"""The plugin system (``mivnav.plugins``) with made-up plugins: the switch
(``/plugins``), and folders of plugins that are part of mivnav now."""

from __future__ import annotations

import pytest
from fastapi import APIRouter, FastAPI
from fastapi.testclient import TestClient

from mivnav import plugins
from mivnav.api.plugins import plugin_gate


@pytest.fixture
def installed(monkeypatch):
    """One plugin with one feature."""
    monkeypatch.setattr(plugins, "_loaded", (plugins.Plugin(id="demo", label="Demo"),))
    monkeypatch.setattr(plugins, "_feature_owner", {"demo-feature": "demo"})
    yield
    plugins.set_disabled(())


def test_off_then_on(client, installed):
    app = FastAPI()
    router = APIRouter()
    router.get("/demo")(lambda: {})
    app.include_router(router, dependencies=[plugin_gate("demo-feature")])
    demo = TestClient(app)

    assert client.get("/plugins").json()["plugins"] == [
        {"id": "demo", "label": "Demo", "enabled": True}
    ]
    assert demo.get("/demo").status_code == 200

    off = client.put("/plugins/demo", json={"enabled": False})
    assert off.json()["plugins"][0]["enabled"] is False
    assert client.get("/config").json()["config"]["plugins_disabled"] == ["demo"]
    assert demo.get("/demo").status_code == 404
    assert not plugins.feature_enabled("demo-feature")
    assert plugins.active_plugins() == ()

    client.put("/plugins/demo", json={"enabled": True})
    assert demo.get("/demo").status_code == 200
    assert client.get("/config").json()["config"]["plugins_disabled"] == []


def test_a_built_in_feature_has_no_gate():
    assert plugin_gate("weather") is None


def test_unknown_plugin_is_404(client):
    assert client.put("/plugins/nope", json={"enabled": False}).status_code == 404


def test_a_left_over_folder_of_a_built_in_one_is_skipped(tmp_path):
    for name in ("weather", "demo_left"):
        (tmp_path / name / "backend").mkdir(parents=True)
        (tmp_path / name / "backend" / "__init__.py").write_text(
            f"from mivnav.plugins import Plugin\nPLUGIN = Plugin(id={name!r})\n"
        )
    assert [p.id for p in plugins.plugins(tmp_path)] == ["demo_left"]
