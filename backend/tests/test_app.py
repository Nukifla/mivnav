# SPDX-License-Identifier: GPL-2.0-only
"""SPAFiles: the SPA/static-asset serving class (mivnav.api.spa) app.py mounts at "/" in
production (served_app). Exercised directly against a temp directory rather
than the real build (frontend/dist doesn't exist in a plain backend checkout,
which is exactly why `_DIST.is_dir()` gates the real mount)."""

import gzip
from pathlib import Path

from fastapi import FastAPI
from fastapi.testclient import TestClient

from mivnav.api.spa import SPAFiles


def _client(tmp_path: Path) -> TestClient:
    (tmp_path / "index.html").write_text("<html>shell</html>")
    (tmp_path / "app.js").write_text("// asset")
    (tmp_path / "sw.js").write_text("// service worker")
    app = FastAPI()
    app.mount("/", SPAFiles(directory=str(tmp_path), html=True), name="spa")
    return TestClient(app)


def test_permissions_policy_on_a_real_asset(tmp_path: Path) -> None:
    r = _client(tmp_path).get("/app.js")
    assert r.status_code == 200
    assert r.headers["permissions-policy"] == "local-network=(self), loopback-network=(self)"


def test_permissions_policy_on_the_spa_fallback(tmp_path: Path) -> None:
    # An unknown path 404s to index.html (client-side routing) — the header
    # must carry through that fallback too, since it's the actual document
    # response Local Network Access cares about.
    r = _client(tmp_path).get("/some/client/route")
    assert r.status_code == 200
    assert b"shell" in r.content
    assert r.headers["permissions-policy"] == "local-network=(self), loopback-network=(self)"


def test_no_cache_on_index_html(tmp_path: Path) -> None:
    r = _client(tmp_path).get("/")
    assert r.headers["cache-control"] == "no-cache"


def test_no_cache_on_spa_fallback(tmp_path: Path) -> None:
    r = _client(tmp_path).get("/some/client/route")
    assert r.headers["cache-control"] == "no-cache"


def test_no_cache_on_service_worker(tmp_path: Path) -> None:
    r = _client(tmp_path).get("/sw.js")
    assert r.headers["cache-control"] == "no-cache"


def test_hashed_asset_keeps_default_caching(tmp_path: Path) -> None:
    r = _client(tmp_path).get("/app.js")
    assert r.headers.get("cache-control") != "no-cache"


def _built(tmp_path: Path) -> TestClient:
    client = _client(tmp_path)
    assets = tmp_path / "assets"
    assets.mkdir()
    (assets / "index-abc.js").write_text("// the app")
    (assets / "index-abc.js.gz").write_bytes(gzip.compress(b"// the app"))
    return client


def test_precompressed_asset_is_sent_as_built(tmp_path: Path) -> None:
    r = _built(tmp_path).get("/assets/index-abc.js", headers={"accept-encoding": "gzip"})
    assert r.headers["content-encoding"] == "gzip"
    assert r.headers["content-type"].startswith("text/javascript")
    assert r.headers["vary"] == "Accept-Encoding"
    assert r.text == "// the app"


def test_plain_asset_when_the_client_refuses_gzip(tmp_path: Path) -> None:
    client = _built(tmp_path)
    for accept in ("identity", "gzip;q=0"):
        r = client.get("/assets/index-abc.js", headers={"accept-encoding": accept})
        assert "content-encoding" not in r.headers
        assert r.text == "// the app"


def test_hashed_assets_are_immutable(tmp_path: Path) -> None:
    r = _built(tmp_path).get("/assets/index-abc.js")
    assert "immutable" in r.headers["cache-control"]


def test_a_previous_builds_asset_is_a_404_not_the_shell(tmp_path: Path) -> None:
    r = _built(tmp_path).get("/assets/index-old.js")
    assert r.status_code == 404
