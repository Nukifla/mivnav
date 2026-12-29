# SPDX-License-Identifier: GPL-2.0-only
"""The routing feature's settings, ``Config.routing``: vessel dimensions, safety
margins and the soft preferences for ``POST /routing/plan`` (:mod:`.routes`). A leaf
module: the kernel's ``Config`` imports it.

Read live on every request: a change takes effect on the next one with nothing to
rebuild.
"""

from __future__ import annotations

from typing import Literal

from pydantic import Field, model_validator

from mivnav.config.base import Frozen


MOST_WINDS = 60
MOST_ANGLES = 181
#: Faster is a table in another unit, or no polar.
MOST_KN = 60.0


class Polar(Frozen):
    """How fast the boat sails; read from a file by :mod:`.polar`."""

    name: str = Field(min_length=1, max_length=80)
    #: True wind, knots.
    winds_kn: list[float] = Field(min_length=2, max_length=MOST_WINDS)
    #: Degrees off the bow, from 0 to 180.
    angles: list[float] = Field(min_length=3, max_length=MOST_ANGLES)
    #: Through the water, by wind and angle.
    speeds_kn: list[list[float]]

    @model_validator(mode="after")
    def _whole(self) -> Polar:
        def up(v: list[float]) -> bool:
            return all(a < b for a, b in zip(v, v[1:]))

        if not (up(self.winds_kn) and 0 < self.winds_kn[0] and self.winds_kn[-1] <= 150):
            raise ValueError("winds must rise from above 0")
        if not (up(self.angles) and self.angles[0] == 0 and self.angles[-1] == 180):
            raise ValueError("angles must rise from 0 to 180")
        if len(self.speeds_kn) != len(self.winds_kn) or any(
            len(row) != len(self.angles) for row in self.speeds_kn
        ):
            raise ValueError("a speed for every wind and angle")
        if not all(0 <= v <= MOST_KN for row in self.speeds_kn for v in row):
            raise ValueError(f"speeds must be from 0 to {MOST_KN:.0f} kn")
        return self


class RoutingConfig(Frozen):
    """Vessel dimensions and safety thresholds (never crossed at any weight), then
    soft preferences (weights, `0` = off) for the fine search
    (`chartcore::routing::artifact`), then the `.mivnav` engine's own knobs. All of
    them reach chartcore through `routes._artifact_leg_kwargs`.
    """

    #: Which router answers `/routing/plan`. ``"mivnav"``: the standard one
    #: (grid search guided by the `.mivnav` graph). ``"mesh"``: the search on
    #: a precomputed triangle mesh of the charts (:mod:`.mesh_plan`), which
    #: hands over to the standard one whenever it cannot answer. Not named
    #: ``algorithm``: that retired key is dropped on load.
    engine: Literal["mivnav", "mesh"] = "mivnav"

    #: Metres. Used only when a `/routing/plan` request omits `draft_m` and SignalK
    #: reports no draft (`boat.draft_from_signalk`). A conservative placeholder, not
    #: a real boat's draft.
    default_draft_m: float = Field(default=2.0, gt=0)
    #: Metres added to draft to get the depth the route must not go below.
    #: The skipper's to set: nothing is added unless they ask for it.
    under_keel_margin_m: float = Field(default=0.0, ge=0)
    #: Metres. The shallowest charted depth a route may use, whatever the
    #: draft and margin say (but never less than the draft). ``0``: draft and
    #: margin. Set once for the boat, not per route: the map is prepared for it
    #: ahead of any route (:mod:`.ready`).
    safety_depth_m: float = Field(default=0.0, ge=0, le=50)
    #: Metres. Hard clearance grown onto every hard hazard (land, too shallow,
    #: obstructions) for the fine search.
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

    #: Metres, mast height above the waterline. A `BRIDGE`/`CBLOHD` the boat cannot
    #: clear is a hard block (an openable bridge is flagged check manually instead).
    #: `0` = off: no clearance check at all — there is no safe universal default, a
    #: wrong guess either blocks for nothing or falsely clears a bridge.
    air_draft_m: float = Field(default=0.0, ge=0)

    #: Routes by the wind forecast (:mod:`.sailing`; the mesh router only).
    #: Knots under engine, and the engine is used where the sails would make
    #: less than ``sail_engine_below_kn`` towards the goal.
    sail_engine_kn: float = Field(default=6.0, gt=0, le=40)
    sail_engine_below_kn: float = Field(default=3.0, ge=0, le=20)
    #: Seconds lost by a tack or a gybe.
    sail_tack_s: float = Field(default=60.0, ge=0, le=1800)
    #: What ways are chosen by: how many hours one under engine counts, and
    #: how many minutes a start of it does.
    sail_engine_hour: float = Field(default=1.5, ge=1, le=10)
    sail_engine_start_min: float = Field(default=30.0, ge=0, le=600)
    #: Knots of wind routes stay out of if there is another way: on any course,
    #: and within 60 degrees of the wind. 0: no limit.
    sail_most_wind_kn: float = Field(default=30.0, ge=0, le=100)
    sail_most_wind_beating_kn: float = Field(default=25.0, ge=0, le=100)
    #: The same for gusts, and for waves, metres.
    sail_most_gust_kn: float = Field(default=40.0, ge=0, le=150)
    sail_most_wave_m: float = Field(default=2.5, ge=0, le=20)
    #: How much longer a way may be to go through less rough water
    #: (`sailing.COMFORT`).
    sail_comfort: Literal["fast", "balanced", "comfortable"] = "balanced"
    #: The boat's own speeds under sail; none: `polar.STANDARD`.
    sail_polar: Polar | None = None
    #: Per cent of the polar's speeds this boat makes.
    sail_speed_pct: float = Field(default=100.0, ge=30, le=200)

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

    #: Metres. How far from the requested start and destination the first and last
    #: leg alone may cross unknown water (`UNSARE`, or no chart coverage), never
    #: land, obstructions or too-shallow water. Such a leg comes back check
    #: manually. An endpoint inside a blocking feature is also snapped to the
    #: nearest navigable point within this radius. `0` disables grace.
    artifact_endpoint_grace_radius_m: float = Field(default=150.0, ge=0, le=2000)
    #: How hard hazards are derated by survey quality (`M_QUAL` `CATZOC`): `"full"`
    #: grows each hazard by a horizontal buffer (A1 5 m … D/U 1000 m) and subtracts
    #: a depth allowance from charted depth; `"half"` halves both; `"depth_only"`
    #: skips the buffer; `"off"` does neither. Default `"off"`: on a chart with no
    #: `M_QUAL` `"full"` buffers every hazard by a kilometre, closing most inshore
    #: water. Part of the `.mivnav` file name: a graph built under another mode is
    #: not used. Anything unrecognised reads as `"full"` in chartcore (strictest).
    artifact_catzoc_allowance_mode: Literal["full", "half", "depth_only", "off"] = "off"
    #: Releases, together, entry-restricted areas (`RESTRN=8`), marine farms
    #: (`MARCUL`) and fishing facilities (`FSHFAC`) from hard block to a soft cost.
    #: Entry-prohibited (`RESTRN=7`) stays hard regardless.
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
