# SPDX-License-Identifier: GPL-2.0-only
"""Switching the plugin off and on (Settings → Plugins, ``/plugins``): off,
its ``/routing/*`` routes 404 and its provider leaves ``/providers``; on
again, all of it is back — no restart."""

from __future__ import annotations

import pytest


@pytest.fixture
def switch(client):
    yield lambda enabled: client.put("/plugins/autorouting", json={"enabled": enabled})
    client.put("/plugins/autorouting", json={"enabled": True})


def _provider_ids(client) -> set[str]:
    return {p["id"] for p in client.get("/providers").json()["providers"]}


def test_listed_and_on_by_default(client):
    listed = {p["id"]: p for p in client.get("/plugins").json()["plugins"]}
    assert listed["autorouting"] == {
        "id": "autorouting", "label": "Autorouting", "enabled": True
    }


def test_off_then_on(client, switch):
    assert client.get("/routing/mivnav/artifacts").status_code == 200
    assert "routing" in _provider_ids(client)

    listed = {p["id"]: p for p in switch(False).json()["plugins"]}
    assert listed["autorouting"]["enabled"] is False
    assert "autorouting" in client.get("/config").json()["config"]["plugins_disabled"]
    assert client.get("/routing/mivnav/artifacts").status_code == 404
    assert client.get("/routing/mivnav/build").status_code == 404
    plan = client.post(
        "/routing/plan",
        json={"from": {"lat": 54.0, "lon": 10.0}, "to": {"lat": 54.01, "lon": 10.01}},
    )
    assert plan.status_code == 404
    assert "routing" not in _provider_ids(client)

    switch(True)
    assert client.get("/routing/mivnav/artifacts").status_code == 200
    assert "routing" in _provider_ids(client)
    assert "autorouting" not in client.get("/config").json()["config"]["plugins_disabled"]


def test_a_bad_settings_block_is_refused(client):
    r = client.patch("/config", json={"plugins": {"autorouting": {"iala_region": "C"}}})
    assert r.status_code == 422
    assert "plugins.autorouting" in r.json()["detail"]
