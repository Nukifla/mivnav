# SPDX-License-Identifier: GPL-2.0-only
"""Serving the built frontend (``frontend/dist``) at ``/``."""

from __future__ import annotations

from pathlib import PurePosixPath

from fastapi.staticfiles import StaticFiles
from starlette.datastructures import Headers
from starlette.exceptions import HTTPException as StarletteHTTPException
from starlette.responses import Response
from starlette.types import Scope


def _accepts(header: str, coding: str) -> bool:
    """Does this ``Accept-Encoding`` allow ``coding`` (``q=0`` refuses it)?"""
    for part in header.split(","):
        name, _, params = part.strip().partition(";")
        if name.strip().lower() == coding:
            q = params.strip().removeprefix("q=")
            try:
                return not params or float(q) > 0
            except ValueError:
                return False
    return False


class SPAFiles(StaticFiles):
    """Serve built assets, falling back to ``index.html`` for unknown paths
    (SPA routing).

    - Sends the ``.br``/``.gz`` the build wrote beside a file (vite.config.ts,
      ``precompress``) when the browser takes it: the JS is ~2.6 MB raw, and
      compressing it per request would cost the server CPU.
    - ``/assets/*`` names carry a content hash, so those never need asking for
      again; index.html and sw.js are always revalidated, for PWA updates.
    - Sets ``Permissions-Policy`` for Local Network Access.
    """

    _NO_CACHE_PATHS = frozenset({"index.html", "sw.js"})
    _ENCODINGS = (("br", ".br"), ("gzip", ".gz"))

    async def get_response(self, path: str, scope: Scope) -> Response:
        # StaticFiles resolves the bare mount root ("/") to "." (see
        # get_path's os.path.normpath), not "index.html" — normalize so the
        # rules below still match it.
        path = "index.html" if path == "." else path
        try:
            response = await self._encoded(path, scope)
        except StarletteHTTPException as exc:
            # A missing hashed asset is a stale page asking for a previous
            # build's file: HTML would be a wrong answer cached for good.
            if exc.status_code != 404 or path.startswith("assets/"):
                raise
            path = "index.html"
            response = await self._encoded(path, scope)
        response.headers["Permissions-Policy"] = "local-network=(self), loopback-network=(self)"
        if path in self._NO_CACHE_PATHS:
            response.headers["Cache-Control"] = "no-cache"
        elif path.startswith("assets/"):
            response.headers["Cache-Control"] = "public, max-age=31536000, immutable"
        elif path.startswith("fonts/"):
            # Unhashed, but they all but never change.
            response.headers["Cache-Control"] = "public, max-age=604800"
        return response

    async def _encoded(self, path: str, scope: Scope) -> Response:
        accept = Headers(scope=scope).get("accept-encoding", "")
        for coding, suffix in self._ENCODINGS:
            if not _accepts(accept, coding):
                continue
            full_path, stat = self.lookup_path(path + suffix)
            if stat is None:
                continue
            response = self.file_response(full_path, stat, scope)
            if response.status_code == 200:
                # FileResponse guessed the type from the ".gz" name.
                plain, _ = self.lookup_path(path)
                response.headers["Content-Type"] = _content_type(plain or path)
                response.headers["Content-Encoding"] = coding
            response.headers["Vary"] = "Accept-Encoding"
            return response
        response = await super().get_response(path, scope)
        response.headers["Vary"] = "Accept-Encoding"
        return response


_TYPES = {
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".html": "text/html; charset=utf-8",
    ".wasm": "application/wasm",
    ".pbf": "application/x-protobuf",
}


def _content_type(path: str) -> str:
    return _TYPES.get(PurePosixPath(path).suffix, "application/octet-stream")
