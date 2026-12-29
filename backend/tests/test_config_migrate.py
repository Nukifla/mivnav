# SPDX-License-Identifier: GPL-2.0-only
"""Load-time migration of the config vocabulary.

An existing ``config.json`` may hold older field names, and the model is
``extra="forbid"``. These tests check that an old file loads with the right values, that
the mapping is idempotent and non-destructive, and that the old values are lost without
the migration. """

from __future__ import annotations

import json
from pathlib import Path

import pytest

from mivnav.config import ConfigError, ConfigStore
from mivnav.config.migrate import migrate, run_once

# A complete o-charts + weather block in the old vocabulary.
OLD_OCHARTS = {
    "cell_budget": 111,
    "tile_budget": 222,
    "rescan_interval": 7.5,
    "warm_overview": False,
}
OLD_WEATHER = {
    "cache_budget": 333,
    "tiles_url": "https://tiles.example",
    "forecast_url": "https://forecast.example",
}


def write_config(tmp_path: Path, body: dict) -> Path:
    path = tmp_path / "config.json"
    path.write_text(json.dumps({"version": 1, **body}))
    return path


# -- the pure mapping ------------------------------------------------------


def test_migrate_renames_every_old_key() -> None:
    out = migrate({"ocharts": dict(OLD_OCHARTS), "weather": dict(OLD_WEATHER)})
    assert out["ocharts"] == {
        "cell_budget_bytes": 111,
        "tile_budget_bytes": 222,
        "rescan_interval_s": 7.5,
        "prefetch": False,
    }
    # What the old weather view had and this one does not is dropped.
    assert out["weather"] == {"upstream_tiles_url": "https://tiles.example"}


def test_migrate_moves_the_weather_plugin_block_to_weather() -> None:
    out = migrate(
        {
            "plugins": {"other": {"a": 1}, "weather": {**OLD_WEATHER, "on_demand_domains": []}},
            "plugins_disabled": ["other", "weather"],
        }
    )
    assert out["weather"] == {"upstream_tiles_url": "https://tiles.example"}
    assert out["plugins"] == {"other": {"a": 1}}
    assert out["plugins_disabled"] == ["other"]
    assert migrate(out) == out


def test_migrate_drops_a_weather_source_that_no_longer_answers() -> None:
    dead = {"upstream_tiles_url": "https://map-tiles.open-meteo.com/"}
    assert migrate({"plugins": {"weather": dead}})["weather"] == {}


def test_migrate_moves_the_autorouting_plugin_block_to_routing() -> None:
    """An old config may have the routing settings under a plugin block."""
    out = migrate(
        {
            "plugins": {"autorouting": {"air_draft_m": 9, "algorithm": "graph"}, "other": {"b": 2}},
            "plugins_disabled": ["other", "autorouting"],
            "plugins_switched_on": ["autorouting"],
        }
    )
    assert out["routing"] == {"air_draft_m": 9}
    assert out["plugins"] == {"other": {"b": 2}}
    assert out["plugins_disabled"] == ["other"]
    assert "plugins_switched_on" not in out
    assert migrate(out) == out


def test_migrate_keeps_a_routing_section_over_the_plugin_block() -> None:
    out = migrate({"routing": {"air_draft_m": 18}, "plugins": {"autorouting": {"air_draft_m": 9}}})
    assert out["routing"] == {"air_draft_m": 18}
    assert out["plugins"] == {}


def test_a_config_of_the_two_routers_loads(tmp_path: Path) -> None:
    """The settings of the standard router are gone; an old file still loads."""
    routing = {
        "engine": "mivnav", "fairway_preference_weight": 0.5, "cable_avoidance_weight": 1.0,
        "artifact_catzoc_allowance_mode": "off", "mivnav_beam_m": 0.0,
        "mivnav_directional_rules": False, "mivnav_leg_m": 1.0,
        "artifact_previous_edition_fallback": True, "tss_avoidance_weight": 3.0,
    }  # fmt: skip
    assert migrate({"routing": routing})["routing"] == {"tss_avoidance_weight": 3.0}
    path = write_config(tmp_path, {"routing": routing})
    assert ConfigStore(path).get().routing.tss_avoidance_weight == 3.0


def test_a_config_from_before_the_plugin_loads(tmp_path: Path) -> None:
    path = write_config(
        tmp_path,
        {"routing": {"beta_enabled": False, "algorithm": "graph", "lateral_margin_m": 3.0}},
    )
    assert ConfigStore(path).get().routing.lateral_margin_m == 3.0


def test_a_config_with_the_plugin_block_loads_and_saves(tmp_path: Path) -> None:
    path = write_config(
        tmp_path,
        {"plugins": {"autorouting": {"lateral_margin_m": 3.0}}, "plugins_disabled": ["autorouting"]},
    )
    store = ConfigStore(path)
    assert store.get().routing.lateral_margin_m == 3.0
    assert store.get().plugins_disabled == ()
    store.patch({"routing": {"air_draft_m": 18.0}})
    again = ConfigStore(path).get()
    assert (again.routing.lateral_margin_m, again.routing.air_draft_m) == (3.0, 18.0)
    assert again.plugins == {}


def test_migrate_does_not_mutate_its_argument() -> None:
    src = {"ocharts": dict(OLD_OCHARTS)}
    migrate(src)
    assert src == {"ocharts": dict(OLD_OCHARTS)}  # untouched


def test_migrate_is_idempotent_on_a_new_document() -> None:
    new = {
        "ocharts": {"cell_budget_bytes": 1, "prefetch": True},
        "plugins": {"other": {"cache_budget_bytes": 2}},
        # every document the current code writes carries the notices slice
        # (without it, migrate_notices_datasets seeds the notices dataset)
        "notices": {"base_url": "https://niord.dma.dk"},
    }
    assert migrate(new) == new
    assert migrate(migrate(new)) == new


def test_migrate_prefers_the_new_key_and_drops_a_stale_old_twin() -> None:
    # With both names present, the new value wins.
    out = migrate({"ocharts": {"cell_budget": 1, "cell_budget_bytes": 999}})
    assert out["ocharts"] == {"cell_budget_bytes": 999}


def test_migrate_leaves_unknown_sections_alone() -> None:
    out = migrate({"signalk": {"host": "x"}, "version": 1, "notices": {}})
    assert out == {"signalk": {"host": "x"}, "version": 1, "notices": {}}


# -- the poi.regions -> regions relocation ----------------------------------

OLD_REGIONS = [
    {"name": "Kattegat", "min_lon": 10.0, "min_lat": 55.0, "max_lon": 12.5, "max_lat": 57.5}
]


def test_migrate_moves_poi_regions_to_top_level() -> None:
    out = migrate({"poi": {"overpass_url": "https://x", "regions": OLD_REGIONS}})
    # Plus a migrated `id`, derived from the region's name.
    assert out["regions"] == [{**OLD_REGIONS[0], "id": "kattegat"}]
    assert out["poi"] == {"overpass_url": "https://x"}  # the old key is gone


def test_migrate_move_is_idempotent() -> None:
    once = migrate({"poi": {"regions": OLD_REGIONS}})
    assert migrate(once) == once


def test_migrate_move_never_clobbers_an_existing_top_level_regions() -> None:
    # The new top-level key wins; the stale old one is still dropped, because `poi` does
    # not declare `regions` (extra="forbid").
    out = migrate({"poi": {"regions": OLD_REGIONS}, "regions": [{"name": "Kept"}]})
    assert out["regions"] == [{"name": "Kept", "id": "kept"}]
    assert "regions" not in out["poi"]


def test_migrate_move_does_not_mutate_its_argument() -> None:
    src = {"poi": {"regions": OLD_REGIONS}}
    migrate(src)
    assert src == {"poi": {"regions": OLD_REGIONS}}


# -- through the store (load + reload + round-trip) -------------------------


def test_an_old_config_file_loads_and_migrates(tmp_path: Path) -> None:
    path = write_config(tmp_path, {"ocharts": dict(OLD_OCHARTS), "weather": dict(OLD_WEATHER)})
    config = ConfigStore(path).get()
    assert config.ocharts.cell_budget_bytes == 111
    assert config.ocharts.tile_budget_bytes == 222
    assert config.ocharts.rescan_interval_s == 7.5
    assert config.ocharts.prefetch is False
    assert config.weather.upstream_tiles_url == "https://tiles.example"
    assert config.plugins == {}


def test_an_old_config_file_survives_a_reload(tmp_path: Path) -> None:
    """Old names are migrated on POST /config/reload too, not just at first load."""
    path = write_config(tmp_path, {"ocharts": {"cell_budget": 111}})
    store = ConfigStore(path)
    # rewrite the file by hand, still in the old vocabulary
    path.write_text(json.dumps({"version": 1, "ocharts": {"cell_budget": 424242}}))
    reloaded = store.reload()
    assert reloaded.ocharts.cell_budget_bytes == 424242


def test_a_partial_old_file_keeps_the_defaults_for_absent_fields(tmp_path: Path) -> None:
    # Only one old key present; the rest fall back to model defaults.
    path = write_config(tmp_path, {"ocharts": {"warm_overview": False}})
    config = ConfigStore(path).get()
    assert config.ocharts.prefetch is False
    assert config.ocharts.cell_budget_bytes > 0  # default, not lost


def test_the_migrated_config_persists_in_the_new_vocabulary(tmp_path: Path) -> None:
    # After loading an old file, any write rewrites it in the new vocabulary,
    # so the old names do not linger on disk.
    path = write_config(tmp_path, {"ocharts": dict(OLD_OCHARTS)})
    store = ConfigStore(path)
    store.patch({"ocharts": {"tile_budget_bytes": 888}})
    on_disk = json.loads(path.read_text())["ocharts"]
    assert "cell_budget" not in on_disk and "cell_budget_bytes" in on_disk
    assert "warm_overview" not in on_disk and "prefetch" in on_disk
    assert on_disk["tile_budget_bytes"] == 888


def test_without_the_migration_an_old_file_loses_the_old_values(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The negative control: the file still loads without the migration, because unknown
    keys are dropped, but the old values are lost to defaults."""
    monkeypatch.setattr("mivnav.config.store.migrate", lambda raw: dict(raw))
    path = write_config(tmp_path, {"ocharts": dict(OLD_OCHARTS)})
    config = ConfigStore(path).get()
    assert config.ocharts.cell_budget_bytes != OLD_OCHARTS["cell_budget"]
    assert config.ocharts.tile_budget_bytes != OLD_OCHARTS["tile_budget"]


# -- poi.regions -> regions, through the store -------------------------------


def test_an_old_config_with_poi_regions_loads_them_at_the_new_top_level(
    tmp_path: Path,
) -> None:
    """Saved regions must survive an upgrade, not reset to the built-in default."""
    path = write_config(
        tmp_path,
        {"poi": {"overpass_url": "https://x", "regions": OLD_REGIONS}},
    )
    config = ConfigStore(path).get()
    assert config.poi.overpass_url == "https://x"
    assert len(config.regions) == 1
    assert config.regions[0].name == "Kattegat"
    assert config.regions[0].bbox == (10.0, 55.0, 12.5, 57.5)


def test_the_migrated_regions_persist_at_the_new_top_level(tmp_path: Path) -> None:
    path = write_config(tmp_path, {"poi": {"regions": OLD_REGIONS}})
    store = ConfigStore(path)
    store.patch({"poi": {"overpass_url": "https://y"}})  # any write rewrites the file
    on_disk = json.loads(path.read_text())
    assert "regions" not in on_disk["poi"]
    # Round-tripped through the validated model, which also serialises the
    # (here, absent) `country` field — assert on the fields that came in.
    assert len(on_disk["regions"]) == 1
    assert on_disk["regions"][0]["name"] == "Kattegat"
    assert on_disk["regions"][0]["bboxes"] == [
        {"min_lon": 10.0, "min_lat": 55.0, "max_lon": 12.5, "max_lat": 57.5}
    ]


def test_without_the_migration_an_old_poi_regions_file_loses_the_regions(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The same negative control for the relocation: without the move `poi.regions` is
    an unknown key and is dropped, leaving the built-in default region instead of the
    saved ones."""
    monkeypatch.setattr("mivnav.config.store.migrate", lambda raw: dict(raw))
    path = write_config(tmp_path, {"poi": {"regions": OLD_REGIONS}})
    config = ConfigStore(path).get()
    assert [r.name for r in config.regions] != ["Kattegat"]


# -- charts.dir -> data_root; poi.dir/satellite.dir/ocharts.sets_dir dropped --


def test_migrate_moves_charts_dir_to_data_root() -> None:
    out = migrate({"charts": {"dir": "/srv/mivnav-data"}})
    assert out["data_root"] == "/srv/mivnav-data"
    assert "charts" not in out  # the whole retired section is gone, not just `dir`


def test_migrate_charts_dir_move_never_clobbers_an_existing_data_root() -> None:
    out = migrate({"charts": {"dir": "/old"}, "data_root": "/already-set"})
    assert out["data_root"] == "/already-set"
    assert "charts" not in out


def test_migrate_drops_the_other_three_legacy_dirs() -> None:
    out = migrate(
        {
            "poi": {"dir": "/old/poi", "overpass_url": "https://x"},
            "satellite": {"dir": "/old/sat", "min_zoom": 2},
            "ocharts": {"sets_dir": "/old/oc", "cell_budget_bytes": 5},
        }
    )
    assert out["poi"] == {"overpass_url": "https://x"}
    assert out["satellite"] == {"min_zoom": 2}
    assert out["ocharts"] == {"cell_budget_bytes": 5}


def test_migrate_data_root_move_is_idempotent() -> None:
    once = migrate({"charts": {"dir": "/srv/mivnav-data"}})
    assert migrate(once) == once


def test_an_old_config_file_with_all_four_legacy_dirs_loads(tmp_path: Path) -> None:
    path = write_config(
        tmp_path,
        {
            "charts": {"dir": str(tmp_path / "old-root")},
            "poi": {"dir": str(tmp_path / "old-poi")},
            "satellite": {"dir": str(tmp_path / "old-sat")},
            "ocharts": {"sets_dir": str(tmp_path / "old-oc")},
        },
    )
    config = ConfigStore(path).get()
    assert config.data_root == tmp_path / "old-root"


def test_without_the_migration_an_old_charts_dir_file_loses_the_dir(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr("mivnav.config.store.migrate", lambda raw: dict(raw))
    path = write_config(tmp_path, {"charts": {"dir": str(tmp_path)}})
    config = ConfigStore(path).get()
    assert config.data_root != tmp_path


# -- region-id migration (Region.id split off Region.name) ------------------
#
# In an old config.json no region carries an `id`, and a dataset's `region_id` is the
# region's name. `migrate_region_ids` derives one id per region from its name and
# rewrites every matching `region_id`.


def test_migrate_region_ids_mints_an_id_from_the_name() -> None:
    out = migrate({"regions": [{"name": "Solent"}]})
    assert out["regions"] == [{"name": "Solent", "id": "solent"}]


def test_migrate_region_ids_repoints_a_dataset_region_id_from_name_to_id() -> None:
    out = migrate(
        {
            "regions": [{"name": "Denmark", "country": "DK"}],
            "datasets": [{"id": "dk-poi", "provider": "poi", "name": "DK", "region_id": "Denmark"}],
        }
    )
    assert out["regions"] == [{"name": "Denmark", "country": "DK", "id": "denmark"}]
    assert out["datasets"][0]["region_id"] == "denmark"


def test_migrate_region_ids_leaves_a_dataset_with_no_region_alone() -> None:
    out = migrate({"datasets": [{"id": "x", "provider": "charts", "name": "A"}]})
    assert "region_id" not in out["datasets"][0]


def test_migrate_region_ids_is_idempotent() -> None:
    once = migrate({"regions": [{"name": "Kattegat"}]})
    assert migrate(once) == once


def test_migrate_region_ids_untouched_when_ids_already_present() -> None:
    # An already-migrated document is left alone.
    doc = {
        "regions": [{"name": "Renamed Later", "id": "kattegat"}],
        "datasets": [{"id": "x", "provider": "poi", "name": "A", "region_id": "kattegat"}],
        "notices": {},
    }
    assert migrate(doc) == doc


def test_migrate_region_ids_first_wins_on_a_duplicate_name() -> None:
    # Two regions sharing a name: only the first's derived id is a rewrite target for a
    # dataset's old `region_id`. The old check refused such a config, so the choice is
    # arbitrary.
    out = migrate(
        {
            "regions": [{"name": "Dup"}, {"name": "Dup", "min_lon": -2.0}],
            "datasets": [{"id": "x", "provider": "poi", "name": "A", "region_id": "Dup"}],
        }
    )
    ids = [r["id"] for r in out["regions"]]
    assert ids == ["dup", "dup-2"]
    assert out["datasets"][0]["region_id"] == "dup"


def test_an_old_config_with_name_only_regions_loads_and_gets_stable_ids(
    tmp_path: Path,
) -> None:
    """An old config.json must load with working dataset->region references, not fail
    validation (Region.id is required) or lose the reference."""
    path = write_config(
        tmp_path,
        {
            "regions": [{"name": "Solent", "country": "GB"}, {"name": "Denmark", "country": "DK"}],
            "datasets": [
                {"id": "solent-poi", "provider": "poi", "name": "P", "region_id": "Solent"},
                {"id": "dk-sat", "provider": "satellite", "name": "S", "region_id": "Denmark"},
            ],
        },
    )
    config = ConfigStore(path).get()
    by_name = {r.name: r.id for r in config.regions}
    assert by_name == {"Solent": "solent", "Denmark": "denmark"}
    # (an old config also gains the default notices dataset — test_notices_dataset.py)
    datasets = {d.id: d.region_id for d in config.datasets if d.provider != "notices"}
    assert datasets == {"solent-poi": "solent", "dk-sat": "denmark"}


def test_the_migrated_region_id_round_trips_through_a_patch(tmp_path: Path) -> None:
    path = write_config(
        tmp_path,
        {
            "regions": [{"name": "Kattegat", "min_lon": 10.0, "min_lat": 55.0, "max_lon": 12.5, "max_lat": 57.5}],
            "datasets": [{"id": "x", "provider": "poi", "name": "A", "region_id": "Kattegat"}],
        },
    )
    store = ConfigStore(path)
    assert store.get().datasets[0].region_id == "kattegat"
    # A no-op patch still round-trips the whole document; the id must not change on
    # every write.
    store.patch({"poi": {"overpass_url": "https://y"}})
    reopened = ConfigStore(path).get()
    assert reopened.regions[0].id == "kattegat"
    assert reopened.datasets[0].region_id == "kattegat"


def test_without_the_migration_an_old_name_only_region_id_is_rejected(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr("mivnav.config.store.migrate", lambda raw: dict(raw))
    path = write_config(tmp_path, {"regions": [{"name": "Solent"}]})
    with pytest.raises(ConfigError):
        ConfigStore(path)


# -- the retired `osm` feature ----------------------------------------------
#
# Its config slice and its provider id are gone from the model, so both must be stripped
# on load or an old config would stop the server from starting.


def test_an_old_config_with_an_osm_slice_and_dataset_still_loads(tmp_path: Path) -> None:
    path = write_config(
        tmp_path,
        {
            "osm": {"overpass_url": "https://overpass.example", "max_zoom": 12},
            "regions": [{"id": "dk", "name": "Denmark", "country": "DK"}],
            "datasets": [
                {
                    "id": "osm-basemap-denmark-2026",
                    "provider": "osm",
                    "name": "Denmark basemap",
                    "region_id": "dk",
                },
                {"id": "keep", "provider": "poi", "name": "POI", "region_id": "dk"},
            ],
        },
    )
    config = ConfigStore(path).get()
    assert [d.id for d in config.datasets if d.provider != "notices"] == ["keep"]
    assert not hasattr(config, "osm")


def test_migrate_drops_only_the_retired_providers_datasets() -> None:
    out = migrate(
        {
            "datasets": [
                {"id": "a", "provider": "osm"},
                {"id": "b", "provider": "osm_world"},
            ],
            "notices": {},
        }
    )
    assert out["datasets"] == [{"id": "b", "provider": "osm_world"}]


def test_migrate_leaves_a_config_with_no_datasets_alone() -> None:
    assert "datasets" not in migrate({"version": 1, "notices": {}})


def test_dropping_a_retired_dataset_is_pure_and_idempotent() -> None:
    raw = {"datasets": [{"id": "a", "provider": "osm"}], "notices": {}}
    once = migrate(raw)
    assert migrate(once)["datasets"] == []
    assert raw["datasets"] == [{"id": "a", "provider": "osm"}], "migrate must not mutate its input"


def test_a_patch_naming_the_retired_provider_is_rejected_cleanly(tmp_path: Path) -> None:
    """The migration only runs on read, so a PATCH that still names `osm` must get a
    clean config error from validation, not a 500."""
    path = write_config(tmp_path, {})
    store = ConfigStore(path)
    with pytest.raises(ConfigError):
        store.patch({"datasets": [{"id": "a", "provider": "osm", "name": "a"}]})


# -- the retired `schedule: "on-demand"` value ------------------------------
#
# It split into `mode="live-cache"` plus an ordinary schedule. `IngestSchedule` is a
# closed Literal, so an old config.json that says it would not load. This fold lives on
# the model (`mivnav.config.model.fold_legacy_dataset_schedule`), not in `migrate()`, so
# it is tested through a file on disk, a PATCH and a PUT body.

ON_DEMAND_CONFIG = {
    "regions": [{"id": "dk", "name": "Denmark", "country": "DK"}],
    "datasets": [
        {
            "id": "weather-live",
            "provider": "weather",
            "name": "Live weather",
            "schedule": "on-demand",
            "params": {"domains": ["dwd_icon_eu"]},
        },
        {
            "id": "osm-live",
            "provider": "osm_world",
            "name": "Live basemap",
            "schedule": "on-demand",
            "params": {},
        },
        {
            "id": "poi-dk",
            "provider": "poi",
            "name": "POI",
            "region_id": "dk",
            "schedule": "ttl",
            "ttl_s": 3600,
        },
    ],
}


def test_a_boats_config_with_on_demand_datasets_still_loads(tmp_path: Path) -> None:
    """An existing config.json must still load."""
    config = ConfigStore(write_config(tmp_path, ON_DEMAND_CONFIG)).get()
    by_id = {d.id: d for d in config.datasets}
    assert [d.id for d in config.datasets if d.provider != "notices"] == [
        "weather-live", "osm-live", "poi-dk"
    ]
    for live in ("weather-live", "osm-live"):
        assert by_id[live].mode == "live-cache"
        # The schedule falls back to the default; the old value said nothing about a
        # cadence.
        assert by_id[live].schedule == "manual"
        assert by_id[live].ttl_s is None
    # An ordinary bake is untouched by any of this.
    assert by_id["poi-dk"].mode == "bake"
    assert by_id["poi-dk"].schedule == "ttl"
    assert by_id["poi-dk"].ttl_s == 3600


def test_the_on_demand_uniqueness_rule_survived_the_split(tmp_path: Path) -> None:
    """Two live caches for one provider refuse to validate."""
    path = write_config(
        tmp_path,
        {
            "datasets": [
                {"id": "a", "provider": "weather", "name": "a", "schedule": "on-demand"},
                {"id": "b", "provider": "weather", "name": "b", "mode": "live-cache"},
            ]
        },
    )
    with pytest.raises(ConfigError):
        ConfigStore(path).get()


def test_an_old_client_can_still_patch_an_on_demand_dataset(tmp_path: Path) -> None:
    """Why this fold is on the model and not in `migrate()`: an older frontend, cached
    by its service worker, may still PATCH the old spelling, and `migrate()` never sees
    a patch."""
    store = ConfigStore(write_config(tmp_path, {}))
    config = store.patch(
        {
            "datasets": [
                {
                    "id": "wx",
                    "provider": "weather",
                    "name": "Live weather",
                    "schedule": "on-demand",
                }
            ]
        }
    )
    assert config.datasets[0].mode == "live-cache"
    assert config.datasets[0].schedule == "manual"


def test_an_explicit_mode_beats_the_legacy_schedule() -> None:
    """A half-migrated document keeps the value in the new vocabulary."""
    from mivnav.config.model import DatasetConfig

    ds = DatasetConfig.model_validate(
        {
            "id": "wx",
            "provider": "weather",
            "name": "wx",
            "schedule": "on-demand",
            "mode": "bake",
        }
    )
    assert ds.mode == "bake"
    assert ds.schedule == "manual"


def test_folding_the_legacy_schedule_is_pure_and_idempotent() -> None:
    from mivnav.config.model import fold_legacy_dataset_schedule

    raw = {"id": "wx", "provider": "weather", "name": "wx", "schedule": "on-demand"}
    once = fold_legacy_dataset_schedule(raw)
    assert raw["schedule"] == "on-demand", "the fold must not mutate its input"
    assert once == fold_legacy_dataset_schedule(once)


def test_notices_on_the_old_30_min_default_move_to_6_h_once() -> None:
    def doc(ttl: float, provider: str = "notices") -> dict:
        return {"id": f"{provider}-{ttl}", "provider": provider, "ttl_s": ttl}

    raw = {"datasets": [doc(1800.0), doc(3600.0), doc(1800.0, "poi")]}
    out = run_once(raw)
    assert [d["ttl_s"] for d in out["datasets"]] == [21600.0, 3600.0, 1800.0]
    # set back to 30 min afterwards: that is a choice, and sticks
    again = {**out, "datasets": [doc(1800.0)]}
    assert run_once(again) == again


SOLENT_BOX = {"min_lon": -1.65, "min_lat": 50.68, "max_lon": -1.05, "max_lat": 50.82}
#: As old versions stored it: the flat fields beside the box.
OLD_SOLENT = {"id": "solent", "name": "Solent", "country": None, **SOLENT_BOX, "bboxes": [SOLENT_BOX]}


def test_the_old_default_region_is_dropped_once() -> None:
    dk = {"id": "dk", "name": "Denmark", "country": "DK", **SOLENT_BOX, "bboxes": []}
    out = run_once({"regions": [OLD_SOLENT, dk]})
    assert out["regions"] == [dk]
    # made again by hand: it stays
    again = {**out, "regions": [OLD_SOLENT]}
    assert run_once(again) == again


@pytest.mark.parametrize(
    "raw",
    [
        {"regions": [OLD_SOLENT], "datasets": [{"id": "a", "region_id": "solent"}]},
        {"regions": [{**OLD_SOLENT, "bboxes": [{**SOLENT_BOX, "max_lon": 0.0}]}]},
    ],
    ids=["used", "redrawn"],
)
def test_a_solent_region_somebody_uses_is_kept(raw: dict) -> None:
    assert run_once(raw)["regions"] == raw["regions"]


def test_a_config_with_only_the_old_default_region_loads_with_none(tmp_path: Path) -> None:
    path = write_config(tmp_path, {"regions": [OLD_SOLENT]})
    assert ConfigStore(path).get().regions == ()
