// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! The traffic separation scheme regression case, on the NOAA ENC cell `US5OAKEE.000`
//! (San Francisco Bay approach: a charted `TSSLPT` lane with an `ORIENT`, plus `BOYLAT`
//! marks). Between Buoy 7 and Buoy 8:
//!
//! * the topology route with directional semantics never crosses a portal against the
//!   charted flow;
//! * the fine route is legal, and its `RouteResult::optimality_gap` is small;
//! * the landmark bound does not exceed the topology cost.

use std::path::PathBuf;
use std::sync::OnceLock;

use chartcore::coords::{lat_lon_to_world, Extent};
use chartcore::mivnav::{
    band_to_dm, bearing_deg, build_band_landmarks, build_directional_semantics, build_region,
    detect_portals, label_band, portal_crossing_point, reference_route, select_band, snap_point,
    straight_line_lower_bound_mm, topology_route, topology_route_graced_demoting, RouteResult,
    TopologyWeights, TransitionRule,
};
use chartcore::model::Cell;
use chartcore::routing::artifact::{
    artifact_route_lonlat, ArtifactParams, ArtifactWeights, CatzocMode,
};
use chartcore::s57::{read_cell, S57OpenOptions};

fn fixture_path() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/US5OAKEE.000")
}

fn cell() -> &'static Cell {
    static CELL: OnceLock<Cell> = OnceLock::new();
    CELL.get_or_init(|| {
        let mut cell =
            read_cell(&fixture_path(), &S57OpenOptions::default()).expect("US5OAKEE decodes");
        chartcore::derive::apply(&mut cell);
        cell
    })
}

fn region_extent() -> Extent {
    let e = cell().extent;
    let pad = (e.xmax - e.xmin) / 4;
    Extent::new(e.xmin - pad, e.xmax + pad, e.ymin - pad, e.ymax + pad)
}

// The two charted aids of `mivnav_directional_us5oakee.rs`.
const BUOY_7: (f64, f64) = (-122.589910, 37.781869);
const BUOY_8: (f64, f64) = (-122.587354, 37.775345);
const REQUIRED_DEPTH_M: f64 = 1.0;

fn params() -> ArtifactParams {
    ArtifactParams {
        required_depth_m: REQUIRED_DEPTH_M,
        avoid_depth_m: 0.0,
        soft_prefer_depth_m: 0.0,
        required_air_draft_m: 0.0,
        lateral_margin_m: 0.0,
        endpoint_grace_radius_m: 150.0,
        catzoc_mode: CatzocMode::Off,
        allow_restricted_entry: false,
        force_finest_resolution: false,
    }
}

#[test]
fn the_tss_passage_is_legal_near_optimal_and_never_against_flow() {
    let built = build_region(
        std::slice::from_ref(cell()),
        region_extent(),
        CatzocMode::Off,
    );
    let band_m = select_band(REQUIRED_DEPTH_M);
    let comps = label_band(&built, band_m);
    let portals = detect_portals(&built, &comps);
    let landmarks = build_band_landmarks(&built, &portals);
    let sem = build_directional_semantics(&[cell().clone()]);
    let draft = band_to_dm(REQUIRED_DEPTH_M);

    let b7 = lat_lon_to_world(BUOY_7.1, BUOY_7.0);
    let b8 = lat_lon_to_world(BUOY_8.1, BUOY_8.0);
    let s = snap_point(&built, b7).expect("Buoy 7 snaps").tile;
    let g = snap_point(&built, b8).expect("Buoy 8 snaps").tile;

    // The topology route with semantics on crosses no portal against the charted flow, in
    // either direction.
    for (name, from, to) in [("7->8", b7, b8), ("8->7", b8, b7)] {
        let (route, _s, _g) = topology_route_graced_demoting(
            &built,
            &portals,
            from,
            to,
            draft,
            150.0,
            0,
            Some(&sem),
            TopologyWeights::default(),
        )
        .unwrap_or_else(|| panic!("{name}: directional rules must not delete the only route"));
        for hop in &route.hops {
            let p = portals.iter().find(|p| p.id == hop.portal).unwrap();
            let a = built.tiles[hop.tile as usize].extent().midpoint();
            let c = built.tiles[hop.neighbour_tile as usize].extent().midpoint();
            let crossing = portal_crossing_point(&built, p).unwrap();
            assert_ne!(
                sem.rule_for_crossing(crossing, bearing_deg(a, c)),
                TransitionRule::Forbidden,
                "{name}: route crosses portal {} against the charted traffic flow",
                hop.portal
            );
        }
    }

    // --- the fine route is legal and provably near-optimal ---
    let cells = [cell()];
    let fine = artifact_route_lonlat(
        BUOY_7.0,
        BUOY_7.1,
        BUOY_8.0,
        BUOY_8.1,
        &cells,
        &params(),
        &ArtifactWeights::default(),
    )
    .expect("the real charted channel routes between the two buoys");
    assert!(
        !fine.approximate_legs.iter().any(|&x| x),
        "the fine route crosses the hard-constraint union"
    );

    let reference = reference_route(
        &cells,
        BUOY_7,
        BUOY_8,
        &params(),
        &ArtifactWeights::default(),
    );
    if let Some(r) = &reference {
        assert!(r.searched_at_finest(), "reference did not run at finest");
        assert!(r.legal());
        let p = fine.diagnostics.route_cost_mm as f64;
        let q = r.route_cost_mm() as f64;
        assert!(
            p <= q * 1.3 && q <= p * 1.3,
            "pipeline cost {p} and reference cost {q} diverge past 30%"
        );
    } else {
        eprintln!("reference_route returned None (region too large for a finest brute force)");
    }

    let lb = straight_line_lower_bound_mm(BUOY_7, BUOY_8, 1.0);
    let result = RouteResult::from_fine_route(&fine, lb);
    eprintln!(
        "US5OAKEE Buoy 7->8: cost {} mm, lb {} mm, gap {:.4}",
        result.route_cost_mm, result.best_known_lower_bound_mm, result.optimality_gap
    );
    assert!(result.best_known_lower_bound_mm <= result.route_cost_mm);
    assert!(result.optimality_gap >= 0.0);
    assert!(
        result.optimality_gap < 0.6,
        "optimality gap {:.3} exceeds the ceiling",
        result.optimality_gap
    );

    // --- the landmark bound, where a topology route exists ---
    if let Some(topo) = topology_route(&built, &portals, s, g, draft) {
        assert!(
            landmarks.lower_bound_mm(s, g) <= topo.cost_mm,
            "ALT landmark bound exceeds the topology cost it bounds"
        );
    }
}
