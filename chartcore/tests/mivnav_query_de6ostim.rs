// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! End-to-end check that `mivnav::query`'s topology layer composes with the
//! `routing::artifact` fine search on a real chart cell,
//! `backend/data/fnc/DE6OSTIM.S57`, with the points of `routing_artifact_de6ostim.rs`:
//! `select_band`, `label_band`, `detect_portals`, `snap_point`, `topology_route`,
//! `corridor_extent`, then `routing::artifact::artifact_route_lonlat`.

use std::path::PathBuf;
use std::sync::OnceLock;

use chartcore::coords::{lat_lon_to_world, Extent};
use chartcore::mivnav::{
    band_to_dm, build_region, corridor_extent, detect_portals, label_band, select_band, snap_point,
    topology_route,
};
use chartcore::model::Cell;
use chartcore::osenc;
use chartcore::routing::artifact::{
    artifact_route_lonlat, ArtifactParams, ArtifactWeights, CatzocMode,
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

/// (lon, lat), as in `routing_artifact_de6ostim.rs`.
const CHANNEL_NORTH: (f64, f64) = (11.3711, 53.9930);
const CHANNEL_SOUTH: (f64, f64) = (11.3711, 53.9896);
const REQUIRED_DEPTH_M: f64 = 1.0;

fn route_params() -> ArtifactParams {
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
fn topology_confirms_the_same_real_channel_the_fine_search_already_routes() {
    let built = build_region(&[cell().clone()], region_extent(), CatzocMode::Off);
    let band_m = select_band(REQUIRED_DEPTH_M);
    let comps = label_band(&built, band_m);
    let portals = detect_portals(&built, &comps);
    assert!(
        !portals.is_empty(),
        "the real cell must have real portals at this band"
    );

    let from = lat_lon_to_world(CHANNEL_NORTH.1, CHANNEL_NORTH.0);
    let to = lat_lon_to_world(CHANNEL_SOUTH.1, CHANNEL_SOUTH.0);
    let start = snap_point(&built, from).expect("channel north is inside the built region");
    let goal = snap_point(&built, to).expect("channel south is inside the built region");

    let topo = topology_route(
        &built,
        &portals,
        start.tile,
        goal.tile,
        band_to_dm(REQUIRED_DEPTH_M),
    )
    .expect(
        "the topology layer must confirm a path here too — this is the SAME real channel \
         routing_artifact_de6ostim.rs's a_real_route_down_the_west_channel_verifies_exactly \
         already proves the fine search routes",
    );

    // A small pad (20 m): on this ~400 m cell a generous one would cover the entire
    // region and make the assertions below trivially true, which the next check rules
    // out.
    let corridor = corridor_extent(&built, &topo, 20.0);
    assert!(corridor.valid);
    assert!(
        built.tiles.iter().any(|t| !corridor.includes(&t.extent())),
        "a real corridor must NOT cover the whole built region on this fixture — if it does, \
         this test cannot tell a correct corridor from a vacuous one"
    );

    // The same call as `routing_artifact_de6ostim.rs`'s own `route()` helper.
    let fine = artifact_route_lonlat(
        CHANNEL_NORTH.0,
        CHANNEL_NORTH.1,
        CHANNEL_SOUTH.0,
        CHANNEL_SOUTH.1,
        &[cell()],
        &route_params(),
        &ArtifactWeights::default(),
    )
    .expect("the fine search must still find the real route on its own real cell");

    assert!(
        fine.approximate_legs.iter().all(|&a| !a),
        "{:?}",
        fine.approximate_legs
    );
    assert!(fine.distance_m > 0.0);

    // Every waypoint of the fine search must land inside the topology-derived corridor.
    for &(lon, lat) in &fine.waypoints {
        let p = lat_lon_to_world(lat, lon);
        assert!(
            corridor.contains_point(p),
            "waypoint ({lon},{lat}) -> {p:?} fell outside the topology-derived corridor {corridor:?}"
        );
    }
}

#[test]
fn a_point_the_topology_never_reaches_gives_no_topology_route_either() {
    // A point far outside the built region: neither layer should find anything or panic.
    let built = build_region(&[cell().clone()], region_extent(), CatzocMode::Off);

    let from = lat_lon_to_world(CHANNEL_NORTH.1, CHANNEL_NORTH.0);
    let far_away = lat_lon_to_world(CHANNEL_NORTH.1 + 5.0, CHANNEL_NORTH.0 + 5.0);
    assert!(
        snap_point(&built, from).is_some(),
        "channel north is inside the built region"
    );
    assert!(
        snap_point(&built, far_away).is_none(),
        "5 degrees away must be well outside this small region"
    );

    // The same distant query is also unroutable through the fine search, but for another
    // reason: `snap_point` rejects it as outside the region, while the fine search
    // coarsens its grid to fit a 5-degree corridor until the channel is swallowed by the
    // land around it. Only the shared outcome is checked.
    let far_route = artifact_route_lonlat(
        CHANNEL_NORTH.0,
        CHANNEL_NORTH.1,
        CHANNEL_NORTH.0 + 5.0,
        CHANNEL_NORTH.1 + 5.0,
        &[cell()],
        &route_params(),
        &ArtifactWeights::default(),
    );
    assert!(far_route.is_none());
}
