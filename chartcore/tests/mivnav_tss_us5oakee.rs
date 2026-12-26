// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! `Portal::touches_tss` and `TopologyWeights::tss_avoidance_weight` on a real charted
//! traffic separation scheme, the counterpart of `tests/mivnav_fairway_de6osbrh.rs`.
//!
//! The fixture is `US5OAKEE.000`, read with [`chartcore::s57`]. The committed FNC cells
//! chart no TSS.
//!
//! ## Provenance
//!
//! - Cell: `US5OAKEE`, "San Francisco Bay - Entrance to San Francisco Bay, CA", NOAA
//!   Office of Coast Survey ENC, edition 1, update 0, issued 2025-12-05, compilation
//!   scale 1:22,000. Downloaded from NOAA's ENC Product Catalog
//!   (`https://charts.noaa.gov/ENCs/ENCProdCat.xml`, read 2026-08-24), zip at
//!   `https://www.charts.noaa.gov/ENCs/US5OAKEE.zip` (25,654 bytes); the fixture is its
//!   base cell `ENC_ROOT/US5OAKEE/US5OAKEE.000` (46,300 bytes). This edition has no
//!   update files.
//! - Licence: US government work, no copyright claimed under Title 17 U.S.C.; NOAA
//!   additionally dedicates all Coast Survey data to the public domain via CC0-1.0
//!   (`https://www.nauticalcharts.noaa.gov/data/data-licensing.html`, read 2026-08-24).
//! - Why this cell: it charts `TSSLPT` lanes and a `PRCARE` precautionary area with
//!   their `CATTSS`/`ORIENT`/`INFORM` attributes, is small, and the scheme covers only
//!   part of its tiles, which leaves unflagged water for a route to divert onto.

use std::path::PathBuf;
use std::sync::OnceLock;

use chartcore::coords::{lat_lon_to_world, Extent};
use chartcore::mivnav::{
    band_to_dm, build_region, detect_portals, label_band, select_band, snap_point,
    topology_route_with, TopologyWeights,
};
use chartcore::model::Cell;
use chartcore::routing::artifact::CatzocMode;
use chartcore::s57::{read_cell, S57OpenOptions};

fn fixture_path() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/US5OAKEE.000")
}

fn cell() -> &'static Cell {
    static CELL: OnceLock<Cell> = OnceLock::new();
    CELL.get_or_init(|| {
        let mut cell = read_cell(&fixture_path(), &S57OpenOptions::default())
            .expect("US5OAKEE fixture decodes");
        chartcore::derive::apply(&mut cell);
        cell
    })
}

fn region_extent() -> Extent {
    let e = cell().extent;
    let pad = (e.xmax - e.xmin) / 4;
    Extent::new(e.xmin - pad, e.xmax + pad, e.ymin - pad, e.ymax + pad)
}

/// (lon, lat) of two charted aids ("San Francisco Main Ship Channel Lighted Bell Buoy 7"
/// / "...Lighted Whistle Buoy 8"), read from the cell's own `BOYLAT` features. They sit
/// in adjacent tiles joined by two crossings of the shared boundary: one runs through
/// the charted `TSSLPT` lane (`touches_tss`), the other does not.
const BUOY_7: (f64, f64) = (-122.589910, 37.781869);
const BUOY_8: (f64, f64) = (-122.587354, 37.775345);
const REQUIRED_DEPTH_M: f64 = 1.0;

#[test]
fn a_real_tss_produces_touches_tss_portals_on_real_decoded_data() {
    let built = build_region(&[cell().clone()], region_extent(), CatzocMode::Off);
    let band_m = select_band(REQUIRED_DEPTH_M);
    let comps = label_band(&built, band_m);
    let portals = detect_portals(&built, &comps);
    assert!(
        !portals.is_empty(),
        "the real cell must have real portals at this band"
    );

    let tss_portals: Vec<_> = portals.iter().filter(|p| p.touches_tss).collect();
    assert!(
        !tss_portals.is_empty(),
        "this cell charts a real TSSLPT/PRCARE traffic scheme — at least one real portal must \
         report touches_tss, or the flag never actually fires outside synthetic fixtures"
    );
    // This cell also charts a FAIRWY feature, so unlike in the fairway test there is no
    // "nothing else is flagged" assertion here.
}

#[test]
fn tss_avoidance_weight_diverts_a_real_route_off_the_charted_traffic_lane() {
    let built = build_region(&[cell().clone()], region_extent(), CatzocMode::Off);
    let band_m = select_band(REQUIRED_DEPTH_M);
    let comps = label_band(&built, band_m);
    let portals = detect_portals(&built, &comps);

    let from = lat_lon_to_world(BUOY_7.1, BUOY_7.0);
    let to = lat_lon_to_world(BUOY_8.1, BUOY_8.0);
    let start =
        snap_point(&built, from).expect("Buoy 7's own charted position is inside the region");
    let goal = snap_point(&built, to).expect("Buoy 8's own charted position is inside the region");
    assert_ne!(
        start.tile, goal.tile,
        "sanity: the two buoys must snap to different tiles, or this test proves nothing about \
         portal choice"
    );

    let draft_dm = band_to_dm(REQUIRED_DEPTH_M);
    let unweighted = topology_route_with(
        &built,
        &portals,
        start.tile,
        goal.tile,
        draft_dm,
        TopologyWeights::default(),
    )
    .expect("the real charted channel must connect these two real buoys");
    assert_eq!(
        unweighted.hops.len(),
        1,
        "sanity: these two tiles are direct neighbours on the real grid"
    );
    let unweighted_portal_id = unweighted.hops[0].portal;
    let unweighted_portal = portals
        .iter()
        .find(|p| p.id == unweighted_portal_id)
        .expect("a route hop must reference a real portal");
    assert!(
        unweighted_portal.touches_tss,
        "sanity: the default (unweighted) search must cross the TSS-flagged portal here, or \
         there is nothing for avoidance to push it off of"
    );

    let weights = TopologyWeights {
        tss_avoidance_weight: 0.9,
        fairway_preference_weight: 0.0,
    };
    let weighted = topology_route_with(&built, &portals, start.tile, goal.tile, draft_dm, weights)
        .expect("an avoidance weight must never turn a real route into no route at all");
    assert_eq!(weighted.hops.len(), 1);
    let weighted_portal_id = weighted.hops[0].portal;
    let weighted_portal = portals
        .iter()
        .find(|p| p.id == weighted_portal_id)
        .expect("a route hop must reference a real portal");

    // A nonzero TSS avoidance weight must push this route from the crossing in the
    // TSSLPT lane onto the clean one beside it.
    assert_ne!(
        weighted_portal_id, unweighted_portal_id,
        "tss avoidance must move this route onto a different real charted crossing"
    );
    assert!(
        !weighted_portal.touches_tss,
        "the portal the avoidance-weighted route settles on must itself be TSS-free"
    );

    // The costs are equal, not lower or higher: both crossings sit between the same tile
    // pair, and avoidance only raises the flagged one's multiplier, so the winning
    // portal changes but not the winning path's cost.
    assert_eq!(
        weighted.cost_mm, unweighted.cost_mm,
        "these two real crossings connect the same tile pair, so a real avoidance weight should \
         change WHICH portal wins, not the winning path's own cost: {} vs {}",
        weighted.cost_mm, unweighted.cost_mm
    );
}
