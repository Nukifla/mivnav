# SPDX-License-Identifier: GPL-2.0-only
"""What a feature gets beyond its config: the ``FeatureCtx.ocharts``
accessor and the ``Feature.startup`` hook."""

from __future__ import annotations

from pathlib import Path

from fastapi import APIRouter
from fastapi.testclient import TestClient

from conftest import isolated_runtime_at
from mivnav.feature import Feature, FeatureCtx
from mivnav.features.ocharts.routes import FEATURE as OCHARTS


class _Probe:
    def __init__(self, ctx: FeatureCtx) -> None:
        self.ctx = ctx
        self.started = 0

    def close(self) -> None:
        pass


def _probe_feature() -> Feature[_Probe]:
    def startup(rt: _Probe) -> None:
        rt.started += 1

    return Feature(id="probe", routers=(APIRouter(),), build_runtime=_Probe, startup=startup)


def test_the_ocharts_accessor_resolves_the_live_service(tmp_path: Path) -> None:
    rt = isolated_runtime_at(tmp_path, features=(OCHARTS, _probe_feature()))
    try:
        probe = rt.feature("probe")
        assert probe.ctx.ocharts is not None
        service = probe.ctx.ocharts()
        assert service is rt.feature("ocharts").service()
        # Resolved per call: a config change that rebuilds the service
        # hands out the new one.
        rt.config.patch({"ocharts": {"over_zoom": service.over_zoom + 1}})
        assert probe.ctx.ocharts() is not service
        assert probe.ctx.ocharts() is rt.feature("ocharts").service()
    finally:
        rt.close()


def test_the_ocharts_accessor_is_none_without_an_ocharts_feature(tmp_path: Path) -> None:
    rt = isolated_runtime_at(tmp_path, features=(_probe_feature(),))
    try:
        assert rt.feature("probe").ctx.ocharts() is None
    finally:
        rt.close()


def test_startup_runs_once_with_the_app_not_with_the_runtime(tmp_path: Path) -> None:
    from mivnav.api.app import app
    from mivnav.api.deps import get_runtime

    rt = isolated_runtime_at(tmp_path, features=(_probe_feature(),))
    probe = rt.feature("probe")
    assert probe.started == 0
    saved = dict(app.dependency_overrides)
    app.dependency_overrides[get_runtime] = lambda: rt
    try:
        with TestClient(app):
            assert probe.started == 1
    finally:
        app.dependency_overrides.clear()
        app.dependency_overrides.update(saved)
        rt.close()
