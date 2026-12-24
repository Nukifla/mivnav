# SPDX-License-Identifier: GPL-2.0-only
"""The plugin's settings: ``Config.plugins["autorouting"]`` in
``config.json`` — vessel dimensions, safety margins and the soft
preferences for ``POST /routing/plan`` (:mod:`.routes`).

This was the top-level ``routing`` section before autorouting became a
plugin; the host moves that section here on load (``mivnav.config.migrate``'s
``PLUGIN_SECTIONS``). Retired keys are dropped on load (``_DROPS``).

Read live on every request (:func:`autorouting_config`): a change takes
effect on the next request with nothing to rebuild.
"""

from __future__ import annotations

from typing import Any, Literal

from pydantic import Field

from mivnav.config.base import Frozen
from mivnav.plugins import plugin_config

PLUGIN_ID = "autorouting"

#: Keys of this block that no longer exist, dropped on load (the host drops
#: ``beta_enabled`` when it moves the old section; this catches a block
#: written by hand).
_DROPS = (
    "beta_enabled",
    # The engines other than mivnav, removed 2026-11-30.
    "algorithm",
    "routeiq_beam_m",
    "routeiq_air_draft_m",
    "routeiq_min_coast_distance_nm",
    "macro_route_enabled",
    "mivnav_topology_first",
    "mivnav_require_artifact",
)


class RoutingConfig(Frozen):
    """Vessel dimensions and safety thresholds (HARD: never crossed at any
    weight), then soft preferences (weights, `0` = off) for the fine search
    (`chartcore::routing::artifact`), then the `.mivnav` engine's own
    knobs. All of them reach chartcore through
    `routes._artifact_leg_kwargs`."""

    #: Which router answers `/routing/plan`. ``"mivnav"``: the standard one
    #: (grid search guided by the `.mivnav` graph). ``"mesh"``: the search on
    #: a precomputed triangle mesh of the charts (:mod:`.mesh_plan`), which
    #: hands over to the standard one whenever it cannot answer. Not named
    #: ``algorithm``: that retired key is dropped on load (``_DROPS``).
    engine: Literal["mivnav", "mesh"] = "mivnav"

    #: Metres. Used only when a `/routing/plan` request omits `draft_m`
    #: AND SignalK reports no draft (`boat.draft_from_signalk`). A
    #: conservative placeholder, not a real boat's draft.
    default_draft_m: float = Field(default=2.0, gt=0)
    #: Metres added to draft to get the depth the route must not go below.
    #: The skipper's to set: nothing is added unless they ask for it.
    under_keel_margin_m: float = Field(default=0.0, ge=0)
    #: Metres. The shallowest charted depth a route may use, whatever the
    #: draft and margin say (but never less than the draft). ``0``: draft and
    #: margin. Set once for the boat, not per route: the map is prepared for it
    #: ahead of any route (:mod:`.ready`).
    safety_depth_m: float = Field(default=0.0, ge=0, le=50)
    #: Metres. HARD clearance grown onto every hard hazard (land, too
    #: shallow, obstructions) for the fine search.
    lateral_margin_m: float = Field(default=0.0, ge=0)

    #: Metres beyond a hazard's edge over which the shallow-water
    #: preference (below) still pulls toward open water. 0 = off.
    shallow_avoidance_radius_m: float = Field(default=300.0, ge=0)
    #: How strongly the search prefers water further from a hazard, within
    #: `shallow_avoidance_radius_m`. 0 = off.
    shallow_avoidance_weight: float = Field(default=2.0, ge=0, le=5.0)
    #: Soft cost inside TSS-family zones (lanes, separation zones,
    #: roundabouts, precautionary areas) — keep out, cross straight.
    #: Inshore traffic zones are free.
    tss_avoidance_weight: float = Field(default=4.0, ge=0, le=5.0)
    #: Discount inside the "preferred route" family (fairway, recommended
    #: track, navigation line, deep-water route part), one shared weight.
    #: Below 1.0 so a step's cost can never reach zero; near the ceiling it
    #: weakens the search heuristic (more nodes expanded).
    fairway_preference_weight: float = Field(default=0.0, ge=0, le=0.9)
    #: Soft cost over submarine cables/pipelines (anchoring hazard).
    cable_avoidance_weight: float = Field(default=0.0, ge=0, le=5.0)
    #: Soft cost inside anchorage/caution areas and restricted areas whose
    #: RESTRN affects passage (firing ranges are not costed).
    caution_area_avoidance_weight: float = Field(default=2.0, ge=0, le=5.0)
    #: Soft cost inside a low-confidence survey zone (CATZOC C/D/U).
    low_confidence_survey_avoidance_weight: float = Field(default=1.0, ge=0, le=5.0)
    #: Penalty per heading change, scaled by how sharp it is: at 1.0 a 45°
    #: turn costs one extra grid step, a reversal four. Discourages
    #: zigzags, never forbids a needed turn. The mesh router charges any bend
    #: 100 m of pleasant water per unit.
    turn_cost_weight: float = Field(default=2.0, ge=0, le=5.0)

    #: Charted-depth tiers above the hard floor (draft + under-keel
    #: margin): shallower than `avoid_depth_below_m` costs `avoid_depth_weight`
    #: (heavy — taken only when there is no way around); than
    #: `soft_prefer_depth_below_m` costs `soft_prefer_depth_weight` (a light
    #: "prefer deeper"); the rest is free, 6-10 m water at a limit of 6. 0/0 turns a tier off.
    avoid_depth_below_m: float = Field(default=4.0, ge=0)
    avoid_depth_weight: float = Field(default=3.0, ge=0, le=5.0)
    #: See `avoid_depth_below_m`; must be `>= avoid_depth_below_m` to have
    #: any effect.
    soft_prefer_depth_below_m: float = Field(default=6.0, ge=0)
    soft_prefer_depth_weight: float = Field(default=0.8, ge=0, le=5.0)

    #: Metres, mast height above the waterline. A `BRIDGE`/`CBLOHD` the boat
    #: cannot clear is a HARD block (an openable bridge is flagged check
    #: manually instead). `0` = off: no clearance check at all — there is
    #: no safe universal default, a wrong guess either blocks for nothing
    #: or falsely clears a bridge.
    air_draft_m: float = Field(default=0.0, ge=0)

    #: IALA buoyage region a lateral mark's `COLOUR` is read against when
    #: the mark has no `CATLAM` and the cell no `M_NSYS`. Europe is A.
    iala_region: Literal["A", "B"] = "A"
    #: Metres, how far from a lateral/cardinal mark the wrong-side cost
    #: (below) reaches — flat inside, none beyond.
    buoyage_avoidance_radius_m: float = Field(default=40.0, ge=0)
    #: Soft cost for passing a mark on the wrong side: lateral marks by the
    #: channel side their colour says (never derived from travel
    #: direction), cardinal marks on their named quadrant. 0 = off.
    buoyage_avoidance_weight: float = Field(default=2.0, ge=0, le=5.0)

    #: Metres. How far from the requested start and destination the first
    #: and last leg alone may cross UNKNOWN water (`UNSARE`, or no chart
    #: coverage) — never land, obstructions or too-shallow water. Such a
    #: leg comes back check manually. An endpoint inside a blocking feature
    #: is also snapped to the nearest navigable point within this radius
    #: (reported when the move exceeds a grid cell). `0` disables grace.
    artifact_endpoint_grace_radius_m: float = Field(default=150.0, ge=0, le=2000)
    #: How hard hazards are derated by survey quality (`M_QUAL` `CATZOC`):
    #: `"full"` grows each hazard by a horizontal buffer (A1 5 m … D/U
    #: 1000 m) AND subtracts a depth allowance from charted depth; `"half"`
    #: halves both; `"depth_only"` skips the buffer; `"off"` does neither.
    #: Default `"off"` (2026-11-23): on a chart with no `M_QUAL` `"full"`
    #: buffers every hazard by a kilometre, closing most inshore water, and
    #: caps the `.mivnav` build at 256 m tiles. Part of the `.mivnav` file
    #: name — a graph built under another mode is not used. Anything
    #: unrecognised reads as `"full"` in chartcore (strictest).
    artifact_catzoc_allowance_mode: Literal["full", "half", "depth_only", "off"] = "off"
    #: Releases, together, entry-RESTRICTED areas (`RESTRN=8`), marine
    #: farms (`MARCUL`) and fishing facilities (`FSHFAC`) from hard block
    #: to a soft cost. Entry-PROHIBITED (`RESTRN=7`) stays hard regardless.
    artifact_allow_restricted_entry: bool = False
    #: Metres, the vessel's beam. When `> 0`, a portal on the topology
    #: route narrower than this is re-routed locally against the chart's
    #: own hazard geometry, kept only if it re-verifies at the draft. `0`
    #: = off.
    mivnav_beam_m: float = Field(default=0.0, ge=0)
    #: Directional semantics in the topology layer: a crossing against a
    #: charted traffic flow (`TSSLPT`, one-way `DWRTPT`/`RECTRC` with
    #: `ORIENT`) is forbidden, a wrong-side lateral-mark crossing is
    #: soft-penalised.
    mivnav_directional_rules: bool = Field(default=True)
    #: Metres. Longest stretch of the coarse portal-graph corridor one
    #: stitched fine-search leg covers. Longer legs straighten more of the
    #: corridor's tile-granular zigzag but cost more per leg.
    mivnav_leg_m: float = Field(default=15_000.0, gt=0)
    #: Build a chart set's `.mivnav` automatically, in the background, when
    #: it has no current one (after a chart update) and no route has been
    #: asked for in `artifact_auto_build_idle_min` minutes. Same memory
    #: checks as a manual build. After a chart download or update a minute
    #: without routes is enough.
    artifact_auto_build: bool = True
    artifact_auto_build_idle_min: float = Field(default=10.0, ge=1, le=1440)
    #: While a chart set has no current `.mivnav`, use the newest older
    #: edition's as the topology guide (the route is still searched over
    #: the current charts; the response says so).
    artifact_previous_edition_fallback: bool = True


_cache: tuple[Any, RoutingConfig] | None = None


def autorouting_config(config: Any) -> RoutingConfig:
    """The validated settings from a ``Config`` (memoised per block). An
    invalid block (hand edit) falls back to the defaults rather than breaking
    the feature; ``PATCH /config`` rejects one up front (the feature's
    ``guard``)."""
    global _cache
    block = plugin_config(config, PLUGIN_ID)
    if _cache is not None and _cache[0] == block:
        return _cache[1]
    try:
        cfg = RoutingConfig.model_validate(dict(block))
    except ValueError:
        cfg = RoutingConfig()
    _cache = (dict(block), cfg)
    return cfg


def guard_config(new_config: Any) -> str | None:
    try:
        RoutingConfig.model_validate(dict(plugin_config(new_config, PLUGIN_ID)))
    except ValueError as e:
        return f"plugins.{PLUGIN_ID}: {e}"
    return None


def migrate_config(raw: dict[str, Any]) -> dict[str, Any]:
    """Drop the block's retired keys. Pure and idempotent."""
    plugins = raw.get("plugins")
    block = plugins.get(PLUGIN_ID) if isinstance(plugins, dict) else None
    if not isinstance(block, dict) or not any(k in block for k in _DROPS):
        return raw
    block = {k: v for k, v in block.items() if k not in _DROPS}
    return {**raw, "plugins": {**plugins, PLUGIN_ID: block}}
