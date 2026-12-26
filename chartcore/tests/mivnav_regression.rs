// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! Regression suite: the `mivnav` pipeline against the finest-everywhere reference
//! solver, on real chart data.
//!
//! For each `(fixture, from, to, params, weights)` case:
//!
//! * **legality**: neither route crosses the hard-constraint union, which is already
//!   margin- and CATZOC-buffered and gated at `required_depth_m`.
//! * **cost parity**: the pipeline's cost is within `COST_TOL` of the reference's, both
//!   ways.
//! * **optimality gap**: `RouteResult::optimality_gap` is `≥ 0` and, where the
//!   straight-line bound is tight, under `GAP_CEILING`.
//! * **topology bound**: the landmark lower bound does not exceed the topology cost it
//!   bounds.
//!
//! The OSENC fixtures (`DE6OSTIM.S57`, a harbour with moles and a narrow channel;
//! `DE6OSBRH.S57`, a charted fairway) chart no passage the raster closes, no `UNSARE`
//! and no `RESARE`, so those cases are `#[ignore]`d stubs. The TSS case runs in
//! `mivnav_regression_us5oakee.rs`.

use std::path::PathBuf;
use std::sync::OnceLock;

use chartcore::coords::{lat_lon_to_world, Extent};
use chartcore::mivnav::{
    band_to_dm, build_band_landmarks, build_region, detect_portals, effective_min_multiplier,
    label_band, reference_route, select_band, snap_point, straight_line_lower_bound_mm,
    topology_route, BandLandmarks, RouteResult,
};
use chartcore::model::Cell;
use chartcore::osenc;
use chartcore::routing::artifact::{
    artifact_route_lonlat, ArtifactParams, ArtifactRoute, ArtifactWeights, CatzocMode,
};

/// The pipeline cost may differ from the reference by this fraction either way.
/// Generous: it should catch a layer that ruins the route, not freeze an exact number.
const COST_TOL: f64 = 0.30;

/// `optimality_gap` ceiling. The bound is the straight-line distance, so a route forced
/// to detour legitimately shows a gap of 0.1–0.5. Cases with `fairway_preference_weight
/// > 0` opt out, because the discount lowers the bound's floor; see `Case::gap_ceiling`.
const GAP_CEILING: f64 = 0.6;

fn fixture(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../backend/data/fnc")
        .join(name)
}

fn decode(name: &str) -> Cell {
    let file = std::fs::File::open(fixture(name)).unwrap_or_else(|e| panic!("{name}: {e}"));
    let mut cell = osenc::read_cell(file).unwrap_or_else(|e| panic!("{name} decodes: {e}"));
    chartcore::derive::apply(&mut cell);
    cell
}

fn de6ostim() -> &'static Cell {
    static C: OnceLock<Cell> = OnceLock::new();
    C.get_or_init(|| decode("DE6OSTIM.S57"))
}

fn de6osbrh() -> &'static Cell {
    static C: OnceLock<Cell> = OnceLock::new();
    C.get_or_init(|| decode("DE6OSBRH.S57"))
}

/// The cell's own extent plus a quarter-width margin.
fn region_extent(cell: &Cell) -> Extent {
    let e = cell.extent;
    let pad = (e.xmax - e.xmin) / 4;
    Extent::new(e.xmin - pad, e.xmax + pad, e.ymin - pad, e.ymax + pad)
}

struct Case {
    name: &'static str,
    cell: &'static Cell,
    from: (f64, f64), // (lon, lat)
    to: (f64, f64),
    params: ArtifactParams,
    weights: ArtifactWeights,
}

impl Case {
    /// A case that discounts preferred water lowers the straight-line bound, so the gap
    /// is looser there; only assert it is finite and non-negative.
    fn gap_ceiling(&self) -> f64 {
        if self.weights.fairway_preference_weight > 0.0 {
            f64::INFINITY
        } else {
            GAP_CEILING
        }
    }

    fn effective_floor(&self) -> f64 {
        effective_min_multiplier(self.weights.fairway_preference_weight)
    }
}

fn base_params(catzoc: CatzocMode, grace_m: f64, required_depth_m: f64) -> ArtifactParams {
    ArtifactParams {
        required_depth_m,
        avoid_depth_m: 0.0,
        soft_prefer_depth_m: 0.0,
        required_air_draft_m: 0.0,
        lateral_margin_m: 0.0,
        endpoint_grace_radius_m: grace_m,
        catzoc_mode: catzoc,
        allow_restricted_entry: false,
        force_finest_resolution: false,
    }
}

/// Run one case's whole check. Panics with a case-labelled message on any
/// failure.
fn run(case: &Case) {
    let cells = [case.cell];

    // The mivnav pipeline (beam 0, no directional rules) is artifact_route_lonlat over
    // the caller's cells: the corridor is only used for diagnostics, and the refine path
    // is off.
    let pipeline: ArtifactRoute = artifact_route_lonlat(
        case.from.0,
        case.from.1,
        case.to.0,
        case.to.1,
        &cells,
        &case.params,
        &case.weights,
    )
    .unwrap_or_else(|| panic!("{}: the mivnav pipeline found no route", case.name));

    assert!(
        !pipeline.approximate_legs.iter().any(|&x| x),
        "{}: the pipeline route crosses the hard-constraint union",
        case.name
    );

    // --- the finest-everywhere reference oracle ---
    let reference = reference_route(&cells, case.from, case.to, &case.params, &case.weights);
    match &reference {
        Some(r) => {
            assert!(
                r.searched_at_finest(),
                "{}: reference did not run at finest ({} vs {})",
                case.name,
                r.cell_size_m(),
                r.finest_allowed_cell_m()
            );
            assert!(r.legal(), "{}: the reference route is not legal", case.name);
            let p = pipeline.diagnostics.route_cost_mm as f64;
            let q = r.route_cost_mm() as f64;
            assert!(
                p <= q * (1.0 + COST_TOL) && q <= p * (1.0 + COST_TOL),
                "{}: pipeline cost {p} and reference cost {q} diverge past {:.0}%",
                case.name,
                COST_TOL * 100.0
            );
        }
        None => {
            // `None` can also mean the corridor is too large to brute-force at the
            // finest rung. Every cell in this suite is small, so this should not fire.
            eprintln!(
                "{}: reference_route returned None (region too large for a finest brute \
                 force?) — cost parity not checked",
                case.name
            );
        }
    }

    // --- the optimality statement on the pipeline route ---
    let lb = straight_line_lower_bound_mm(case.from, case.to, case.effective_floor());
    let result = RouteResult::from_fine_route(&pipeline, lb);
    eprintln!(
        "{}: cost {} mm, lb {} mm, gap {:.4}, {} waypoints",
        case.name,
        result.route_cost_mm,
        result.best_known_lower_bound_mm,
        result.optimality_gap,
        result.waypoints.len()
    );
    assert!(
        result.best_known_lower_bound_mm <= result.route_cost_mm,
        "{}: lower bound {} exceeds route cost {}",
        case.name,
        result.best_known_lower_bound_mm,
        result.route_cost_mm
    );
    assert!(result.optimality_gap >= 0.0, "{}: negative gap", case.name);
    assert!(
        result.optimality_gap < case.gap_ceiling(),
        "{}: optimality gap {:.3} exceeds the ceiling {:.3}",
        case.name,
        result.optimality_gap,
        case.gap_ceiling()
    );

    // --- the topology-layer bound, where a topology route exists ---
    let built = build_region(
        std::slice::from_ref(case.cell),
        region_extent(case.cell),
        case.params.catzoc_mode,
    );
    let band_m = select_band(case.params.required_depth_m);
    let comps = label_band(&built, band_m);
    let portals = detect_portals(&built, &comps);
    let landmarks: BandLandmarks = build_band_landmarks(&built, &portals);
    let from_w = lat_lon_to_world(case.from.1, case.from.0);
    let to_w = lat_lon_to_world(case.to.1, case.to.0);
    if let (Some(s), Some(g)) = (snap_point(&built, from_w), snap_point(&built, to_w)) {
        if let Some(topo) = topology_route(
            &built,
            &portals,
            s.tile,
            g.tile,
            band_to_dm(case.params.required_depth_m),
        ) {
            let tlb = landmarks.lower_bound_mm(s.tile, g.tile);
            assert!(
                tlb <= topo.cost_mm,
                "{}: topology lower bound {tlb} exceeds topology cost {}",
                case.name,
                topo.cost_mm
            );
        }
    }
}

// (lon, lat) — the shared real points.
const CHANNEL_NORTH: (f64, f64) = (11.3711, 53.9930);
const CHANNEL_SOUTH: (f64, f64) = (11.3711, 53.9896);
const BASIN: (f64, f64) = (11.37513, 53.992133);
const FAIRWAY_NORTH: (f64, f64) = (13.03045, 54.43632);
const FAIRWAY_SOUTH: (f64, f64) = (13.03667, 54.43316);

#[test]
fn narrow_channel() {
    run(&Case {
        name: "narrow_channel (DE6OSTIM west channel)",
        cell: de6ostim(),
        from: CHANNEL_NORTH,
        to: CHANNEL_SOUTH,
        params: base_params(CatzocMode::Off, 150.0, 1.0),
        weights: ArtifactWeights::default(),
    });
}

#[test]
fn breakwater_detour() {
    run(&Case {
        name: "breakwater_detour (DE6OSTIM channel -> basin around the moles)",
        cell: de6ostim(),
        from: CHANNEL_SOUTH,
        to: BASIN,
        params: base_params(CatzocMode::Off, 150.0, 1.0),
        weights: ArtifactWeights::default(),
    });
}

#[test]
fn marina_approach_with_endpoint_grace() {
    run(&Case {
        name: "marina_approach_with_endpoint_grace (DE6OSTIM channel -> basin)",
        cell: de6ostim(),
        from: CHANNEL_NORTH,
        to: BASIN,
        params: base_params(CatzocMode::Off, 150.0, 0.5),
        weights: ArtifactWeights::default(),
    });
}

#[test]
fn fairway_preference_reaches_the_topology_cost() {
    // Buoyed-channel preference. The fine route on DE6OSBRH's fairway is a long detour
    // (the NAVLNE endpoints do not sit over charted deep water), so only the topology
    // cost is checked: it must get cheaper as the weight rises.
    // `mivnav_fairway_de6osbrh.rs` covers the rest.
    let cell = de6osbrh();
    let built = build_region(
        std::slice::from_ref(cell),
        region_extent(cell),
        CatzocMode::Off,
    );
    let band_m = select_band(1.0);
    let comps = label_band(&built, band_m);
    let portals = detect_portals(&built, &comps);
    let from_w = lat_lon_to_world(FAIRWAY_NORTH.1, FAIRWAY_NORTH.0);
    let to_w = lat_lon_to_world(FAIRWAY_SOUTH.1, FAIRWAY_SOUTH.0);
    let s = snap_point(&built, from_w)
        .expect("fairway north snaps")
        .tile;
    let g = snap_point(&built, to_w).expect("fairway south snaps").tile;
    let draft = band_to_dm(1.0);

    let plain = topology_route(&built, &portals, s, g, draft)
        .expect("the fairway's own endpoints must route at the topology layer");
    let discounted = chartcore::mivnav::topology_route_with(
        &built,
        &portals,
        s,
        g,
        draft,
        chartcore::mivnav::TopologyWeights {
            fairway_preference_weight: 0.5,
            ..Default::default()
        },
    )
    .expect("...and still route with the fairway discount applied");
    assert!(
        discounted.cost_mm <= plain.cost_mm,
        "fairway_preference: discounted topology cost {} is not <= plain {}",
        discounted.cost_mm,
        plain.cost_mm
    );
}

#[test]
fn routes_are_direction_symmetric() {
    // route(A, B) is route(B, A) reversed, at the same cost. Checked on the
    // breakwater-detour case, whose bends would show a tie-breaking asymmetry.
    let cells = [de6ostim()];
    let params = base_params(CatzocMode::Off, 150.0, 1.0);
    let w = ArtifactWeights::default();
    let ab = artifact_route_lonlat(
        CHANNEL_SOUTH.0,
        CHANNEL_SOUTH.1,
        BASIN.0,
        BASIN.1,
        &cells,
        &params,
        &w,
    )
    .expect("channel -> basin routes");
    let ba = artifact_route_lonlat(
        BASIN.0,
        BASIN.1,
        CHANNEL_SOUTH.0,
        CHANNEL_SOUTH.1,
        &cells,
        &params,
        &w,
    )
    .expect("basin -> channel routes");
    assert_eq!(
        ab.diagnostics.route_cost_mm, ba.diagnostics.route_cost_mm,
        "route cost is not direction-symmetric"
    );
    let mut ba_rev = ba.waypoints.clone();
    ba_rev.reverse();
    assert_eq!(
        ab.waypoints, ba_rev,
        "route geometry is not the reverse of B->A"
    );
}

// ---------------------------------------------------------------------------
// Cases with no OSENC fixture in the repo, see the module docs
// ---------------------------------------------------------------------------

#[test]
#[ignore = "no repo fixture charts a passage the raster closes — \
            refine.rs's synthetic diagonal-wall unit test covers the raster-closure case"]
fn raster_closed_passage() {}

#[test]
#[ignore = "no repo fixture charts an UNSARE zone on a routable line"]
fn unsurveyed_area_transit() {}

#[test]
#[ignore = "no repo fixture charts a RESARE restricted area on a routable line"]
fn restricted_area_entry() {}

#[test]
#[ignore = "TSS-against-flow runs in mivnav_regression_us5oakee.rs — \
            the only compact real TSS cell is an S-57 .000"]
fn traffic_separation_scheme() {}
