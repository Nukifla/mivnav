# SPDX-License-Identifier: GPL-2.0-only
"""``/weather/areas``: one packed file per forecast area, drawn entirely by the
screen (docs/weather/weather-areas.md). Also the ``FEATURE`` registration."""

from __future__ import annotations

import gzip
import hashlib

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.responses import JSONResponse

from mivnav.api.deps import Runtime, get_runtime
from mivnav.config.base import dataset_dir
from mivnav.feature import Feature, FeatureCtx
from mivnav.features.weather import areapack, currents
from mivnav.features.weather.areafetch import DETAILS, EXTRAS, estimate_bytes
from mivnav.features.weather.areaingest import AREA_FILE
from mivnav.features.weather.config import area_datasets
from mivnav.features.weather.provider import check_area, weather_data_provider

__all__ = ["FEATURE", "router"]

router = APIRouter()

#: What is downloaded changes under the client; it must always ask.
NO_STORE = "no-store"


@router.get("/weather/areas")
def weather_areas(runtime: Runtime = Depends(get_runtime)) -> JSONResponse:
    """Every declared forecast area, with what is on disk for it (``forecast``
    is ``None`` until its first download)."""
    config = runtime.config.get()
    out = []
    for ds in area_datasets(config):
        path = dataset_dir(config.data_root, "weather", ds.id) / AREA_FILE
        header = areapack.read_header(path)
        forecast = None
        if header is not None:
            keep = ("model", "run", "wave_run", "times", "grid", "attribution")
            forecast = {k: header.get(k) for k in keep}
            forecast["variables"] = [v["name"] for v in header["variables"]]
            forecast["bytes"] = path.stat().st_size
        out.append(
            {
                "id": ds.id,
                "name": ds.name,
                "bbox": ds.params.get("bbox"),
                "detail": ds.params.get("detail", "9km"),
                "extras": ds.params.get("extras", []),
                "schedule": ds.schedule,
                "ttl_s": ds.ttl_s,
                "forecast": forecast,
            }
        )
    return JSONResponse({"areas": out}, headers={"Cache-Control": NO_STORE})


@router.get("/weather/areas/estimate")
def weather_area_estimate(
    west: float, south: float, east: float, north: float, extras: str = ""
) -> dict:
    """What one download of this box would cost at each resolution, before
    anything is fetched. ``extras`` is comma-separated; ``error`` says why one can't be used."""
    bbox = (west, south, east, north)
    wanted = [e for e in extras.split(",") if e]
    if unknown := [e for e in wanted if e not in EXTRAS]:
        raise HTTPException(status_code=422, detail=f"unknown extras {unknown}")
    out = {}
    for detail in DETAILS.values():
        try:
            check_area(bbox, detail.id, wanted)
        except ValueError as e:
            out[detail.id] = {"label": detail.label, "bytes": None, "error": str(e)}
        else:
            size = estimate_bytes(bbox, detail, extras=wanted)
            if "currents" in wanted:
                size += currents.estimate_bytes(bbox)
            out[detail.id] = {"label": detail.label, "bytes": size, "error": None}
    return out


@router.get("/weather/areas/{area_id}/forecast")
def weather_area_forecast(
    area_id: str, request: Request, runtime: Runtime = Depends(get_runtime)
) -> Response:
    """The packed forecast (docs/weather/weather-areas.md), revalidated by ETag so a
    screen downloads each run once."""
    config = runtime.config.get()
    if not any(ds.id == area_id for ds in area_datasets(config)):
        raise HTTPException(status_code=404, detail=f"no forecast area {area_id!r}")
    try:
        data = (dataset_dir(config.data_root, "weather", area_id) / AREA_FILE).read_bytes()
    except OSError:
        raise HTTPException(
            status_code=404, detail="not downloaded yet", headers={"Cache-Control": NO_STORE}
        ) from None
    headers = {
        "ETag": f'"{hashlib.sha256(data).hexdigest()[:32]}"',
        "Cache-Control": "no-cache",
        "Vary": "Accept-Encoding",
    }
    if request.headers.get("if-none-match") == headers["ETag"]:
        return Response(status_code=304, headers=headers)
    if "gzip" in request.headers.get("accept-encoding", ""):
        headers["Content-Encoding"] = "gzip"
    else:
        data = gzip.decompress(data)
    return Response(data, media_type="application/octet-stream", headers=headers)


class WeatherRuntime:
    """Nothing to keep: the files on disk are all there is."""

    def __init__(self, _ctx: FeatureCtx) -> None: ...

    def close(self) -> None: ...


FEATURE: Feature[WeatherRuntime] = Feature(
    id="weather",
    routers=(router,),
    build_runtime=WeatherRuntime,
    data_provider=weather_data_provider,
)
