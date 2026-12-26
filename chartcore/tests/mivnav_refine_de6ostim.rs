// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! Local vector refinement on real chart data (`backend/data/fnc/DE6OSTIM.S57`), at
//! `required_depth_m = 1.0` and `CatzocMode::Off`.
//!
//! The crossing from `CHANNEL_NORTH` into `BASIN` bends around charted moles that are
//! not aligned with the grid:
//!
//! * the straight chord (~281 m) is blocked by hard geometry;
//! * `mivnav::refine::refine_segment` threads the gap between the mole tips in ~358 m;
//! * the grid search `artifact_route_lonlat` also routes it, in ~381 m.
//!
//! So this checks that refinement is never worse than the grid. A gap the raster closes
//! entirely needs a passage narrower than the 2 m cells, which this harbour does not
//! have; `mivnav::refine`'s diagonal-wall unit test covers it.
//!
//! Also covered: demotion ([`mivnav::topology_route_demoting`]) on real portals, and
//! declining on a tight node budget.

use std::path::PathBuf;
use std::sync::OnceLock;

use chartcore::coords::{lat_lon_to_world, worldx_to_lon, worldy_to_lat, Extent, WorldXy};
use chartcore::mivnav::{
    band_to_dm, build_region, detect_portals, label_band, portal_crossing_point,
    refine_demoted_route, refine_segment, region_hazard_rings, segment_clear, select_band,
    snap_point, topology_route, topology_route_demoting, topology_route_graced_demoting, unit_cost,
    RefineParams, TopologyWeights,
};
use chartcore::model::Cell;
use chartcore::osenc;
use chartcore::routing::artifact::{
    artifact_route_lonlat, build_constraints, ArtifactParams, ArtifactWeights, CatzocMode,
    ConstraintParams,
};

fn fixture_path() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../backend/data/fnc/DE6OSTIM.S57")
}

fn cell() -> &'static Cell {
    static CELL: OnceLock<Cell> = OnceLock::new();
    CELL.get_or_init(|| {
        let file = std::fs::File::open(fixture_path()).expect("DE6OSTIM fixture reads");
        let mut cell = osenc::read_cell(file).expect("DE6OSTIM fixture decodes");
        chartcore::derive::apply(&mut cell);
        cell
    })
}

fn region_extent() -> Extent {
    let e = cell().extent;
    let pad = (e.xmax - e.xmin) / 4;
    Extent::new(e.xmin - pad, e.xmax + pad, e.ymin - pad, e.ymax + pad)
}

const CHANNEL_NORTH: (f64, f64) = (11.3711, 53.9930);
const CHANNEL_SOUTH: (f64, f64) = (11.3711, 53.9896);
const BASIN: (f64, f64) = (11.37513, 53.992133);
const REQUIRED_DEPTH_M: f64 = 1.0;

/// Great-circle distance in metres between two world points;
/// `routing::hazards::world_distance_m` is `pub(crate)`.
fn metres(a: WorldXy, b: WorldXy) -> f64 {
    let (lat1, lon1) = (worldy_to_lat(a.y), worldx_to_lon(a.x));
    let (lat2, lon2) = (worldy_to_lat(b.y), worldx_to_lon(b.x));
    let r = 6_371_000.0_f64;
    let (p1, p2) = (lat1.to_radians(), lat2.to_radians());
    let dp = (lat2 - lat1).to_radians();
    let dl = (lon2 - lon1).to_radians();
    let h = (dp / 2.0).sin().powi(2) + p1.cos() * p2.cos() * (dl / 2.0).sin().powi(2);
    2.0 * r * h.sqrt().asin()
}

fn polyline_m(pts: &[WorldXy]) -> f64 {
    pts.windows(2).map(|w| metres(w[0], w[1])).sum()
}

#[test]
fn refine_threads_a_real_mole_blocked_crossing_at_least_as_well_as_the_grid_search() {
    let rings = region_hazard_rings(&[cell().clone()], CatzocMode::Off);
    assert!(
        rings.len() >= 10,
        "this cell's real moles/land must yield a real hard-hazard ring set, got {}",
        rings.len()
    );

    let from = lat_lon_to_world(CHANNEL_NORTH.1, CHANNEL_NORTH.0);
    let to = lat_lon_to_world(BASIN.1, BASIN.0);
    let straight_m = metres(from, to);

    // The straight line is blocked by charted hard geometry.
    assert!(
        !segment_clear(from, to, &rings),
        "the CHANNEL_NORTH->BASIN chord must be blocked by a real charted mole"
    );

    // The vector solver threads the real gap.
    let path = refine_segment(
        from,
        to,
        &rings,
        &chartcore::mivnav::unit_cost,
        RefineParams::DEFAULT,
    )
    .expect("refine must find the real navigable route around the moles");
    assert_eq!(path.first(), Some(&from));
    assert_eq!(path.last(), Some(&to));
    assert!(
        path.len() >= 3,
        "a mole-avoiding route needs at least one intermediate waypoint, got {path:?}"
    );

    // Every leg is clear of every hazard ring.
    for w in path.windows(2) {
        assert!(
            segment_clear(w[0], w[1], &rings),
            "refined leg {:?}->{:?} crosses a real hazard ring",
            w[0],
            w[1]
        );
    }

    let refined_m = polyline_m(&path);
    // A tight detour: measured ~1.27x, with generous headroom.
    assert!(
        refined_m < 1.6 * straight_m,
        "refined route {refined_m:.0} m is not a tight detour off the {straight_m:.0} m \
         straight-line lower bound"
    );

    // The grid fine search on the same pair also routes the passage with exact legs.
    let params = ArtifactParams {
        required_depth_m: REQUIRED_DEPTH_M,
        avoid_depth_m: 0.0,
        soft_prefer_depth_m: 0.0,
        required_air_draft_m: 0.0,
        lateral_margin_m: 0.0,
        endpoint_grace_radius_m: 150.0,
        catzoc_mode: CatzocMode::Off,
        allow_restricted_entry: false,
        force_finest_resolution: false,
    };
    let fine = artifact_route_lonlat(
        CHANNEL_NORTH.0,
        CHANNEL_NORTH.1,
        BASIN.0,
        BASIN.1,
        &[cell()],
        &params,
        &ArtifactWeights::default(),
    )
    .expect("the fine search still finds a legal route, just a longer one");
    assert!(
        fine.approximate_legs.iter().all(|&a| !a),
        "the fine search's own answer must be exact for this comparison to mean anything"
    );
    // Refinement must not be worse than the grid search; here it is modestly better
    // (~358 m vs ~381 m). A small slack absorbs the difference between the two distance
    // measures.
    assert!(
        refined_m <= fine.distance_m * 1.02,
        "vector refinement ({refined_m:.0} m) must not be worse than the grid search \
         ({:.0} m) on this passage",
        fine.distance_m
    );
}

#[test]
fn a_tight_node_budget_declines_and_leaves_the_route_untouched() {
    // When the window holds more corners than the budget, refinement declines rather
    // than solving a truncated graph.
    let rings = region_hazard_rings(&[cell().clone()], CatzocMode::Off);
    let from = lat_lon_to_world(CHANNEL_NORTH.1, CHANNEL_NORTH.0);
    let to = lat_lon_to_world(BASIN.1, BASIN.0);
    let tight = RefineParams {
        max_nodes: 24,
        window_pad_m: 400.0,
    };
    assert!(
        refine_segment(from, to, &rings, &chartcore::mivnav::unit_cost, tight).is_none(),
        "a budget far below this harbour's ~290 in-window corners must decline"
    );
}

#[test]
fn beam_demotion_flags_real_portals_without_moving_the_route() {
    // A beam threshold above every crossing's measured width demotes them all, and the
    // route is the same as without it.
    let built = build_region(&[cell().clone()], region_extent(), CatzocMode::Off);
    let band_m = select_band(REQUIRED_DEPTH_M);
    let comps = label_band(&built, band_m);
    let portals = detect_portals(&built, &comps);
    assert!(!portals.is_empty());

    let start = snap_point(&built, lat_lon_to_world(CHANNEL_NORTH.1, CHANNEL_NORTH.0)).unwrap();
    let goal = snap_point(&built, lat_lon_to_world(CHANNEL_SOUTH.1, CHANNEL_SOUTH.0)).unwrap();
    let draft_dm = band_to_dm(REQUIRED_DEPTH_M);

    let plain = topology_route(&built, &portals, start.tile, goal.tile, draft_dm)
        .expect("the real west channel connects these two points");
    assert!(plain.demoted_portals.is_empty());
    assert!(!plain.hops.is_empty());

    let demoted = topology_route_demoting(
        &built,
        &portals,
        start.tile,
        goal.tile,
        draft_dm,
        u16::MAX,
        None,
        TopologyWeights::default(),
    )
    .expect("demotion must never turn a route into no route");

    // The route itself is unchanged — demote, never reject.
    assert_eq!(demoted.hops, plain.hops);
    assert_eq!(demoted.cost_mm, plain.cost_mm);
    // ...and every crossed portal is now flagged for refinement.
    assert_eq!(
        demoted.demoted_portals,
        demoted.hops.iter().map(|h| h.portal).collect::<Vec<_>>()
    );
    // Each flagged portal really is below the (absurd) beam.
    for id in &demoted.demoted_portals {
        let p = portals.iter().find(|p| p.id == *id).unwrap();
        assert!(p.min_horizontal_width_dm < u16::MAX);
    }
}

/// End to end: a demoted crossing on the CHANNEL_SOUTH -> BASIN passage goes through
/// `refine_demoted_route`, which refines it against the charted hazards, re-verifies the
/// splice against the draft-aware hard-constraint set, and returns a shorter route (~405
/// m grid, ~399 m refined).
///
/// CHANNEL_NORTH -> BASIN would not do: both points fall in the same tile, so there is
/// no hop to demote.
#[test]
fn refine_demoted_route_consumes_a_real_demoted_crossing_and_moves_the_route() {
    let catzoc = CatzocMode::Off;
    let built = build_region(&[cell().clone()], region_extent(), catzoc);
    let band_m = select_band(REQUIRED_DEPTH_M);
    let comps = label_band(&built, band_m);
    let portals = detect_portals(&built, &comps);
    let draft_dm = band_to_dm(REQUIRED_DEPTH_M);

    let from_w = lat_lon_to_world(CHANNEL_SOUTH.1, CHANNEL_SOUTH.0);
    let to_w = lat_lon_to_world(BASIN.1, BASIN.0);

    // A beam above every crossing width in this harbour, so the whole BASIN approach
    // demotes.
    let (topo, _s, _g) = topology_route_graced_demoting(
        &built,
        &portals,
        from_w,
        to_w,
        draft_dm,
        150.0,
        u16::MAX,
        None,
        TopologyWeights::default(),
    )
    .expect("the topology layer reaches BASIN around the moles");
    assert!(
        !topo.demoted_portals.is_empty(),
        "the BASIN approach must cross at least one marginal-width portal"
    );
    // Every demoted portal resolves to a real seam point.
    for id in &topo.demoted_portals {
        let p = portals.iter().find(|p| p.id == *id).unwrap();
        assert!(portal_crossing_point(&built, p).is_some());
    }

    // The grid fine search's own answer for the same pair.
    let params = ArtifactParams {
        required_depth_m: REQUIRED_DEPTH_M,
        avoid_depth_m: 0.0,
        soft_prefer_depth_m: 0.0,
        required_air_draft_m: 0.0,
        lateral_margin_m: 0.0,
        endpoint_grace_radius_m: 150.0,
        catzoc_mode: catzoc,
        allow_restricted_entry: false,
        force_finest_resolution: false,
    };
    let fine = artifact_route_lonlat(
        CHANNEL_SOUTH.0,
        CHANNEL_SOUTH.1,
        BASIN.0,
        BASIN.1,
        &[cell()],
        &params,
        &ArtifactWeights::default(),
    )
    .expect("the fine search finds the mole-bending route");
    let fine_world: Vec<WorldXy> = fine
        .waypoints
        .iter()
        .map(|&(lon, lat)| lat_lon_to_world(lat, lon))
        .collect();

    let refine_rings = region_hazard_rings(&[cell().clone()], catzoc);
    let verify = build_constraints(
        &[cell()],
        &ConstraintParams {
            required_depth_m: REQUIRED_DEPTH_M,
            avoid_depth_m: 0.0,
            soft_prefer_depth_m: 0.0,
            required_air_draft_m: 0.0,
            lateral_margin_m: 0.0,
            catzoc_mode: catzoc,
            allow_restricted_entry: false,
            build_charted_depth: false,
            split_depth_band: false,
        },
    );

    let refined = refine_demoted_route(
        &fine_world,
        &built,
        &portals,
        &topo.demoted_portals,
        &refine_rings,
        &verify.hard,
        &unit_cost,
        RefineParams::DEFAULT,
    )
    .expect("at least one demoted crossing on this real passage must refine");

    // The route changed...
    assert_ne!(
        refined.waypoints, fine_world,
        "the splice must move the route"
    );
    assert!(!refined.refined_portals.is_empty());
    for id in &refined.refined_portals {
        assert!(topo.demoted_portals.contains(id));
    }
    // ...it starts and ends where the fine route did...
    assert_eq!(refined.waypoints.first(), fine_world.first());
    assert_eq!(refined.waypoints.last(), fine_world.last());
    // ...every leg clears the real charted hard geometry, draft-aware...
    for w in refined.waypoints.windows(2) {
        assert!(
            segment_clear(w[0], w[1], &verify.hard),
            "refined leg {:?}->{:?} crosses a draft-aware hard constraint",
            w[0],
            w[1]
        );
    }
    // ...and it is not longer than the grid route it refines.
    assert!(
        refined.distance_m <= fine.distance_m * 1.02,
        "refined {:.0} m must not exceed the grid route {:.0} m",
        refined.distance_m,
        fine.distance_m
    );
}
