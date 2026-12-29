# SPDX-License-Identifier: GPL-2.0-only
"""Load-time migration of a config document: field names (:func:`migrate`) plus
value-level migrations (:func:`migrate_region_ids`,
:func:`migrate_notices_datasets`), run on read, before ``Config.model_validate``,
which rejects unknown keys.
"""

from __future__ import annotations

import logging
import re
import unicodedata
from collections.abc import Mapping
from typing import Any

from mivnav.config.model import ONCE_MIGRATIONS
from mivnav.plugins import BUILT_IN
from mivnav.features.notices.config import (
    DEFAULT_DATASET_ID,
    DEFAULT_TTL_S,
    REGION_DK,
    REGION_GL,
    default_notices_dataset,
)

log = logging.getLogger(__name__)

#: ``section -> {old field name: new field name}``. Renames a key only inside its
#: own section object.
RENAMES: dict[str, dict[str, str]] = {
    "ocharts": {
        "cell_budget": "cell_budget_bytes",
        "tile_budget": "tile_budget_bytes",
        "rescan_interval": "rescan_interval_s",
        "warm_overview": "prefetch",
        "serving_headroom": "over_zoom",
    },
    "weather": {"tiles_url": "upstream_tiles_url"},
}

#: ``section -> {retired field names}``, stripped before validation
#: (``extra="forbid"``).
DROPS: dict[str, set[str]] = {
    "ocharts": {
        "finest_fill",
        "finest_fill_min_zoom",
        "finest_fill_max_cells",
        "finest_fill_reach",
        "sets_dir",
        "land_bake_budget_bytes",
    },
    "poi": {"dir"},
    "satellite": {"dir"},
    "routing": {
        "beta_enabled",
        # Settings of routing engines that no longer exist.
        "algorithm",
        "routeiq_beam_m",
        "routeiq_air_draft_m",
        "routeiq_min_coast_distance_nm",
        "macro_route_enabled",
        "mivnav_topology_first",
        "mivnav_require_artifact",
        "engine",
        "fairway_preference_weight",
        "cable_avoidance_weight",
        "artifact_catzoc_allowance_mode",
        "mivnav_beam_m",
        "mivnav_directional_rules",
        "mivnav_leg_m",
        "artifact_previous_edition_fallback",
    },
    # The weather view before 2026-12-28 (tile proxy and renderer).
    "weather": {
        "cache_dir",
        "cache_budget",
        "cache_budget_bytes",
        "chunk_bytes",
        "latest_ttl_seconds",
        "prewarm_neighbours",
        "forecast_url",
        "upstream_forecast_url",
        "render_cache_dir",
        "render_cache_budget_bytes",
        "render_max_zoom",
        "wind_tex_max_zoom",
        "on_demand_domains",
        "signalk_offline_providers",
    },
}

#: An earlier default source of forecasts; it no longer answers.
_DEAD_WEATHER_SOURCE = "https://map-tiles.open-meteo.com"

#: ``(old_section, old_field, new_top_level_field)``: a field moved to a new
#: top-level key.
MOVES: tuple[tuple[str, str, str], ...] = (
    ("poi", "regions", "regions"),
    ("charts", "dir", "data_root"),
)

#: Top-level sections and fields retired outright.
RETIRED_SECTIONS: frozenset[str] = frozenset(
    {"charts", "osm", "routeiq_client_id", "plugins_switched_on"}
)

#: Provider ids retired outright: a ``datasets`` entry naming one is dropped on
#: load. Baked files are left on disk (logged), not deleted.
RETIRED_PROVIDERS: frozenset[str] = frozenset({"osm"})


def migrate(raw: Mapping[str, Any]) -> dict[str, Any]:
    """A copy of ``raw`` with old field names mapped to the new vocabulary,
    retired keys dropped, and relocated fields moved to their new top-level
    home. Pure — never mutates ``raw`` or its nested dicts. A rename/move
    only applies when the old key is present and the new one is not already
    set, so re-running is a no-op."""
    out = _absorb_built_in_plugins(raw)
    for section, mapping in RENAMES.items():
        block = out.get(section)
        if not isinstance(block, Mapping):
            continue
        migrated = dict(block)
        for old, new in mapping.items():
            if old in migrated and new not in migrated:
                migrated[new] = migrated.pop(old)
            else:
                # already new-vocabulary, or absent — drop a stale old key that
                # would otherwise fail extra="forbid" beside its new twin
                migrated.pop(old, None)
        out[section] = migrated
    for section, retired in DROPS.items():
        block = out.get(section)
        if not isinstance(block, Mapping):
            continue
        dropped = dict(block)
        for key in retired:
            dropped.pop(key, None)
        out[section] = dropped
    for section, old_field, new_top in MOVES:
        block = out.get(section)
        if not isinstance(block, Mapping) or old_field not in block:
            continue
        moved = dict(block)
        value = moved.pop(old_field)
        if new_top not in out:
            # Only when nothing already occupies the new top-level key. The old key
            # is dropped either way, or extra="forbid" would reject it.
            out[new_top] = value
        out[section] = moved
    for section in RETIRED_SECTIONS:
        out.pop(section, None)
    weather = out.get("weather")
    if isinstance(weather, Mapping):
        source = str(weather.get("upstream_tiles_url", "")).rstrip("/")
        if source == _DEAD_WEATHER_SOURCE:
            out["weather"] = {k: v for k, v in weather.items() if k != "upstream_tiles_url"}
    out = drop_retired_provider_datasets(out)
    out = migrate_notices_datasets(out)
    return migrate_region_ids(out)


def _absorb_built_in_plugins(raw: Mapping[str, Any]) -> dict[str, Any]:
    """A copy of ``raw`` with each built-in plugin's block (:data:`BUILT_IN`)
    moved to its own section, and the plugin out of ``plugins_disabled``: there is
    no switch any more. Malformed parts are left for ``Config.model_validate``."""
    out = dict(raw)
    plugins = out.get("plugins")
    if isinstance(plugins, Mapping):
        plugins = dict(plugins)
        for plugin_id, section in BUILT_IN.items():
            if plugin_id in plugins:
                block = plugins.pop(plugin_id)
                out.setdefault(section, block)
        out["plugins"] = plugins
    disabled = out.get("plugins_disabled")
    if isinstance(disabled, list | tuple):
        out["plugins_disabled"] = [p for p in disabled if p not in BUILT_IN]
    return out


#: The notices refresh interval before "notices-6h": about 1.9 GB a month.
_OLD_NOTICES_TTL_S = 1800.0


_OLD_DEFAULT_BOX = {"min_lon": -1.65, "min_lat": 50.68, "max_lon": -1.05, "max_lat": 50.82}


def _is_old_default_region(region: Any) -> bool:
    """Whether ``region`` is the "Solent" one old configs started with, untouched."""
    if not isinstance(region, Mapping) or region.get("id") != "solent" or region.get("country"):
        return False
    boxes = region.get("bboxes") or [{k: region.get(k) for k in _OLD_DEFAULT_BOX}]
    return boxes == [_OLD_DEFAULT_BOX]


def run_once(raw: Mapping[str, Any]) -> dict[str, Any]:
    """Apply each :data:`ONCE_MIGRATIONS` entry this config has not had yet.

    ``notices-6h``: a notices dataset still on the old 30 min default moves
    to the new one; any other interval was chosen and is left alone.

    ``no-solent``: every config used to start with a "Solent" region; it goes
    unless a dataset uses it or its box was changed."""
    out = dict(raw)
    done = out.get("migrations_done") or []
    if not isinstance(done, list | tuple):
        return out  # malformed: validation will say why
    pending = [m for m in ONCE_MIGRATIONS if m not in done]
    if not pending:
        return out
    datasets = out.get("datasets")
    if "notices-6h" in pending and isinstance(datasets, list):
        out["datasets"] = [
            {**d, "ttl_s": DEFAULT_TTL_S}
            if isinstance(d, Mapping)
            and d.get("provider") == "notices"
            and d.get("ttl_s") == _OLD_NOTICES_TTL_S
            else d
            for d in datasets
        ]
    regions = out.get("regions")
    if "no-solent" in pending and isinstance(regions, list):
        used = {
            d.get("region_id") for d in out.get("datasets") or [] if isinstance(d, Mapping)
        }
        out["regions"] = [r for r in regions if "solent" in used or not _is_old_default_region(r)]
    out["migrations_done"] = [*done, *pending]
    return out


def drop_retired_provider_datasets(raw: Mapping[str, Any]) -> dict[str, Any]:
    """Drop every ``datasets`` entry naming a :data:`RETIRED_PROVIDERS` provider. Each
    drop is logged at WARNING with its id and provider. A malformed ``datasets``
    value is left for ``Config.model_validate``.
    """
    datasets = raw.get("datasets")
    if not isinstance(datasets, list):
        return dict(raw)
    kept = []
    for entry in datasets:
        if isinstance(entry, Mapping) and entry.get("provider") in RETIRED_PROVIDERS:
            log.warning(
                "dropping dataset %r: provider %r no longer exists; its baked "
                "files (if any) are left on disk under data_root/%s — delete "
                "them by hand to reclaim the space, and re-declare the area as "
                "an osm_world dataset with a region to replace it",
                entry.get("id", "<no id>"),
                entry.get("provider"),
                entry.get("provider"),
            )
            continue
        kept.append(entry)
    out = dict(raw)
    out["datasets"] = kept
    return out


_REGION_ID_FALLBACK = "region"


def _slugify_region_name(name: str) -> str:
    """The same slug rule as ``frontend/src/core/settings/slug.ts`` and
    :data:`mivnav.config.model._SAFE_ID_RE` — kept in lockstep so a migrated
    id is never rejected by ``Region``'s own ``id`` validator."""
    folded = unicodedata.normalize("NFKD", name)
    folded = "".join(c for c in folded if not unicodedata.combining(c))
    slug = re.sub(r"[^a-z0-9._-]+", "-", folded.lower())
    slug = re.sub(r"-{2,}", "-", slug).strip("-")
    return slug or _REGION_ID_FALLBACK


def migrate_region_ids(raw: Mapping[str, Any]) -> dict[str, Any]:
    """Give every region lacking an ``id`` a stable one made from its ``name``, and
    repoint any dataset's ``region_id`` that named that region. On a name collision
    the first region wins. Idempotent.
    """
    regions = raw.get("regions")
    if not isinstance(regions, list):
        return dict(raw)  # absent/malformed — nothing to migrate; validation will say why

    name_to_id: dict[str, str] = {}
    used_ids: set[str] = {r["id"] for r in regions if isinstance(r, Mapping) and "id" in r}
    migrated_regions: list[Any] = []
    for region in regions:
        if not isinstance(region, Mapping) or "id" in region:
            migrated_regions.append(region)
            continue
        name = region.get("name")
        base = _slugify_region_name(name if isinstance(name, str) else "")
        candidate = base
        n = 2
        while candidate in used_ids:
            candidate = f"{base}-{n}"
            n += 1
        used_ids.add(candidate)
        if isinstance(name, str):
            name_to_id.setdefault(name, candidate)  # first-wins on a name collision
        migrated_regions.append({**region, "id": candidate})

    out = dict(raw)
    out["regions"] = migrated_regions
    datasets = out.get("datasets")
    if isinstance(datasets, list) and name_to_id:
        out["datasets"] = [
            {**d, "region_id": name_to_id[d["region_id"]]}
            if isinstance(d, Mapping) and d.get("region_id") in name_to_id
            else d
            for d in datasets
        ]
    return out


#: The ``notices`` slice's old keys: these settings now live on a notices
#: ``DatasetConfig``.
LEGACY_NOTICES_KEYS: tuple[str, ...] = ("enabled", "refresh_s", "include_greenland")


def migrate_notices_datasets(raw: Mapping[str, Any]) -> dict[str, Any]:
    """Turn the retired notices slice keys into the one notices dataset they
    described: regions Denmark (+ Greenland if ``include_greenland`` was on),
    ``schedule: "ttl"`` every ``refresh_s``, ``enabled`` carried over, unless the
    document already declares a notices dataset. A document with no notices slice at
    all gets the default dataset.

    Idempotent: the legacy keys are gone after the next write, so a deleted dataset
    stays deleted. A brand-new config gets the same dataset from
    :func:`mivnav.config.model.first_start_datasets`.
    """
    block = raw.get("notices")
    if block is None:
        # A config from before notices existed gets them the way a first start does.
        # Every write includes the slice, so a deleted notices dataset is never
        # re-added.
        block = {}
    elif not isinstance(block, Mapping) or not any(k in block for k in LEGACY_NOTICES_KEYS):
        return dict(raw)
    notices = dict(block)
    enabled = notices.pop("enabled", True)
    refresh_s = notices.pop("refresh_s", DEFAULT_TTL_S)
    greenland = notices.pop("include_greenland", True)
    out = dict(raw)
    out["notices"] = notices
    datasets = out.get("datasets", [])
    if not isinstance(datasets, list):
        return out  # malformed — validation will say why
    if any(isinstance(d, Mapping) and d.get("provider") == "notices" for d in datasets):
        return out
    taken = {d.get("id") for d in datasets if isinstance(d, Mapping)}
    dataset_id, n = DEFAULT_DATASET_ID, 2
    while dataset_id in taken:
        dataset_id, n = f"{DEFAULT_DATASET_ID}-{n}", n + 1
    try:
        ttl_s = max(60.0, float(refresh_s))
    except (TypeError, ValueError):
        ttl_s = DEFAULT_TTL_S
    dataset = default_notices_dataset(
        dataset_id=dataset_id,
        regions=(REGION_DK, REGION_GL) if greenland is not False else (REGION_DK,),
        ttl_s=ttl_s,
        enabled=enabled is not False,
    )
    log.info(
        "notices are a dataset now: declared %r (regions %s, every %.0f s%s) "
        "from the old notices settings",
        dataset_id, "+".join(dataset["params"]["regions"]), ttl_s,
        "" if dataset["enabled"] else ", disabled",
    )
    out["datasets"] = [*datasets, dataset]
    return out
