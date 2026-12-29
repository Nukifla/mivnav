# SPDX-License-Identifier: GPL-2.0-only
"""The ``weather`` provider: datasets that are forecast areas, how big one may
be, and the job that downloads one."""

from __future__ import annotations

from collections.abc import Collection
from functools import partial
from typing import Literal, cast

from pydantic import BaseModel, ConfigDict, Field, model_validator

from mivnav.config.model import Config, Region
from mivnav.feature import DataProvider, IngestSpec, Refresh
from mivnav.ingest.runner import IngestRunner
from mivnav.features.weather.areafetch import DETAILS, EXTRAS, out_grid, usable_extras
from mivnav.features.weather.areaingest import WeatherAreaIngestRunner


class WeatherDatasetParams(BaseModel):
    """One forecast area."""

    model_config = ConfigDict(extra="forbid")

    #: West, south, east, north; west > east crosses the date line.
    bbox: tuple[float, float, float, float]
    detail: Literal["9km", "25km"] = "9km"
    #: What to download besides wind and gusts (:data:`areafetch.EXTRAS`).
    extras: list[Literal["waves", "rain", "visibility", "temperature", "pressure", "currents"]] = Field(
        default_factory=list
    )

    @model_validator(mode="before")
    @classmethod
    def _needs_a_box(cls, data: object) -> object:
        if isinstance(data, dict) and data.get("bbox") is None:
            raise ValueError("add forecast areas in the Weather view, where you pick the box")
        return data

    @model_validator(mode="after")
    def _size(self) -> WeatherDatasetParams:
        check_area(self.bbox, self.detail, self.extras)
        return self


#: Grid points x time steps one area may hold: what a phone can keep loaded.
MAX_AREA_VALUES = 20_000_000
#: The same over everything in the file, one byte each.
MAX_AREA_BYTES = 120_000_000


def check_area(
    bbox: tuple[float, float, float, float], detail: str, extras: Collection[str] = ()
) -> None:
    """:class:`ValueError` for a box that is malformed or too big."""
    west, south, east, north = bbox
    if not (-180 <= west <= 180 and -180 <= east <= 180 and -90 <= south < north <= 90):
        raise ValueError("bbox must be west, south, east, north in degrees")
    if west == east:
        raise ValueError("the area has no width")
    d = DETAILS[detail]
    g = out_grid(bbox, d)
    values = g.nx * g.ny * d.steps
    planes = 3 + sum(EXTRAS[e][0] for e in usable_extras(extras, d))
    if values > MAX_AREA_VALUES or values * planes > MAX_AREA_BYTES:
        hint = "pick 25 km or a smaller area" if detail == "9km" else "pick a smaller area"
        raise ValueError(f"that area is too big at {d.label}: {hint}")


def _trigger(
    runner: IngestRunner,
    region: Region | None,
    params: BaseModel | None,
    implementation: str | None = None,
    *,
    base_url: str,
) -> None:
    """``POST /datasets/{id}/ingest``. The area has its own box, no region."""
    del region, implementation
    if not isinstance(params, WeatherDatasetParams):
        raise ValueError("a forecast area needs params.bbox")
    cast(WeatherAreaIngestRunner, runner).ingest(
        params.bbox, params.detail, extras=params.extras, base_url=base_url
    )


def weather_data_provider(config: Config, _runtime: object) -> DataProvider:
    return DataProvider(
        id="weather",
        label="Weather forecast",
        kind="static-asset",
        cache=None,
        refresh=Refresh("immutable"),
        prefetch=None,
        config_slice="weather",
        stats=lambda: {},
        ingest=IngestSpec(
            id="weather",
            source="http",
            out_dir_slice="weather",
            region="none",
            artifact="file-mirror",
            params_model=WeatherDatasetParams,
            runner_factory=WeatherAreaIngestRunner,
            trigger=partial(_trigger, base_url=config.weather.upstream_tiles_url),
        ),
    )
