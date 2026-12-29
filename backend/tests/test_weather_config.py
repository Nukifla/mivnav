# SPDX-License-Identifier: GPL-2.0-only
"""The weather provider's ``/providers`` descriptor and its setting. Older
configs: test_config_migrate.py."""

from __future__ import annotations


def test_descriptor(client):
    w = {p["id"]: p for p in client.get("/providers").json()["providers"]}["weather"]
    assert w["config_slice"] == "weather"
    assert w["ingest"]["region"] == "none"


def test_an_unknown_setting_is_refused(client):
    assert client.patch("/config", json={"weather": {"cache_dir": "/x"}}).status_code == 422
    got = client.get("/config").json()["config"]["weather"]
    assert got == {"upstream_tiles_url": "https://openmeteo.s3.amazonaws.com"}
