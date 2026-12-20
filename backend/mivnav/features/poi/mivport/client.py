# SPDX-License-Identifier: GPL-2.0-only
"""mivport API client — the network half of the mivport POI source (pairs
with the pure :mod:`.mapping`). Every function takes the ``httpx.Client`` and
the server's base URL; callers read it from ``Config.mivport`` at bake time.

What a bake reads (see mivport's README / ``/openapi.yaml``):

- ``/exports/manifest.json`` — the offline files, each with sha256, plus
  ``core_seq`` (the last change they include) and the attribution;
- ``/exports/<region>.geojsonl.gz`` — every place, one GeoJSON Feature per
  line, with our ``attrs`` and the OSM ``osm_tags`` / ``osm_attrs``;
- ``/exports/dump/{reviews,photos}.jsonl.gz`` — all reviews and photo
  records (ours only — OSM has none);
- ``/v1/changes?since=<core_seq>`` — what changed after the export;
- ``/v1/photos/changes?since=`` — photos added or deleted, a feed of its own;
- ``/v1/places/{id}`` and ``/v1/places/{id}/photos`` — one place / its
  photos with their URLs and attribution.

The editing side (``account.py``, ``sync.py``) sends through :func:`send`,
which tells "mivport is unreachable" (:class:`MivportUnreachable`) apart from
an answer the caller has to read.
"""

from __future__ import annotations

import gzip
import hashlib
import json
import logging
import re
import shutil
import tempfile
from collections.abc import Iterator
from pathlib import Path
from typing import IO, Any
from urllib.parse import quote

import httpx

__all__ = [
    "MivportError",
    "MivportUnreachable",
    "USER_AGENT",
    "export_cache_name",
    "fetch_changes",
    "fetch_export_lines",
    "fetch_json",
    "fetch_manifest",
    "fetch_photo_changes",
    "fetch_place",
    "fetch_place_photos",
]

log = logging.getLogger(__name__)

USER_AGENT = "mivnav"

_SHA256_RE = re.compile(r"[0-9a-f]{64}")

DEFAULT_TIMEOUT_S = 60.0

#: ``/v1/changes`` page size (the API's maximum is 10000).
CHANGES_PAGE = 5000

#: Stop following ``/v1/changes`` after this many pages: past that the
#: export is so far behind that the next one is the cheaper catch-up.
MAX_CHANGE_PAGES = 50


#: Timeout for one write (an edit batch, a photo upload over a slow link).
WRITE_TIMEOUT_S = 60.0


class MivportError(Exception):
    """A mivport request failed: transport, HTTP status, checksum or bad JSON."""


class MivportUnreachable(MivportError):
    """No answer from mivport at all (offline, DNS, refused, timed out)."""


def _url(base_url: str, path: str) -> str:
    return base_url.rstrip("/") + path


def _get(http: httpx.Client, url: str, **params: Any) -> httpx.Response:
    try:
        resp = http.get(
            url,
            params=params or None,
            headers={"User-Agent": USER_AGENT},
            timeout=DEFAULT_TIMEOUT_S,
        )
    except httpx.HTTPError as exc:
        raise MivportError(f"{url}: {exc}") from exc
    return resp


def fetch_json(http: httpx.Client, url: str, ok: tuple[int, ...] = (200,), **params: Any) -> Any:
    resp = _get(http, url, **params)
    if resp.status_code not in ok:
        raise MivportError(f"{url}: HTTP {resp.status_code}")
    try:
        return resp.json()
    except ValueError as exc:
        raise MivportError(f"{url}: not JSON: {exc}") from exc


def fetch_manifest(http: httpx.Client, base_url: str) -> dict:
    manifest = fetch_json(http, _url(base_url, "/exports/manifest.json"))
    if not isinstance(manifest, dict) or not isinstance(manifest.get("files"), list):
        raise MivportError("exports manifest has no file list")
    return manifest


def manifest_file(manifest: dict, path: str) -> dict | None:
    for entry in manifest.get("files") or ():
        if isinstance(entry, dict) and entry.get("path") == path:
            return entry
    return None


def export_cache_name(entry: dict) -> str | None:
    """The cached file's name: its checksum, so a changed export is a new
    name. ``None`` (not cacheable) without a well-formed one."""
    sha = entry.get("sha256")
    return f"{sha}.gz" if isinstance(sha, str) and _SHA256_RE.fullmatch(sha) else None


def _cached_export(cache_dir: Path | None, entry: dict) -> Path | None:
    """The copy an earlier bake kept, if it is still intact."""
    name = export_cache_name(entry)
    if cache_dir is None or name is None or not (cache_dir / name).is_file():
        return None
    cached = cache_dir / name
    with cached.open("rb") as f:
        if hashlib.file_digest(f, "sha256").hexdigest() == entry["sha256"]:
            return cached
    cached.unlink(missing_ok=True)
    return None


def _keep_export(cache_dir: Path, name: str, tmp: IO[bytes]) -> None:
    """Best effort: a full disk costs the next bake a download, not this one."""
    part = cache_dir / f"{name}.part"
    try:
        cache_dir.mkdir(parents=True, exist_ok=True)
        tmp.seek(0)
        with part.open("wb") as out:
            shutil.copyfileobj(tmp, out)
        part.replace(cache_dir / name)
    except OSError as exc:
        log.warning("cannot keep mivport export %s: %s", name, exc)
        part.unlink(missing_ok=True)


def _read_lines(path: str, raw: IO[bytes]) -> Iterator[dict]:
    try:
        with gzip.open(raw, "rt", encoding="utf-8") as lines:
            for line in lines:
                line = line.strip()
                if line:
                    yield json.loads(line)
    except (OSError, ValueError, EOFError) as exc:
        raise MivportError(f"{path}: unreadable: {exc}") from exc


def fetch_export_lines(
    http: httpx.Client, base_url: str, entry: dict, cache_dir: Path | None = None
) -> Iterator[dict]:
    """Download one gzipped JSON-lines export to a temp file (streamed, the
    sha256 checked against the manifest ``entry``), then yield its records.
    Spooled to disk, not RAM: the world file is the size that matters. With
    ``cache_dir`` the file is kept there, and not downloaded again while the
    manifest still lists the same checksum."""
    path = entry["path"]
    cached = _cached_export(cache_dir, entry)
    if cached is not None:
        with cached.open("rb") as f:
            yield from _read_lines(path, f)
        return
    url = _url(base_url, "/exports/" + quote(path))
    want = entry.get("sha256")
    with tempfile.TemporaryFile() as tmp:
        digest = hashlib.sha256()
        try:
            with http.stream(
                "GET", url, headers={"User-Agent": USER_AGENT}, timeout=DEFAULT_TIMEOUT_S
            ) as resp:
                if resp.status_code != 200:
                    raise MivportError(f"{url}: HTTP {resp.status_code}")
                for chunk in resp.iter_bytes():
                    digest.update(chunk)
                    tmp.write(chunk)
        except httpx.HTTPError as exc:
            raise MivportError(f"{url}: {exc}") from exc
        if isinstance(want, str) and want and digest.hexdigest() != want:
            raise MivportError(f"{path}: checksum mismatch (export rebuilt mid-download?)")
        name = export_cache_name(entry)
        if cache_dir is not None and name is not None:
            _keep_export(cache_dir, name, tmp)
        tmp.seek(0)
        yield from _read_lines(path, tmp)


def fetch_changes(http: httpx.Client, base_url: str, since: int) -> tuple[list[dict], int]:
    """Every revision after ``since`` (oldest first) and the next ``since``."""
    out: list[dict] = []
    for _ in range(MAX_CHANGE_PAGES):
        page = fetch_json(
            http, _url(base_url, "/v1/changes"), since=since, limit=CHANGES_PAGE
        )
        revisions = page.get("revisions") if isinstance(page, dict) else None
        if not isinstance(revisions, list):
            raise MivportError("/v1/changes: no revisions list")
        out.extend(r for r in revisions if isinstance(r, dict))
        nxt = page.get("next_since")
        if isinstance(nxt, int):
            since = nxt
        if not page.get("more") or not revisions:
            return out, since
    raise MivportError(f"/v1/changes: more than {MAX_CHANGE_PAGES} pages behind the export")


def fetch_photo_changes(http: httpx.Client, base_url: str, since: int) -> tuple[list[dict], int] | None:
    """Every photo added or deleted after ``since`` (oldest first) and the
    next ``since``; ``None`` from a mivport without this feed."""
    url = _url(base_url, "/v1/photos/changes")
    out: list[dict] = []
    for _ in range(MAX_CHANGE_PAGES):
        resp = _get(http, url, since=since, limit=CHANGES_PAGE)
        # An older server has only DELETE /v1/photos/{id} there: 405.
        if resp.status_code in (404, 405):
            return None
        if resp.status_code != 200:
            raise MivportError(f"{url}: HTTP {resp.status_code}")
        try:
            page = resp.json()
        except ValueError as exc:
            raise MivportError(f"{url}: not JSON: {exc}") from exc
        changes = page.get("changes") if isinstance(page, dict) else None
        nxt = page.get("next_since") if isinstance(page, dict) else None
        if not isinstance(changes, list) or not isinstance(nxt, int):
            raise MivportError(f"{url}: not a photo feed")
        out.extend(c for c in changes if isinstance(c, dict))
        since = nxt
        if not page.get("more") or not changes:
            return out, since
    raise MivportError(f"{url}: more than {MAX_CHANGE_PAGES} pages behind")


def fetch_place(http: httpx.Client, base_url: str, place_id: str) -> tuple[dict | None, bool]:
    """``(feature, deleted)`` for one place: ``(None, True)`` when it is gone
    (404) and the last state with ``deleted`` for a 410."""
    url = _url(base_url, "/v1/places/" + quote(place_id, safe=":"))
    resp = _get(http, url)
    if resp.status_code == 404:
        return None, True
    if resp.status_code not in (200, 410):
        raise MivportError(f"{url}: HTTP {resp.status_code}")
    try:
        body = resp.json()
    except ValueError as exc:
        raise MivportError(f"{url}: not JSON: {exc}") from exc
    feature = body.get("feature") if isinstance(body, dict) else None
    if not isinstance(feature, dict):
        raise MivportError(f"{url}: no feature")
    return feature, resp.status_code == 410


def fetch_place_photos(http: httpx.Client, base_url: str, place_id: str) -> list[dict]:
    url = _url(base_url, "/v1/places/" + quote(place_id, safe=":") + "/photos")
    body = fetch_json(http, url)
    photos = body.get("photos") if isinstance(body, dict) else None
    return [p for p in photos or () if isinstance(p, dict)]


def fetch_bytes(http: httpx.Client, url: str, max_bytes: int) -> tuple[bytes, str]:
    """One file → ``(body, content type)``."""
    resp = _get(http, url)
    if resp.status_code != 200:
        raise MivportError(f"{url}: HTTP {resp.status_code}")
    body = resp.content
    if not body or len(body) > max_bytes:
        raise MivportError(f"{url}: bad size {len(body)}")
    return body, resp.headers.get("content-type", "").split(";", 1)[0].strip().lower()


def send(
    http: httpx.Client,
    method: str,
    base_url: str,
    path: str,
    *,
    token: str | None = None,
    timeout: float = WRITE_TIMEOUT_S,
    **kwargs: Any,
) -> httpx.Response:
    """One request to ``base_url + path`` with the bearer ``token``; any
    answer is returned, a transport failure raises :class:`MivportUnreachable`.
    ``kwargs`` go to ``httpx`` (``json=``, ``files=``, ``data=``)."""
    headers = {"User-Agent": USER_AGENT}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    url = _url(base_url, path)
    try:
        return http.request(method, url, headers=headers, timeout=timeout, **kwargs)
    except httpx.HTTPError as exc:
        raise MivportUnreachable(f"{url}: {exc}") from exc


def error_text(resp: httpx.Response) -> str:
    """mivport's ``{"error": ...}``, else the status line."""
    try:
        body = resp.json()
    except ValueError:
        body = None
    if isinstance(body, dict) and isinstance(body.get("error"), str) and body["error"]:
        return body["error"]
    return f"HTTP {resp.status_code}"


def place_path(place_id: str, suffix: str = "") -> str:
    return "/v1/places/" + quote(place_id, safe=":") + suffix
