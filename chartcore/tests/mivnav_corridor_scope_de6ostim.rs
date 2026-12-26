// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! What `corridor_scope_extent` / `filter_cells_to_corridor` do on real chart data. They
//! are not used by the query path, because dropping a cell can change the route: see
//! `chartcore::mivnav::corridor_scope_extent` and the unit test
//! `dropping_a_distant_cell_can_change_the_route_via_the_catzoc_scalar`.
//!
//! Every assertion compares whole `ArtifactRoute`s, so waypoints, distances, flags and
//! all diagnostics must match.
//!
//! 1. On a candidate set selected like the backend's `hazards.py::_bbox_around`, the
//!    filter drops nothing: both use the same corridor box.
//! 2. Handed both fixture cells (~110 km apart), it does drop one, and the route stays
//!    the same only because the two cells happen to share a compilation scale and
//!    neither charts an `M_QUAL` zone.
//!
//! The points are those of `routing_artifact_de6ostim.rs` and
//! `mivnav_fairway_de6osbrh.rs`. Both fixtures are CC0 freenauticalchart.net cells; see
//! `backend/data/fnc/SOURCE.txt`.

use std::path::PathBuf;
use std::sync::OnceLock;

use chartcore::coords::{lat_lon_to_world, Extent, LLBox};
use chartcore::mivnav::{
    band_to_dm, build_region, corridor_scope_extent, corridor_scope_pad_m, detect_portals,
    filter_cells_to_corridor, label_band, select_band, topology_route_graced_with, TopologyWeights,
};
use chartcore::model::Cell;
use chartcore::osenc;
use chartcore::routing::artifact::{
    artifact_route_lonlat, ArtifactParams, ArtifactRoute, ArtifactWeights, CatzocMode,
};

fn decode(name: &str) -> Cell {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../backend/data/fnc")
        .join(name);
    let file = std::fs::File::open(&path).unwrap_or_else(|e| panic!("{name} reads: {e}"));
    let mut cell = osenc::read_cell(file).unwrap_or_else(|e| panic!("{name} decodes: {e}"));
    chartcore::derive::apply(&mut cell);
    cell
}

fn de6ostim() -> &'static Cell {
    static CELL: OnceLock<Cell> = OnceLock::new();
    CELL.get_or_init(|| decode("DE6OSTIM.S57"))
}

fn de6osbrh() -> &'static Cell {
    static CELL: OnceLock<Cell> = OnceLock::new();
    CELL.get_or_init(|| decode("DE6OSBRH.S57"))
}

/// The union of every cell's extent, padded a quarter of its own width.
fn region_extent(cells: &[&Cell]) -> Extent {
    let mut e = Extent::invalid();
    for c in cells {
        e.extend(&c.extent);
    }
    let pad = (e.xmax - e.xmin) / 4;
    Extent::new(e.xmin - pad, e.xmax + pad, e.ymin - pad, e.ymax + pad)
}

/// (lon, lat) — `routing_artifact_de6ostim.rs`'s own constants.
const CHANNEL_NORTH: (f64, f64) = (11.3711, 53.9930);
const CHANNEL_SOUTH: (f64, f64) = (11.3711, 53.9896);
const BASIN: (f64, f64) = (11.37513, 53.992133);
/// (lon, lat) — `mivnav_fairway_de6osbrh.rs`'s own constants.
const FAIRWAY_NORTH: (f64, f64) = (13.03045, 54.43632);
const FAIRWAY_SOUTH: (f64, f64) = (13.03667, 54.43316);

const REQUIRED_DEPTH_M: f64 = 1.0;

/// `CatzocMode::Off` throughout: DE6OSTIM charts no `M_QUAL` zones, so the default
/// `"full"` mode would buffer every hazard by a kilometre and close the whole 400 m
/// harbour.
fn params(endpoint_grace_radius_m: f64) -> ArtifactParams {
    ArtifactParams {
        required_depth_m: REQUIRED_DEPTH_M,
        avoid_depth_m: 0.0,
        soft_prefer_depth_m: 0.0,
        required_air_draft_m: 0.0,
        lateral_margin_m: 0.0,
        endpoint_grace_radius_m,
        catzoc_mode: CatzocMode::Off,
        allow_restricted_entry: false,
        force_finest_resolution: false,
    }
}

/// What a corridor-scoping caller would do: build the region, run the topology search,
/// derive the scope, filter, then run the fine search over what survived. Returns
/// `(route, kept, total)`.
///
/// The query path does not do this; `chartcore.mivnav_route` hands the fine search the
/// caller's whole slice.
fn scoped_route(
    from: (f64, f64),
    to: (f64, f64),
    cells: &[&Cell],
    grace_m: f64,
) -> (Option<ArtifactRoute>, usize, usize) {
    let p = params(grace_m);
    let owned: Vec<Cell> = cells.iter().map(|c| (*c).clone()).collect();
    let built = build_region(&owned, region_extent(cells), p.catzoc_mode);
    let band_m = select_band(REQUIRED_DEPTH_M);
    let comps = label_band(&built, band_m);
    let portals = detect_portals(&built, &comps);

    let from_w = lat_lon_to_world(from.1, from.0);
    let to_w = lat_lon_to_world(to.1, to.0);
    let found = topology_route_graced_with(
        &built,
        &portals,
        from_w,
        to_w,
        band_to_dm(REQUIRED_DEPTH_M),
        grace_m,
        TopologyWeights::default(),
    );

    let scope = found.as_ref().map_or(Extent::invalid(), |(topo, _, _)| {
        corridor_scope_extent(
            &built,
            topo,
            from_w,
            to_w,
            corridor_scope_pad_m(grace_m, p.lateral_margin_m),
        )
    });
    let kept = filter_cells_to_corridor(cells, scope);
    let n_kept = kept.len();
    let route = artifact_route_lonlat(
        from.0,
        from.1,
        to.0,
        to.1,
        &kept,
        &p,
        &ArtifactWeights::default(),
    );
    (route, n_kept, cells.len())
}

/// The same fine search without scoping, as `mivnav_route` does it.
fn unscoped_route(
    from: (f64, f64),
    to: (f64, f64),
    cells: &[&Cell],
    grace_m: f64,
) -> Option<ArtifactRoute> {
    artifact_route_lonlat(
        from.0,
        from.1,
        to.0,
        to.1,
        cells,
        &params(grace_m),
        &ArtifactWeights::default(),
    )
}

/// DE6OSTIM query pairs known to route, each way round.
fn de6ostim_pairs() -> Vec<((f64, f64), (f64, f64))> {
    vec![
        (CHANNEL_NORTH, CHANNEL_SOUTH),
        (CHANNEL_SOUTH, CHANNEL_NORTH),
        (CHANNEL_NORTH, BASIN),
        (BASIN, CHANNEL_NORTH),
        (CHANNEL_SOUTH, BASIN),
        (BASIN, CHANNEL_SOUTH),
    ]
}

#[test]
fn every_known_good_de6ostim_pair_routes_identically_with_and_without_scoping() {
    let cells = [de6ostim()];
    for (from, to) in de6ostim_pairs() {
        let (scoped, kept, total) = scoped_route(from, to, &cells, 150.0);
        let plain = unscoped_route(from, to, &cells, 150.0);
        assert_eq!(kept, total, "{from:?}→{to:?}: nothing to drop here");
        assert_eq!(
            scoped, plain,
            "{from:?}→{to:?}: corridor scoping changed the route — every waypoint, \
             distance, flag, snap and diagnostic must be identical, not merely close"
        );
    }
    // Guard against the file passing vacuously: at least the west-channel pair must be a
    // found route.
    let (r, _, _) = scoped_route(CHANNEL_NORTH, CHANNEL_SOUTH, &cells, 150.0);
    let r = r.expect("the real west channel must still route");
    assert!(r.waypoints.len() >= 2 && r.distance_m > 0.0);
}

#[test]
fn the_real_de6osbrh_fairway_pair_routes_identically_too() {
    // 500 m of grace, not the 150 m default: this fixture's `NAVLNE` endpoints do not
    // sit over charted soundings.
    let cells = [de6osbrh()];
    for (from, to) in [
        (FAIRWAY_NORTH, FAIRWAY_SOUTH),
        (FAIRWAY_SOUTH, FAIRWAY_NORTH),
    ] {
        let (scoped, kept, total) = scoped_route(from, to, &cells, 500.0);
        let plain = unscoped_route(from, to, &cells, 500.0);
        assert_eq!(kept, total);
        assert_eq!(
            scoped, plain,
            "{from:?}→{to:?}: corridor scoping changed the route on the real fairway cell"
        );
    }
}

#[test]
fn the_scope_drops_nothing_from_a_backend_shaped_candidate_set_on_these_charts() {
    // Select cells as `hazards.py::_bbox_around` does (every cell whose extent overlaps
    // `chartcore.routing_corridor_bbox`): the scope must keep them all.
    let all = [de6ostim(), de6osbrh()];
    for (from, to) in de6ostim_pairs() {
        let from_w = lat_lon_to_world(from.1, from.0);
        let to_w = lat_lon_to_world(to.1, to.0);
        let (w, s, e, n) = chartcore::routing::corridor_bbox_lonlat(from_w, to_w);
        let select_box = LLBox {
            w_lon: w,
            e_lon: e,
            n_lat: n,
            s_lat: s,
        }
        .to_world();
        let candidates: Vec<&Cell> = all
            .iter()
            .copied()
            .filter(|c| select_box.intersects(&c.extent))
            .collect();
        assert_eq!(
            candidates.len(),
            1,
            "only DE6OSTIM is within {from:?}→{to:?}'s own corridor bbox — if this ever \
             picks up DE6OSBRH the two fixtures are no longer ~110 km apart and the \
             over-selection test below has lost its subject"
        );

        let (_, kept, total) = scoped_route(from, to, &candidates, 150.0);
        assert_eq!(
            kept, total,
            "{from:?}→{to:?}: a backend-shaped candidate set must survive scoping intact"
        );
    }
}

#[test]
fn an_over_selecting_caller_gets_a_real_drop_that_these_two_fixtures_survive() {
    // A caller that hands over a cell no corridor for this query could contain. DE6OSBRH
    // is ~110 km north-east of DE6OSTIM's harbour, far outside the fine search's widest
    // corridor.
    let both = [de6ostim(), de6osbrh()];
    let only = [de6ostim()];

    for (from, to) in de6ostim_pairs() {
        let (scoped, kept, total) = scoped_route(from, to, &both, 150.0);
        assert_eq!(total, 2);
        assert_eq!(
            kept, 1,
            "{from:?}→{to:?}: the far cell must actually be dropped, or this test proves \
             nothing about the drop path"
        );
        // Identical to the fine search over the caller's whole slice, and over the
        // correctly scoped one.
        assert_eq!(
            scoped,
            unscoped_route(from, to, &both, 150.0),
            "{from:?}→{to:?}: dropping a cell 110 km away changed the route"
        );
        assert_eq!(scoped, unscoped_route(from, to, &only, 150.0));
    }
}

#[test]
fn a_topology_layer_that_finds_nothing_leaves_the_cell_set_alone() {
    // A draft no portal on this cell can carry. A `None` topology route does not prove
    // that no route exists and yields `Extent::invalid()`, so it must not narrow the
    // candidate cells.
    let both: [&Cell; 2] = [de6ostim(), de6osbrh()];
    let kept = filter_cells_to_corridor(&both, Extent::invalid());
    assert_eq!(kept.len(), 2);
    assert!(std::ptr::eq(kept[0], both[0]) && std::ptr::eq(kept[1], both[1]));
}
