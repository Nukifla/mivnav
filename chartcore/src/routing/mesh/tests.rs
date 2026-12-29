// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

use std::path::PathBuf;

use std::sync::atomic::Ordering::Relaxed;

use super::store::{self, OpenMesh};
use super::*;
use crate::coords::lat_lon_to_world;
use crate::mivnav::{ArtifactReader, ArtifactVersions, ChartSetIdentity};
use crate::model::{AttrValue, Cell, Feature};
use crate::routing::rules::fixtures;
use crate::routing::{ConstraintParams, IalaRegion};

const LAT: f64 = 56.0;
const LON: f64 = 10.0;
/// Metres → degrees at [`LAT`].
const DLAT: f64 = 1.0 / 111_320.0;

fn dlon() -> f64 {
    DLAT / LAT.to_radians().cos()
}

/// `(east, north)` metres from the test sea's centre.
fn at(east: f64, north: f64) -> P {
    let w = lat_lon_to_world(LAT + north * DLAT, LON + east * dlon());
    [w.x as f64, w.y as f64]
}

fn area(class: &str, east: f64, north: f64, half: f64, attrs: &[(&str, AttrValue)]) -> Feature {
    let (lat, lon) = (LAT + north * DLAT, LON + east * dlon());
    fixtures::attributed_area(class, lat, lon, half, attrs)
}

fn depth(east: f64, half: f64, d1: f64, d2: f64) -> Feature {
    let attrs = [
        ("drval1", AttrValue::Float(d1)),
        ("drval2", AttrValue::Float(d2)),
    ];
    area("DEPARE", east, 0.0, half, &attrs)
}

fn buoy(east: f64, north: f64, catlam: i64) -> Feature {
    let (lat, lon) = (LAT + north * DLAT, LON + east * dlon());
    fixtures::point("BOYLAT", lat, lon, &[("CATLAM", AttrValue::Int(catlam))])
}

/// Three 2 km squares side by side: deep, `middle`, deep.
fn strait(middle: Vec<Feature>) -> Cell {
    let mut f = vec![
        area("M_COVR", 0.0, 0.0, 3000.0, &[("CATCOV", AttrValue::Int(1))]),
        depth(-2000.0, 1000.0, 10.0, 20.0),
        depth(2000.0, 1000.0, 10.0, 20.0),
        // Land north and south, so there is no way round.
        area("LNDARE", 0.0, 2000.0, 1000.0, &[]),
        area("LNDARE", 0.0, -2000.0, 1000.0, &[]),
    ];
    f.extend(middle);
    fixtures::cell_of(f, 10_000)
}

/// Open water 10 m deep, 6 km across, with something in it.
fn sea(extra: Vec<Feature>) -> Cell {
    let mut f = vec![
        area("M_COVR", 0.0, 0.0, 3000.0, &[("CATCOV", AttrValue::Int(1))]),
        depth(0.0, 3000.0, 10.0, 20.0),
    ];
    f.extend(extra);
    fixtures::cell_of(f, 10_000)
}

fn meshed(cell: &Cell) -> OpenMesh {
    OpenMesh::new(build_mesh(extract(&[cell]), None).expect("meshes").0)
}

fn params() -> LayerParams {
    LayerParams {
        required_dm: 28,
        air_dm: None,
        avoid_dm: 40,
        prefer_dm: 60,
        lateral_margin_m: 0.0,
        allow_restricted: false,
        relaxed: false,
        iala_region: IalaRegion::A,
        weights: Weights {
            tss: 4.0,
            caution: 2.0,
            survey: 1.0,
            avoid_depth: 3.0,
            prefer_depth: 0.8,
            shoal: 2.0,
            shoal_radius_m: 300.0,
            buoy: 2.0,
            buoy_radius_m: 40.0,
            turn_m: 15.0,
        },
    }
}

fn boat(required_depth_m: f64) -> ConstraintParams {
    fixtures::params(required_depth_m)
}

fn find_route(
    mesh: &OpenMesh,
    p: &LayerParams,
    from: P,
    to: P,
    snap_m: f64,
    avoid: &[P],
) -> Result<MeshRoute, NoRoute> {
    let far_m = [0.0; 2];
    let reach = Reach { snap_m, far_m };
    Ok(find_ways(mesh, p, from, to, reach, avoid, 1, None, &|_| ())?.swap_remove(0))
}

fn west_to_east(mesh: &OpenMesh, p: &LayerParams) -> Result<MeshRoute, NoRoute> {
    find_route(mesh, p, at(-2500.0, 0.0), at(2500.0, 0.0), 100.0, &[])
}

fn length(r: &MeshRoute) -> f64 {
    r.points.windows(2).map(|l| dist(l[0], l[1])).sum()
}

fn blocked(cell: &Cell, params: &ConstraintParams, r: &MeshRoute) -> bool {
    let legs = RouteCheck::new(&[cell], params).legs(&r.points);
    legs.iter().any(|l| l.blocked)
}

#[test]
fn open_water_is_one_straight_leg() {
    let r = west_to_east(&meshed(&sea(vec![])), &params()).expect("route");
    assert_eq!(r.points.len(), 2);
    assert!(!r.relaxed);
    assert!((length(&r) - 5000.0).abs() < 30.0, "{}", length(&r));
}

#[test]
fn an_island_is_rounded_with_room() {
    let cell = sea(vec![area("LNDARE", 0.0, 0.0, 500.0, &[])]);
    let r = west_to_east(&meshed(&cell), &params()).expect("route");
    assert!(r.points.len() > 2);
    assert!(length(&r) < 5600.0, "{}", length(&r));
    assert!(!blocked(&cell, &boat(2.8), &r));
    // Not shaving the beach.
    let mut close = boat(2.8);
    close.lateral_margin_m = 50.0;
    assert!(!blocked(&cell, &close, &r));
}

#[test]
fn a_wind_turbine_is_given_room() {
    let (lat, lon) = (LAT, LON);
    let cell = sea(vec![fixtures::point("LNDMRK", lat, lon, &[])]);
    let r = west_to_east(&meshed(&cell), &params()).expect("route");
    let (turbine, mut near) = (at(0.0, 0.0), f64::MAX);
    for l in r.points.windows(2) {
        for i in 0..=1000 {
            near = near.min(dist(lerp(l[0], l[1], f64::from(i) / 1000.0), turbine));
        }
    }
    assert!((150.0..400.0).contains(&near), "{near} m");
    // And the check refuses a leg straight through it.
    let through = MeshRoute {
        points: vec![at(-2500.0, 0.0), at(2500.0, 0.0)],
        ..r
    };
    assert!(blocked(&cell, &boat(2.8), &through));
}

#[test]
fn a_poor_survey_matters_only_where_it_is_not_deep() {
    // Straight on through poorly surveyed water, or round it.
    let survey = || area("M_QUAL", 0.0, 0.0, 700.0, &[("CATZOC", AttrValue::Int(5))]);
    let over = |d1: f64| {
        let cover = area("M_COVR", 0.0, 0.0, 3000.0, &[("CATCOV", AttrValue::Int(1))]);
        let all = vec![cover, depth(0.0, 3000.0, d1, d1 + 5.0), survey()];
        let mesh = meshed(&fixtures::cell_of(all, 10_000));
        length(&west_to_east(&mesh, &params()).expect("a way"))
    };
    assert!(over(10.0) < 5010.0, "{}", over(10.0));
    assert!(over(6.5) > 5050.0, "{}", over(6.5));
}

#[test]
fn draft_decides_what_is_open() {
    let cell = strait(vec![depth(0.0, 1000.0, 2.0, 2.5)]);
    let mesh = meshed(&cell);
    assert_eq!(
        west_to_east(&mesh, &params()).unwrap_err(),
        NoRoute::NotConnected
    );
    let shallow = LayerParams {
        required_dm: 15,
        ..params()
    };
    let r = west_to_east(&mesh, &shallow).expect("a 1.5 m boat gets through");
    assert!(!r.relaxed);
    assert!(!blocked(&cell, &boat(1.5), &r));
    assert!(blocked(&cell, &boat(2.8), &r));
}

#[test]
fn a_limit_is_about_shallower_water_only() {
    // "Stay out of 2 m" leaves 2 to 4 m open, and the check agrees.
    let cell = strait(vec![depth(0.0, 1000.0, 2.0, 4.0)]);
    let mesh = meshed(&cell);
    let limit = |required_dm| LayerParams {
        required_dm,
        ..params()
    };
    let r = west_to_east(&mesh, &limit(20)).expect("route");
    assert!(!r.relaxed);
    assert!(!blocked(&cell, &boat(2.0), &r));
    assert!(west_to_east(&mesh, &limit(21)).is_ok_and(|r| r.relaxed));

    // Nothing against 6 to 10 m at "prefer deeper than 6", nor against
    // 4 to 6 m at "avoid below 4": straight through.
    for (d1, d2, prefer_dm) in [(6.0, 10.0, 60), (4.0, 6.0, 0)] {
        let cell = sea(vec![depth(0.0, 800.0, d1, d2)]);
        let p = LayerParams {
            prefer_dm,
            ..params()
        };
        let r = west_to_east(&meshed(&cell), &p).expect("route");
        assert_eq!(r.points.len(), 2, "{d1} to {d2} m");
    }
}

#[test]
fn a_depth_range_is_a_last_resort_and_says_so() {
    let cell = strait(vec![depth(0.0, 1000.0, 2.0, 5.0)]);
    let r = west_to_east(&meshed(&cell), &params()).expect("maybe deep enough");
    assert!(r.relaxed);
    let legs = RouteCheck::new(&[&cell], &boat(2.8)).legs(&r.points);
    assert!(legs.iter().any(|l| l.depth_band));
    assert!(!legs.iter().any(|l| l.blocked));
}

#[test]
fn a_leg_to_check_says_why() {
    let bridge = area(
        "BRIDGE",
        500.0,
        0.0,
        20.0,
        &[
            ("CATBRG", AttrValue::StrList(vec!["5".into()])),
            ("VERCLR", AttrValue::Float(4.0)),
        ],
    );
    let cell = strait(vec![
        depth(-500.0, 500.0, 2.0, 5.0),
        depth(500.0, 500.0, 1.0, 1.5),
        area("UNSARE", -2000.0, 0.0, 100.0, &[]),
        bridge,
    ]);
    let boat = ConstraintParams {
        required_air_draft_m: 14.0,
        ..boat(2.8)
    };
    let route = [-2500.0, -1500.0, -500.0, 900.0, 2500.0].map(|e| at(e, 0.0));
    let check = RouteCheck::new(&[&cell], &boat);
    let found = check.reasons(&route);
    let of = |leg: usize| {
        let on = found.iter().filter(|r| r.leg == leg);
        on.map(|r| (r.what, r.least_m, r.most_m))
            .collect::<Vec<_>>()
    };
    assert_eq!(of(0), [(What::Unsurveyed, None, None)]);
    assert_eq!(of(1), [(What::Depth, Some(2.0), Some(5.0))]);
    // The shallowest of a kind; too shallow for sure counts as well.
    let shoal = (What::Depth, Some(1.0), Some(1.5));
    assert_eq!(of(2), [shoal, (What::Bridge, Some(4.0), None)]);
    assert!(dist(found[0].at, at(-2000.0, 0.0)) < dist(at(0.0, 0.0), at(5.0, 0.0)));
    // Whatever the check marks has a reason.
    for (i, l) in check.legs(&route).iter().enumerate() {
        assert_eq!(
            l.blocked || l.depth_band || l.check_manually,
            !of(i).is_empty()
        );
    }
}

#[test]
fn a_bridge_counts_only_with_an_air_draft() {
    let deep = depth(0.0, 1000.0, 10.0, 20.0);
    let bridge = |attrs: &[(&str, AttrValue)]| {
        meshed(&strait(vec![
            deep.clone(),
            area("BRIDGE", 0.0, 0.0, 1000.0, attrs),
        ]))
    };
    let mast = |dm| LayerParams {
        air_dm: Some(dm),
        ..params()
    };
    let low = bridge(&[("VERCLR", AttrValue::Float(10.0))]);
    assert!(west_to_east(&low, &mast(140)).is_err());
    assert!(west_to_east(&low, &mast(90)).is_ok());
    assert!(west_to_east(&low, &params()).is_ok());
    // No clearance charted: closed to any mast, open when none is set.
    let unknown = bridge(&[]);
    assert!(west_to_east(&unknown, &mast(10)).is_err());
    assert!(west_to_east(&unknown, &params()).is_ok());
    let opens = bridge(&[("CATBRG", AttrValue::StrList(vec!["5".into()]))]);
    assert!(west_to_east(&opens, &mast(140)).is_ok());
}

#[test]
fn a_restricted_area_follows_the_setting() {
    let restrn = [("RESTRN", AttrValue::StrList(vec!["8".into()]))];
    let mesh = meshed(&strait(vec![
        depth(0.0, 1000.0, 10.0, 20.0),
        area("RESARE", 0.0, 0.0, 1000.0, &restrn),
    ]));
    assert!(west_to_east(&mesh, &params()).is_err());
    let allowed = LayerParams {
        allow_restricted: true,
        ..params()
    };
    assert!(west_to_east(&mesh, &allowed).is_ok());
}

#[test]
fn covered_ground_the_chart_says_nothing_about_is_not_water() {
    // Coverage is 6 km across; the middle third has no depth area at all.
    let mesh = meshed(&strait(vec![]));
    assert_eq!(
        west_to_east(&mesh, &params()).unwrap_err(),
        NoRoute::NotConnected
    );
}

/// Where the route crosses the line `east = 0`, metres north.
fn north_at_centre(r: &MeshRoute) -> f64 {
    let c = at(0.0, 0.0);
    let leg = r
        .points
        .windows(2)
        .find(|l| (l[0][0] <= c[0]) != (l[1][0] <= c[0]))
        .expect("crosses the middle");
    let t = (c[0] - leg[0][0]) / (leg[1][0] - leg[0][0]);
    (c[1] - lerp(leg[0], leg[1], t)[1]) * metres_per_unit(c[1])
}

#[test]
fn a_red_green_pair_is_passed_between() {
    let straight = west_to_east(&meshed(&sea(vec![])), &params()).expect("route");
    assert!(north_at_centre(&straight).abs() < 5.0);
    // The pair stands 60..160 m north of the straight line.
    let mesh = meshed(&sea(vec![buoy(0.0, 160.0, 1), buoy(0.0, 60.0, 2)]));
    let n = north_at_centre(&west_to_east(&mesh, &params()).expect("route"));
    assert!(n > 60.0 && n < 160.0, "passed {n:.0} m north");
    let off = LayerParams {
        weights: Weights {
            buoy: 0.0,
            ..params().weights
        },
        ..params()
    };
    let n = north_at_centre(&west_to_east(&mesh, &off).expect("route"));
    assert!(n.abs() < 5.0, "marks off, yet {n:.0} m north");
}

#[test]
fn points_to_avoid_send_the_route_elsewhere() {
    let cell = sea(vec![area("LNDARE", 0.0, 0.0, 500.0, &[])]);
    let mesh = meshed(&cell);
    let (a, b) = (at(-2500.0, 0.0), at(2500.0, 0.0));
    let first = find_route(&mesh, &params(), a, b, 100.0, &[]).expect("route");
    // As if a new chart blocked the water it chose.
    let turn = first.points[1];
    let second = find_route(&mesh, &params(), a, b, 100.0, &[turn]).expect("another way");
    assert_ne!(first.points, second.points);
    assert!(!blocked(&cell, &boat(2.8), &second));
}

#[test]
fn the_check_says_where_a_leg_is_blocked() {
    let cell = sea(vec![area("LNDARE", 0.0, 0.0, 500.0, &[])]);
    let check = RouteCheck::new(&[&cell], &boat(2.8));
    let through = [at(-2500.0, 0.0), at(2500.0, 0.0)];
    assert!(check.legs(&through)[0].blocked);
    let points = check.check(&through).1;
    assert!(!points.is_empty());
    assert!(points.iter().all(|p| dist(*p, at(0.0, 0.0)) < 505.0));
    let clear = [at(-2500.0, 900.0), at(2500.0, 900.0)];
    assert_eq!(check.legs(&clear), [LegCheck::default()]);
    assert!(check.check(&clear).1.is_empty());
}

#[test]
fn crossing_outlines_meet_at_a_vertex() {
    let pts = vec![[0, 0], [100, 100], [0, 100], [100, 0]];
    let (pts, edges) = node::node(pts, vec![[0, 1], [2, 3]]);
    assert_eq!(pts.len(), 5);
    assert_eq!(pts[4], [50, 50]);
    assert_eq!(edges, [[0, 4], [1, 4], [2, 4], [3, 4]]);
}

// ── the file ──────────────────────────────────────────────────────────

struct TempDir(PathBuf);

impl TempDir {
    fn new(name: &str) -> TempDir {
        let p = std::env::temp_dir().join(format!("chartcore-mesh-{name}-{}", std::process::id()));
        std::fs::create_dir_all(&p).expect("temp dir");
        TempDir(p)
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[test]
fn a_mesh_is_sealed_on_disk_and_opens_only_for_its_charts_and_key() {
    let _alone = ONE_CACHE.lock().unwrap_or_else(|p| p.into_inner());
    let dir = TempDir::new("sealed");
    let path = dir.0.join("a.mesh.mivnav");
    let mesh = build_mesh(extract(&[&sea(vec![buoy(0.0, 0.0, 1)])]), None)
        .expect("meshes")
        .0;
    let charts = ChartSetIdentity::new("set", 7);
    let key = [9u8; 32];
    store::write_mesh(&path, charts, Some(&key), &mesh).expect("writes");

    let raw = std::fs::read(&path).expect("reads");
    assert_eq!(&raw[..8], b"MIVNAVS1");
    // The first vertices, as they would stand in a plaintext file.
    let plain: Vec<u8> = mesh.verts[..4]
        .iter()
        .flatten()
        .flat_map(|x| x.to_le_bytes())
        .collect();
    assert!(!raw.windows(plain.len()).any(|w| w == plain));
    assert_eq!(std::fs::read_dir(&dir.0).expect("lists").count(), 1);

    let open = open_one(&path, charts, Some(&key)).expect("opens");
    assert_eq!(*open.mesh, mesh);
    drop(open);
    assert!(open_one(&path, charts, Some(&[1; 32])).is_err());
    assert!(open_one(&path, charts, None).is_err());
    assert!(open_one(&path, ChartSetIdentity::new("set", 8), Some(&key)).is_err());
    assert!(open_one(&path, ChartSetIdentity::new("other", 7), Some(&key)).is_err());

    // Never taken for a file of another version.
    let reader = ArtifactReader::open(&path, Some(&key)).expect("opens");
    let mut newer: ArtifactVersions = store::MESH_VERSIONS;
    assert!(reader.staleness(charts, &newer).is_none());
    newer.derivation_version += 1;
    assert!(reader.staleness(charts, &newer).is_some());
}

#[test]
fn a_plaintext_mesh_is_refused_once_there_is_a_key() {
    let _alone = ONE_CACHE.lock().unwrap_or_else(|p| p.into_inner());
    let dir = TempDir::new("plain");
    let path = dir.0.join("a.mesh.mivnav");
    let mesh = build_mesh(extract(&[&sea(vec![])]), None)
        .expect("meshes")
        .0;
    let charts = ChartSetIdentity::new("free", 1);
    store::write_mesh(&path, charts, None, &mesh).expect("writes");
    assert!(open_one(&path, charts, None).is_ok());
    assert!(open_one(&path, charts, Some(&[9; 32])).is_err());
}

/// Everything a search reads of a layer, to compare two.
fn contents(l: &Layer) -> impl PartialEq + std::fmt::Debug {
    let net = l.net();
    let zones: Vec<_> = l.zones.iter().map(|z| z.numbers()).collect();
    let fences: Vec<_> = l.fences.iter().map(|f| f.numbers()).collect();
    let costs: Vec<_> = (0..200)
        .map(|i| at(f64::from(i % 20 - 10) * 9.0, f64::from(i / 20 - 5) * 9.0))
        .map(|p| (l.point_cost(p), l.has_marks(p)))
        .collect();
    let links: Vec<_> = net.links.all.iter().map(|l| (l.to, l.cost)).collect();
    (
        (l.open.clone(), zones, fences, costs),
        (net.patch_of.clone(), net.first.clone(), net.tris.clone()),
        (net.anchors.clone(), net.links.from.clone(), links),
    )
}

/// The squares of some charts on disk, as the map keeps them.
struct Squares {
    dir: TempDir,
    all: Vec<(store::Source, squares::Square)>,
}

const KEY: [u8; 32] = [9; 32];

impl Squares {
    fn new(name: &str, cells: &[&Cell], from: squares::Square, to: squares::Square) -> Squares {
        let dir = TempDir::new(name);
        let mut all = vec![];
        for s in (from[0]..=to[0]).flat_map(|x| (from[1]..=to[1]).map(move |y| [x, y])) {
            let path = dir.0.join(format!("map-{}_{}.square.mivnav", s[0], s[1]));
            let chart_set = ChartSetIdentity::new(&format!("{s:?}"), 1);
            all.push((store::Source { path, chart_set }, s));
        }
        let made = Squares { dir, all };
        (0..made.all.len()).for_each(|i| made.write(i, cells));
        made
    }

    fn write(&self, i: usize, cells: &[&Cell]) {
        let (source, s) = &self.all[i];
        let mesh = build_mesh(extract_square(cells, *s), None)
            .expect("meshes")
            .0;
        store::write_mesh(&source.path, source.chart_set, Some(&KEY), &mesh).expect("writes");
    }

    fn open(&self, which: impl Fn(squares::Square) -> bool) -> std::sync::Arc<OpenMesh> {
        store::clear_cache(true);
        let some = self.all.iter().filter(|(_, s)| which(*s));
        let some: Vec<_> = some.map(|(f, _)| f.clone()).collect();
        store::open(&some, None, Some(&KEY)).expect("opens")
    }

    fn make_ready(&self, p: &LayerParams) -> usize {
        let (files, at): (Vec<_>, Vec<_>) = self.all.iter().cloned().unzip();
        store::make_ready(&files, &at, p, Some(&KEY)).expect("writes")
    }

    fn not_ready(&self, p: &LayerParams) -> Vec<usize> {
        store::not_ready(&self.all, p, Some(&KEY))
    }
}

/// Water where four squares meet, with an island, a shoal, a narrow passage
/// and buoys on the lines between them, and four by four squares of it.
fn busy_corner(name: &str) -> (Squares, Cell, impl Fn(f64, f64) -> P) {
    let (corner, place) = sea_at_a_corner();
    let thing = |class, east, north, half, attrs: &[(&str, AttrValue)]| {
        let (lat, lon) = place(east, north);
        fixtures::attributed_area(class, lat, lon, half, attrs)
    };
    let deep = |a, b| {
        [
            ("drval1", AttrValue::Float(a)),
            ("drval2", AttrValue::Float(b)),
        ]
    };
    let mark = |east, north, side| {
        let (lat, lon) = place(east, north);
        fixtures::point("BOYLAT", lat, lon, &[("CATLAM", AttrValue::Int(side))])
    };
    let cell = fixtures::cell_of(
        vec![
            thing(
                "M_COVR",
                0.0,
                0.0,
                60_000.0,
                &[("CATCOV", AttrValue::Int(1))],
            ),
            thing("DEPARE", 0.0, 0.0, 60_000.0, &deep(10.0, 20.0)),
            thing("LNDARE", 30.0, 45.0, 700.0, &[]),
            thing("LNDARE", 0.0, 1700.0, 900.0, &[]),
            thing("DEPARE", 1500.0, 20.0, 401.0, &deep(1.0, 2.0)),
            thing("DEPARE", -1900.0, -900.0, 800.0, &deep(2.0, 5.0)),
            mark(20.0, 770.0, 1),
            mark(-15.0, 790.0, 2),
            mark(1000.0, 60.0, 1),
            mark(1000.0, -90.0, 2),
        ],
        10_000,
    );
    let c = squares::square_of(corner.map(|v| v as i32));
    let kept = Squares::new(name, &[&cell], [c[0] - 2, c[1] - 2], [c[0] + 1, c[1] + 1]);
    let world = move |east: f64, north: f64| {
        let (lat, lon) = place(east, north);
        let w = lat_lon_to_world(lat, lon);
        [f64::from(w.x), f64::from(w.y)]
    };
    (kept, cell, world)
}

fn strict_and_relaxed() -> [LayerParams; 2] {
    [false, true].map(|relaxed| LayerParams {
        relaxed,
        ..params()
    })
}

#[test]
fn a_boat_kept_square_by_square_comes_back_the_same() {
    let _alone = ONE_CACHE.lock().unwrap_or_else(|p| p.into_inner());
    let (kept, _, world) = busy_corner("ready");
    let count = kept.all.len();
    assert_eq!(kept.not_ready(&params()).len(), count);
    let made = kept.open(|_| true);
    let made_layers = strict_and_relaxed().map(|p| {
        let l = made.layer(&p);
        l.net();
        l
    });
    assert!(made_layers.iter().all(|l| !l.on_disk.load(Relaxed)));
    assert_eq!(kept.make_ready(&params()), count);
    assert!(kept.not_ready(&params()).is_empty());

    let read = kept.open(|_| true);
    assert!(*made.mesh == *read.mesh);
    for (made, p) in made_layers.iter().zip(strict_and_relaxed()) {
        let read = read.layer(&p);
        assert!(read.on_disk.load(Relaxed), "read, not worked out");
        assert!(made.zones.len() == 4 && !made.fences.is_empty());
        assert!(made.net().len() > 50);
        assert!(contents(made) == contents(&read));
    }

    // A few squares of it: the same ways, and nothing worked out either.
    let ends = [
        ((-3000.0, 100.0), (3000.0, 50.0)),
        ((-2500.0, 2800.0), (2600.0, -2400.0)),
        ((300.0, 3000.0), (100.0, -3000.0)),
        ((-1900.0, -900.0), (2500.0, 100.0)),
    ];
    let last = kept.all[count - 1].1;
    let few = kept.open(|s| (0..2).all(|k| (last[k] - 2..last[k]).contains(&s[k])));
    assert!(few.mesh.tris.len() < read.mesh.tris.len());
    assert!(few.layer(&params()).on_disk.load(Relaxed));
    for (a, b) in ends {
        let go = |m: &OpenMesh| {
            let (a, b) = (world(a.0, a.1), world(b.0, b.1));
            find_route(m, &params(), a, b, 100.0, &[]).expect("a way")
        };
        let ways = [&made, &read, &few].map(|m| go(m).points);
        assert_eq!(ways[0], ways[1]);
        assert_eq!(ways[0], ways[2]);
    }
}

#[test]
fn what_is_kept_of_a_boat_is_sealed_and_only_used_where_it_holds() {
    let _alone = ONE_CACHE.lock().unwrap_or_else(|p| p.into_inner());
    let (kept, cell, _) = busy_corner("holds");
    let count = kept.all.len();
    assert_eq!(kept.make_ready(&params()), count);
    let from_disk = |p: &LayerParams| kept.open(|_| true).layer(p).on_disk.load(Relaxed);
    let both = strict_and_relaxed();
    assert!(both.iter().all(from_disk));

    // Sealed: nothing of it can be read off the disk.
    let [x, y] = kept.all[count - 1].1;
    let file = kept.dir.0.join(format!("ready/map-{x}_{y}.ready.mivnav"));
    let raw = std::fs::read(&file).expect("reads");
    assert_eq!(&raw[..8], b"MIVNAVS1");
    for plain in [&b"MIVNAV01"[..], b"LayerParams", b"required_dm"] {
        assert!(!raw.windows(plain.len()).any(|w| w == plain));
    }
    assert!(ArtifactReader::open(&file, None).is_err());
    assert!(ArtifactReader::open(&file, Some(&[1; 32])).is_err());
    let files = std::fs::read_dir(kept.dir.0.join("ready")).expect("lists");
    assert_eq!(files.count(), count, "no leftovers");

    // Another boat, another taste.
    let mut deeper = params();
    deeper.required_dm += 1;
    let mut calmer = params();
    calmer.weights.shoal += 0.1;
    for p in [&deeper, &calmer] {
        assert!(!from_disk(p));
        assert_eq!(kept.not_ready(p).len(), count);
    }
    // A damaged file.
    let mut damaged = raw.clone();
    let half = damaged.len() / 2;
    damaged[half] ^= 1;
    std::fs::write(&file, &damaged).expect("writes");
    assert!(!both.iter().all(from_disk));
    std::fs::write(&file, &raw).expect("writes");
    assert!(both.iter().all(from_disk));

    // A square built anew: that one and all round it no longer hold.
    std::thread::sleep(std::time::Duration::from_millis(20));
    kept.write(0, &[&cell]);
    assert_eq!(kept.not_ready(&params()).len(), 4);
    assert!(!from_disk(&params()));
    assert_eq!(kept.make_ready(&params()), count);
    assert!(from_disk(&params()));

    // Not kept without what lies round it.
    let [first, ..] = &kept.all[..] else {
        panic!("squares")
    };
    let alone = store::make_ready(&[first.0.clone()], &[first.1], &deeper, Some(&KEY));
    assert_eq!(alone.expect("works"), 0);
}

#[test]
fn nothing_charted_is_an_error_not_an_empty_mesh() {
    assert!(build_mesh(extract(&[]), None).is_err());
}

// ── a real cell ───────────────────────────────────────────────────────

#[test]
fn a_real_harbour_route_is_legal() {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../backend/data/fnc/DE6OSTIM.S57");
    let mut cell = crate::osenc::read_cell(std::fs::File::open(path).expect("fixture reads"))
        .expect("fixture decodes");
    crate::derive::apply(&mut cell);
    let mesh = meshed(&cell);
    let point = |lat, lon| {
        let w = lat_lon_to_world(lat, lon);
        [w.x as f64, w.y as f64]
    };
    let p = LayerParams {
        required_dm: 5,
        ..params()
    };
    let r = find_route(
        &mesh,
        &p,
        point(53.9930, 11.3711),
        point(53.992133, 11.37513),
        150.0,
        &[],
    )
    .expect("into the harbour basin");
    assert!(!blocked(&cell, &boat(0.5), &r));
}

fn ways(mesh: &OpenMesh, avoid: &[P], max: usize) -> Result<Vec<MeshRoute>, NoRoute> {
    let (from, to) = (at(-2500.0, 0.0), at(2500.0, 0.0));
    let (snap_m, far_m) = (300.0, [0.0; 2]);
    let reach = Reach { snap_m, far_m };
    find_ways(mesh, &params(), from, to, reach, avoid, max, None, &|_| ())
}

#[test]
fn ways_agree_with_a_search_of_all_the_water() {
    let shoal = |east, north, half| {
        let attrs = [
            ("drval1", AttrValue::Float(0.0)),
            ("drval2", AttrValue::Float(1.0)),
        ];
        area("DEPARE", east, north, half, &attrs)
    };
    for cell in [
        sea(vec![]),
        sea(vec![area("LNDARE", 0.0, 100.0, 400.0, &[])]),
        sea(vec![buoy(0.0, 60.0, 2), buoy(0.0, -60.0, 1)]),
        sea(vec![
            shoal(-800.0, 300.0, 500.0),
            shoal(700.0, -400.0, 600.0),
        ]),
    ] {
        let mesh = meshed(&cell);
        let found = &ways(&mesh, &[], 1).expect("a way")[0];
        assert!(!found.relaxed);
        let (layer, none) = (mesh.layer(&params()), Default::default());
        let search = search::Search::new(&layer, &none);
        let (from, to) = (found.points[0], found.points[found.points.len() - 1]);
        let ends = search
            .ends(from, to, [(0.0, 100.0); 2])
            .expect("both in the water");
        let chain = search.chain(ends.0, ends.1).expect("a chain");
        let last = (ends.1.at, ends.1.tri);
        let rough = trip::leaving(&chain).chain([last]).collect();
        let line = band::pull_tight(&search, rough);
        let full = ways::worth(&search, &line);
        assert!(
            found.worth_m < full * 1.005,
            "worth {}, a search of all the water {full}",
            found.worth_m
        );
        assert!(!blocked(&cell, &boat(2.8), found));
    }
}

#[test]
fn an_island_can_be_passed_on_either_side() {
    let mesh = meshed(&sea(vec![area("LNDARE", 0.0, 100.0, 1000.0, &[])]));
    let found = ways(&mesh, &[], 3).expect("ways");
    assert_eq!(found.len(), 2, "round the north and round the south");
    let north = found.iter().map(north_at_centre);
    let mut north: Vec<f64> = north.collect();
    north.sort_by(f64::total_cmp);
    assert!(north[0] < -900.0 && north[1] > 1100.0, "{north:?}");
    assert!(
        length(&found[0]) < length(&found[1]),
        "the best comes first"
    );
    let sea = meshed(&sea(vec![]));
    assert_eq!(ways(&sea, &[], 3).expect("a way").len(), 1);
}

#[test]
fn a_fairly_longer_way_is_given_when_it_is_better_at_something() {
    // Round the north is a sixth longer.
    let land = || area("LNDARE", 0.0, 400.0, 1000.0, &[]);
    let found = ways(&meshed(&sea(vec![land()])), &[], 3).expect("ways");
    assert_eq!(found.len(), 1, "longer, and nothing for it");

    let shallow = [
        ("drval1", AttrValue::Float(3.5)),
        ("drval2", AttrValue::Float(4.0)),
    ];
    // All the water south of it.
    let south = [-1100.0, -2200.0, -2600.0].map(|n| area("DEPARE", 0.0, n, 550.0, &shallow));
    let all = [land()].into_iter().chain(south).collect();
    let found = ways(&meshed(&sea(all)), &[], 3).expect("ways");
    assert_eq!(found.len(), 2);
    let shallow = found.iter().position(|w| w.water.shallow > 1000.0);
    let (over, round) = match shallow.expect("one crosses the shallows") {
        0 => (&found[0], &found[1]),
        _ => (&found[1], &found[0]),
    };
    assert_eq!(better_at(&round.water, &over.water), ["less_shallow"]);
    assert_eq!(better_at(&over.water, &round.water), ["shorter"]);
}

#[test]
fn an_end_on_land_moves_to_the_nearest_water_that_leads_there() {
    // Land with a deep lake in it, nearer to the end than the sea is.
    let cell = sea(vec![
        area("LNDARE", 1500.0, 0.0, 1000.0, &[]),
        depth(1500.0, 200.0, 10.0, 20.0),
    ]);
    let mesh = meshed(&cell);
    let go = |to: P, far: f64| {
        let reach = Reach {
            snap_m: 150.0,
            far_m: [0.0, far],
        };
        let from = at(-2500.0, 0.0);
        find_ways(&mesh, &params(), from, to, reach, &[], 1, None, &|_| ())
    };
    // The lake is 350 m from here, the sea 450 m.
    let end = at(1500.0, -550.0);
    assert_eq!(go(end, 0.0).unwrap_err(), NoRoute::NotConnected);
    assert_eq!(go(end, 400.0).unwrap_err(), NoRoute::NotConnected);
    let r = go(end, 50_000.0)
        .expect("as near as one can sail")
        .remove(0);
    assert!((445.0..465.0).contains(&r.end_moved_m), "{}", r.end_moved_m);
    assert_eq!(r.start_moved_m, 0.0);
    assert!(!blocked(&cell, &boat(2.8), &r));
    let r = go(at(1500.0, 0.0), 50_000.0)
        .expect("out of the lake")
        .remove(0);
    assert!(
        (990.0..1030.0).contains(&r.end_moved_m),
        "{}",
        r.end_moved_m
    );
    // The nearest spot is refused: the next along the shore will do.
    let reach = Reach {
        snap_m: 150.0,
        far_m: [0.0, 50_000.0],
    };
    let mut avoid = vec![];
    for _ in 0..3 {
        let from = at(-2500.0, 0.0);
        let found = find_ways(&mesh, &params(), from, end, reach, &avoid, 1, None, &|_| ());
        let r = found.expect("elsewhere").remove(0);
        assert!(r.end_moved_m < 2000.0, "{}", r.end_moved_m);
        avoid.push(r.points[r.points.len() - 1]);
    }
    // Off the chart nobody knows: other charts may have water there.
    let off = go(at(9000.0, 0.0), 50_000.0);
    assert_eq!(off.unwrap_err(), NoRoute::NotConnected);
    // An end that can be sailed to stays where it was asked for.
    let r = go(at(2800.0, 1500.0), 50_000.0).expect("a way").remove(0);
    assert_eq!(r.end_moved_m, 0.0);
}

#[test]
fn water_behind_too_narrow_a_gap_is_other_water() {
    // West and east meet in an opening 3 m wide.
    let cell = strait(vec![
        depth(0.0, 1000.0, 10.0, 20.0),
        area("LNDARE", 0.0, 501.5, 500.0, &[]),
        area("LNDARE", 0.0, -501.5, 500.0, &[]),
    ]);
    let mesh = meshed(&cell);
    let go = |far: f64| {
        let reach = Reach {
            snap_m: 150.0,
            far_m: [0.0, far],
        };
        let (from, to) = (at(-2500.0, 0.0), at(2500.0, 0.0));
        find_ways(&mesh, &params(), from, to, reach, &[], 1, None, &|_| ())
    };
    assert_eq!(go(0.0).unwrap_err(), NoRoute::NotConnected);
    let r = go(50_000.0).expect("as far as the gap").remove(0);
    assert!(
        (1900.0..3100.0).contains(&r.end_moved_m),
        "{}",
        r.end_moved_m
    );
}

#[test]
fn a_prepared_mesh_needs_no_new_layer() {
    let mesh = meshed(&sea(vec![]));
    let ready = |m: &OpenMesh| m.ready(&params());
    assert!(!ready(&mesh));
    mesh.prepare(&params());
    assert!(ready(&mesh));
    west_to_east(&mesh, &params()).expect("a way");
}

#[test]
fn pleasant_water_does_not_buy_a_far_longer_way() {
    // Straight on: 3.5 m deep. Round the land north of it: 10 m, but twice
    // as far. By the line's own prices the way round is the cheaper.
    let shallow = [
        ("drval1", AttrValue::Float(3.5)),
        ("drval2", AttrValue::Float(4.0)),
    ];
    let mut f = vec![area("LNDARE", 0.0, 0.0, 2000.0, &[])];
    f.push(area("DEPARE", 0.0, -2500.0, 500.0, &shallow));
    f.push(area("DEPARE", -1000.0, -2500.0, 500.0, &shallow));
    f.push(area("DEPARE", 1000.0, -2500.0, 500.0, &shallow));
    let mesh = meshed(&sea(f));
    let (from, to) = (at(-2300.0, -2500.0), at(2300.0, -2500.0));
    let p = LayerParams {
        weights: Weights {
            avoid_depth: 5.0,
            ..params().weights
        },
        ..params()
    };
    let best = find_route(&mesh, &p, from, to, 100.0, &[]).expect("a way");
    assert!(length(&best) < 5000.0, "{} m", length(&best));
}

#[test]
fn a_shallow_channel_between_shoals_beats_a_far_longer_way() {
    // 100 m wide and 3.5 m deep all along, or 2.5 times as far round the land
    // north of it.
    let shallow = [
        ("drval1", AttrValue::Float(3.5)),
        ("drval2", AttrValue::Float(4.0)),
    ];
    let mut f = vec![area("LNDARE", 0.0, 0.0, 2000.0, &[])];
    for i in -4..=4 {
        let east = f64::from(i) * 440.0;
        f.push(area("LNDARE", east, -2225.0, 225.0, &[]));
        f.push(area("LNDARE", east, -2775.0, 225.0, &[]));
        f.push(area("DEPARE", east, -2500.0, 225.0, &shallow));
    }
    let mesh = meshed(&sea(f));
    let (from, to) = (at(-2300.0, -2500.0), at(2300.0, -2500.0));
    let best = find_route(&mesh, &params(), from, to, 100.0, &[]).expect("a way");
    assert!(length(&best) < 5000.0, "{} m", length(&best));
}

#[test]
fn a_passage_far_narrower_than_a_patch_is_not_lost() {
    // Two lands 40 m apart, in cells of 350 m, and no other way.
    let land = |north| area("LNDARE", 0.0, north, 1500.0, &[]);
    let mesh = meshed(&sea(vec![land(1520.0), land(-1520.0)]));
    let found = ways(&mesh, &[], 3).expect("through the gap");
    assert_eq!(found.len(), 1);
    assert!(north_at_centre(&found[0]).abs() < 20.0);
}

#[test]
fn ways_keep_off_what_is_refused() {
    let mesh = meshed(&sea(vec![area("LNDARE", 0.0, 100.0, 1000.0, &[])]));
    let mut avoid = vec![];
    for _ in 0..4 {
        let points = ways(&mesh, &avoid, 1).expect("a way").swap_remove(0).points;
        let layer = mesh.layer(&params());
        let near = |q: &P| layer.net().tris_near(*q, 0.0).into_iter();
        for q in &avoid {
            let t = near(q)
                .find(|t| mesh.mesh.contains(*t, *q))
                .expect("in the mesh");
            let v = mesh.mesh.corners(t);
            let through = |l: &[P]| (0..3).any(|i| crosses(l[0], l[1], v[i], v[(i + 1) % 3]));
            assert!(!points.windows(2).any(through), "through a refused spot");
        }
        let mid = points.len() / 2;
        avoid.push(lerp(points[mid - 1], points[mid], 0.5));
    }
}

#[test]
fn every_way_is_shown_while_it_takes_shape() {
    // An island nearly in the middle: round it either side.
    let mesh = meshed(&sea(vec![area("LNDARE", 0.0, 50.0, 1200.0, &[])]));
    let (from, to) = (at(-2500.0, 0.0), at(2500.0, 0.0));
    let (snap_m, far_m) = (100.0, [0.0; 2]);
    let reach = Reach { snap_m, far_m };
    let shown = |max| {
        let seen = std::sync::Mutex::new(vec![]);
        let show = |ways| seen.lock().unwrap().push(ways);
        let ways = find_ways(&mesh, &params(), from, to, reach, &[], max, None, &show);
        (seen.into_inner().unwrap(), ways.expect("a way"))
    };
    let (seen, ways) = shown(3);
    assert_eq!(ways.len(), 2);
    for way in seen.iter().flatten() {
        assert!(dist(way[0], from) < 1.0 && dist(way[way.len() - 1], to) < 1.0);
    }
    // The best alone, then both; rough first, all but finished last.
    let long = |w: &[P]| w.windows(2).map(|l| dist(l[0], l[1])).sum::<f64>();
    assert_eq!(seen[0].len(), 1);
    let both = seen.iter().find(|s| s.len() == 2).expect("both");
    let last = &seen[seen.len() - 1];
    assert_eq!(last.len(), 2);
    for i in 0..2 {
        assert!(long(&both[i]) >= long(&last[i]) - 50.0);
        assert!((long(&last[i]) - length(&ways[i])).abs() < 50.0);
    }
    // Never more than asked for.
    assert!(shown(1).0.iter().all(|s| s.len() == 1));
}

/// One leg's verdict, for a 2.8 m boat.
fn verdict(cells: &[&Cell], margin: f64, from: P, to: P) -> LegCheck {
    let params = ConstraintParams {
        lateral_margin_m: margin,
        ..boat(2.8)
    };
    RouteCheck::new(cells, &params).legs(&[from, to])[0]
}

/// A chart of 1:`scale` covering `half` metres round `east`.
fn chart(scale: u32, east: f64, half: f64, things: Vec<Feature>) -> Cell {
    let covered = [("CATCOV", AttrValue::Int(1))];
    let mut f = vec![area("M_COVR", east, 0.0, half, &covered)];
    f.extend(things);
    fixtures::cell_of(f, scale)
}

#[test]
fn the_finest_chart_decides() {
    // The coarse one draws land everywhere, the fine one water in the middle.
    let coarse = chart(
        90_000,
        0.0,
        3000.0,
        vec![area("LNDARE", 0.0, 0.0, 3000.0, &[])],
    );
    let fine = chart(12_000, 0.0, 1000.0, vec![depth(0.0, 1000.0, 10.0, 20.0)]);
    let both = [&coarse, &fine];
    let hit = |from, to| verdict(&both, 0.0, at(from, 0.0), at(to, 0.0)).blocked;
    assert!(!hit(-900.0, 900.0));
    // A leg that only just leaves the fine chart is on the coarse one's land.
    assert!(hit(-900.0, 1001.0));
    assert!(!hit(-900.0, 999.0));
    // Where the land begins is the fine chart's edge, not an outline.
    let route = [at(0.0, 0.0), at(1500.0, 0.0)];
    let (_, points) = RouteCheck::new(&both, &boat(2.8)).check(&route);
    assert!((dist(points[0], at(1000.0, 0.0))) < 3.0, "{points:?}");
}

#[test]
fn no_crack_between_two_fine_charts() {
    let coarse = chart(
        90_000,
        0.0,
        3000.0,
        vec![area("LNDARE", 0.0, 0.0, 3000.0, &[])],
    );
    let side = |east: f64| chart(12_000, east, 1000.0, vec![depth(east, 1000.0, 10.0, 20.0)]);
    let (west, near, far) = (side(-1000.0), side(1000.02), side(1001.0));
    let leg = (at(-900.0, -300.0), at(900.0, 200.0));
    assert!(!verdict(&[&coarse, &west, &near], 0.0, leg.0, leg.1).blocked);
    // A metre between them is no crack: nobody but the coarse one knows it.
    assert!(verdict(&[&coarse, &west, &far], 0.0, leg.0, leg.1).blocked);
}

#[test]
fn a_margin_grows_what_blocks() {
    let rock = [("VALSOU", AttrValue::Float(1.0))];
    let (lat, lon) = (LAT + 20.0 * DLAT, LON);
    let long = fixtures::line("SLCONS", LAT - 40.0 * DLAT, LON, &[]);
    let cell = sea(vec![fixtures::point("UWTROC", lat, lon, &rock), long]);
    let hit = |margin| verdict(&[&cell], margin, at(-2000.0, 0.0), at(2000.0, 0.0)).blocked;
    // The rock is 20 m off the leg, the quay 40 m.
    assert!(!hit(0.0) && !hit(18.0) && hit(22.0));
    let south = |margin| verdict(&[&cell], margin, at(-2000.0, -10.0), at(50.0, -10.0)).blocked;
    assert!(!south(28.0) && south(32.0));
}

#[test]
fn a_kept_chart_says_what_the_whole_one_does() {
    let mut whole = strait(vec![depth(0.0, 1000.0, 2.0, 5.0)]);
    let soundings = fixtures::soundg(LAT, LON - 2000.0 * dlon(), &[1.0, 9.0, 40.0]);
    whole.features.push(soundings);
    let name = ("OBJNAM", AttrValue::Str("Somewhere".into()));
    let entry = ("RESTRN", AttrValue::StrList(vec!["7".into()]));
    whole
        .features
        .push(area("RESARE", 2000.0, 500.0, 300.0, &[name, entry]));
    whole.features.push(depth(2000.0, 900.0, 16.0, 20.0));
    let slim = cells::slim(&whole);
    // The deep sounding and the name are gone; the deepest water stops nobody,
    // but a square is made of it.
    whole.features.push(area("SEAARE", 0.0, 0.0, 500.0, &[]));
    assert_eq!(cells::slim(&whole), slim);
    let soundings = slim.features.iter().find(|f| f.acronym == "SOUNDG");
    let left = soundings.and_then(|f| f.geometry.as_ref());
    assert!(matches!(left, Some(crate::model::Geometry::MultiPoint(ps)) if ps.len() == 2));
    assert!(slim.features.iter().all(|f| f.attr("OBJNAM").is_none()));

    let dir = std::env::temp_dir().join(format!("mesh-cells-{}", std::process::id()));
    std::fs::create_dir_all(&dir).expect("dir");
    let (path, charts, key) = (dir.join("x.mesh"), ChartSetIdentity::new("x", 1), [7u8; 32]);
    let kept = [
        ("a".to_string(), vec![]),
        ("b".to_string(), cells::encode(&slim)),
    ];
    store::write_charts(&path, charts, Some(&key), &kept).expect("writes");
    let file = store::open_charts(&path, charts, Some(&key)).expect("opens");
    assert!(file.get("c").expect("reads").is_none());
    assert!(file.get("a").is_err(), "damaged");
    let back = file.get("b").expect("reads").expect("is there");
    assert_eq!(*back, slim);
    assert!(store::open_charts(&path, ChartSetIdentity::new("x", 2), Some(&key)).is_err());
    let _ = std::fs::remove_dir_all(&dir);

    for draft in [0.5, 2.8, 9.0, 14.0] {
        let legs = |cell: &Cell| {
            let ring: Vec<P> = (0..200)
                .map(|i| {
                    at(
                        f64::from(i * 37 % 60 - 30) * 95.0,
                        f64::from(i * 53 % 60 - 30) * 40.0,
                    )
                })
                .collect();
            RouteCheck::new(&[cell], &boat(draft)).check(&ring)
        };
        assert_eq!(legs(&whole), legs(&back), "{draft}");
    }
}

#[test]
fn the_shore_is_as_near_as_it_is() {
    // Many small islands, so bundles and cells are skipped and cut across.
    let isles = (0..60).map(|i| {
        let (x, y) = (f64::from(i * 37 % 60) * 40.0, f64::from(i * 23 % 60) * 40.0);
        area("LNDARE", x - 1200.0, y - 1200.0, 8.0, &[])
    });
    let mesh = meshed(&sea(isles.collect()));
    let layer = mesh.layer(&params());
    let to = |s: &[i32; 4], p: P| {
        let v = s.map(f64::from);
        dist(super::search::nearest_on([v[0], v[1]], [v[2], v[3]], p), p)
    };
    for i in 0..400 {
        let p = at(
            f64::from(i * 71 % 400) * 6.0 - 1200.0,
            f64::from(i * 193 % 400) * 6.0 - 1200.0,
        );
        let nearest = layer.shore.iter().map(|s| to(s, p)).fold(300.0, f64::min);
        assert!((layer.clearance(p, 300.0) - nearest).abs() < 0.1);
        // Knowing how near it is at most changes nothing.
        let near = layer.point_cost_within(p, nearest + 1.0);
        assert!((near.0 - layer.point_cost(p).0).abs() < 1e-3);
    }
}

#[test]
fn a_profile_says_how_deep_it_is_along_a_line() {
    use super::profile::Ground;
    let mesh = meshed(&strait(vec![
        depth(0.0, 1000.0, 3.0, 5.0),
        area("LNDARE", 500.0, 0.0, 100.0, &[]),
    ]));
    let least = |p: &profile::Profile| p.least.expect("a depth").0;
    let north = [at(-2500.0, 600.0), at(-1500.0, 600.0), at(2500.0, 600.0)];
    let p = mesh.profile(&north, 0.0);
    assert_eq!(least(&p), 3.0);
    let (_, spot) = p.least.expect("a depth");
    assert!(dist(spot, at(0.0, 600.0)) < 1000.0, "in the middle square");
    assert!(p.blocked.is_none() && !p.unknown);
    // The ends do not count when asked not to.
    let short = [at(-2500.0, 0.0), at(-900.0, 0.0)];
    assert_eq!(least(&mesh.profile(&short, 0.0)), 3.0);
    assert_eq!(least(&mesh.profile(&short, 300.0)), 10.0);
    assert!(mesh.profile(&short, 900.0).least.is_none());
    // Over the island, and off the chart.
    let over = mesh.profile(&[at(-2500.0, 0.0), at(2500.0, 0.0)], 0.0);
    let hit = over.blocked.expect("the island");
    assert!(dist(hit, at(500.0, 0.0)) < 150.0);
    assert!(!over.unknown);
    let off = mesh.profile(&[at(2500.0, 0.0), at(9000.0, 0.0)], 0.0);
    assert!(off.unknown && least(&off) == 10.0);

    assert_eq!(mesh.ground_at(at(0.0, 0.0)), Ground::Depth(3.0, 5.0));
    assert_eq!(mesh.ground_at(at(500.0, 0.0)), Ground::Never);
    assert_eq!(mesh.ground_at(at(9000.0, 0.0)), Ground::Unknown);
}

#[test]
fn land_is_what_the_finest_chart_calls_land() {
    let rough = chart(
        90_000,
        0.0,
        3000.0,
        vec![area("LNDARE", 0.0, 0.0, 800.0, &[])],
    );
    let fine = chart(10_000, 0.0, 300.0, vec![depth(0.0, 300.0, 5.0, 8.0)]);
    let check = |cells: &[&Cell], east| RouteCheck::new(cells, &boat(2.0)).on_land(at(east, 0.0));
    assert!(check(&[&rough], 0.0));
    assert!(!check(&[&rough, &fine], 0.0));
    assert!(check(&[&rough, &fine], 500.0));
    assert!(!check(&[&rough, &fine], 1500.0));
}

/// Deep water, 2–3 m, land: east of the shallows lies the harbour.
fn shallow_harbour(d1: f64, d2: f64) -> OpenMesh {
    meshed(&strait(vec![depth(0.0, 1000.0, d1, d2)]))
}

#[test]
fn a_harbour_too_shallow_for_the_margin_has_a_gate() {
    let ends = |x: f64| [at(-2500.0, 0.0), at(x, 0.0)];
    let reach = Reach {
        snap_m: 100.0,
        far_m: [0.0; 2],
    };
    let gates = |m: &OpenMesh, x: f64| harbour::gates(m, &params(), 20, ends(x), reach);
    // The boat needs 2.8 m and draws 2.0 m.
    let mesh = shallow_harbour(1.0, 2.5);
    assert_eq!(
        west_to_east(&mesh, &params()).err(),
        Some(NoRoute::NotConnected)
    );
    let [None, Some(gate)] = gates(&mesh, 500.0) else {
        panic!("one gate, at the end");
    };
    let edge = at(-1000.0, 0.0)[0];
    assert!(gate[0] < edge && dist(gate, [edge, gate[1]]) < 60.0);
    find_route(&mesh, &params(), ends(0.0)[0], gate, 1.0, &[]).expect("deep all the way");
    let into = harbour::approach(&mesh, &params(), 20, gate, ends(500.0)[1], reach, &[]);
    assert_eq!(into.expect("a way in")[0].end_moved_m, 0.0);
    // Not where it runs aground, nor where the usual rules have a way.
    assert_eq!(gates(&shallow_harbour(1.0, 1.9), 500.0), [None; 2]);
    assert_eq!(gates(&shallow_harbour(2.0, 5.0), 500.0), [None; 2]);
    assert_eq!(gates(&mesh, -1500.0), [None; 2]);
}

fn open_one(
    path: &std::path::Path,
    chart_set: ChartSetIdentity,
    key: Option<&[u8; 32]>,
) -> Result<std::sync::Arc<OpenMesh>, String> {
    let path = path.to_path_buf();
    store::open(&[store::Source { path, chart_set }], None, key)
}

#[test]
fn squares_on_disk_open_as_one_and_serve_shorter_trips_too() {
    let _alone = ONE_CACHE.lock().unwrap_or_else(|p| p.into_inner());
    let (_, place) = sea_at_a_corner();
    let (lat, lon) = place(0.0, 0.0);
    let deep = [
        ("drval1", AttrValue::Float(10.0)),
        ("drval2", AttrValue::Float(20.0)),
    ];
    let cell = fixtures::cell_of(
        vec![
            fixtures::attributed_area("M_COVR", lat, lon, 3000.0, &[("CATCOV", AttrValue::Int(1))]),
            fixtures::attributed_area("DEPARE", lat, lon, 3000.0, &deep),
        ],
        10_000,
    );
    // What is kept of a chart gives the very same squares.
    let kept = cells::decode(&cells::encode(&cells::slim(&cell))).expect("reads");
    let dir = TempDir::new("squares");
    let c = squares::square_of([cell.extent.xmin, cell.extent.ymin]);
    let mut sources = vec![];
    for (i, s) in [[0, 0], [1, 0], [0, 1], [1, 1]].into_iter().enumerate() {
        let s = [c[0] + s[0], c[1] + s[1]];
        let of = |c: &Cell| build_mesh(extract_square(&[c], s), None).expect("meshes").0;
        let mesh = of(&kept);
        assert_eq!(mesh, of(&cell));
        let path = dir.0.join(format!("{i}.mesh.mivnav"));
        let chart_set = ChartSetIdentity::new(&format!("{s:?}"), 1);
        store::write_mesh(&path, chart_set, None, &mesh).expect("writes");
        sources.push(store::Source { path, chart_set });
    }
    store::clear_cache(true);
    let all = store::open(&sources, None, None).expect("opens");
    assert_whole(&all.mesh);
    let part = store::open(&sources[1..3], None, None).expect("opens");
    assert!(std::sync::Arc::ptr_eq(&all, &part), "nothing is read again");

    // Whether water goes on where what is open ends.
    let ends = [place(-1000.0, -1000.0), place(-300.0, -500.0)].map(|(lat, lon)| {
        let w = lat_lon_to_world(lat, lon);
        [f64::from(w.x), f64::from(w.y)]
    });
    let reach = Reach {
        snap_m: 100.0,
        far_m: [0.0; 2],
    };
    assert!(!may_lead_out(&all, &params(), ends, reach));
    store::clear_cache(true);
    let leads_out = |s: &store::Source| {
        store::clear_cache(true);
        let one = store::open(std::slice::from_ref(s), None, None).expect("opens");
        may_lead_out(&one, &params(), ends, reach)
    };
    assert_eq!(sources.iter().filter(|s| leads_out(s)).count(), 1);
    store::clear_cache(true);

    // Kept open round the boat: used for this boat only, and stays.
    store::open_home(&sources[..3], &params(), 1, None).expect("opens");
    let home = store::opened(&sources[..1], None).expect("looks");
    let home = home.expect("is open");
    let trip = |p: &LayerParams| store::open(&sources[1..3], Some(p), None).expect("opens");
    assert!(std::sync::Arc::ptr_eq(&home, &trip(&params())));
    let other = LayerParams {
        required_dm: 55,
        ..params()
    };
    assert!(!std::sync::Arc::ptr_eq(&home, &trip(&other)));
    store::clear_cache(false);
    assert!(store::has_home() && store::close_home() && !store::has_home());
    assert!(store::opened(&sources[..1], None).expect("looks").is_none());
    assert!(store::open(&[], None, None).is_err());
}

/// The opened mesh is the process's: tests that look at it take turns.
static ONE_CACHE: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// As [`meshed`], but square by square and joined.
fn meshed_in_squares(cells: &[&Cell]) -> Mesh {
    let (mut lo, mut hi) = ([i32::MAX; 2], [i32::MIN; 2]);
    for c in cells {
        lo = [lo[0].min(c.extent.xmin), lo[1].min(c.extent.ymin)];
        hi = [hi[0].max(c.extent.xmax), hi[1].max(c.extent.ymax)];
    }
    let (a, z) = (squares::square_of(lo), squares::square_of(hi));
    let all = (a[0]..=z[0]).flat_map(|x| (a[1]..=z[1]).map(move |y| [x, y]));
    let part = |s| {
        build_mesh(extract_square(cells, s), None)
            .expect("meshes")
            .0
    };
    squares::join(all.map(part).collect())
}

/// Every side has the triangle across as its neighbour, and the other way
/// round; sides without one are only on the outside of the whole.
fn assert_whole(mesh: &Mesh) {
    let (lo, hi) = mesh.bounds();
    let mut area = 0.0;
    for (i, t) in mesh.tris.iter().enumerate() {
        let c = mesh.corners(i as u32);
        area += cross(c[0], c[1], c[2]) / 2.0;
        for k in 0..3 {
            let (a, b) = (t.v[k], t.v[(k + 1) % 3]);
            if t.n[k] == NONE {
                let (p, q) = (mesh.p(a), mesh.p(b));
                let outside = (0..2).any(|k| p[k] == q[k] && (p[k] == lo[k] || p[k] == hi[k]));
                assert!(outside, "a gap at {p:?} {q:?}");
                continue;
            }
            let o = &mesh.tris[t.n[k] as usize];
            let back = (0..3).any(|j| o.n[j] == i as u32 && o.v[j] == b && o.v[(j + 1) % 3] == a);
            assert!(back, "neighbours disagree");
        }
    }
    let all = (hi[0] - lo[0]) * (hi[1] - lo[1]);
    assert!((area / all - 1.0).abs() < 1e-9, "{area} of {all}");
}

/// A sea with its middle where four squares meet, 6 km across.
fn sea_at_a_corner() -> (P, impl Fn(f64, f64) -> (f64, f64)) {
    let here = at(0.0, 0.0);
    let corner = here.map(|v| (v / f64::from(squares::SIDE)).round() * f64::from(squares::SIDE));
    let lat = crate::coords::worldy_to_lat(corner[1] as i32);
    let lon = crate::coords::worldx_to_lon(corner[0] as i32);
    let place = move |east: f64, north: f64| {
        (
            lat + north * DLAT,
            lon + east * DLAT / lat.to_radians().cos(),
        )
    };
    (corner, place)
}

#[test]
fn squares_join_into_one_mesh_without_a_trace() {
    let (_, place) = sea_at_a_corner();
    let thing = |class, east, north, half, attrs: &[(&str, AttrValue)]| {
        let (lat, lon) = place(east, north);
        fixtures::attributed_area(class, lat, lon, half, attrs)
    };
    let deep = [
        ("drval1", AttrValue::Float(10.0)),
        ("drval2", AttrValue::Float(20.0)),
    ];
    let covered = [("CATCOV", AttrValue::Int(1))];
    // Two countries' charts, the finer over the middle, an island and a shoal
    // across the lines between the squares.
    let coarse = fixtures::cell_of(
        vec![
            thing("M_COVR", 0.0, 0.0, 3000.0, &covered),
            thing("DEPARE", 0.0, 0.0, 3000.0, &deep),
            thing("LNDARE", 0.0, 0.0, 500.0, &[]),
        ],
        90_000,
    );
    let shoal = [
        ("drval1", AttrValue::Float(1.0)),
        ("drval2", AttrValue::Float(2.0)),
    ];
    let fine = fixtures::cell_of(
        vec![
            thing("M_COVR", 437.0, 100.0, 1000.0, &covered),
            thing("DEPARE", 437.0, 100.0, 1000.0, &deep),
            thing("LNDARE", 30.0, 45.0, 333.0, &[]),
            thing("DEPARE", 700.0, 20.0, 201.0, &shoal),
        ],
        10_000,
    );
    let cells = [&coarse, &fine];
    let joined = meshed_in_squares(&cells);
    assert_whole(&joined);

    let joined = OpenMesh::new(joined);
    let whole = OpenMesh::new(build_mesh(extract(&cells), None).expect("meshes").0);
    let ends = [
        ((-2500.0, 40.0), (2500.0, -30.0)),
        ((-2000.0, 2000.0), (1900.0, -2100.0)),
        ((60.0, 2500.0), (-50.0, -2500.0)),
        ((0.0, 2500.0), (0.0, -2500.0)),
    ];
    for (a, b) in ends {
        let world = |(e, n): (f64, f64)| {
            let (lat, lon) = place(e, n);
            let w = lat_lon_to_world(lat, lon);
            [f64::from(w.x), f64::from(w.y)]
        };
        let go = |m| find_route(m, &params(), world(a), world(b), 100.0, &[]).expect("a way");
        let (one, other) = (go(&joined), go(&whole));
        let legs = RouteCheck::new(&cells, &boat(2.8)).legs(&one.points);
        assert!(legs.iter().all(|l| !l.blocked));
        assert!(
            (one.worth_m / other.worth_m - 1.0).abs() < 0.01,
            "{a:?}: {} m in squares, {} m whole",
            one.worth_m,
            other.worth_m
        );
        assert!(
            one.points.len() <= other.points.len() + 1,
            "{:?} {:?}",
            one.points,
            other.points
        );
    }
}

#[test]
fn the_rough_way_goes_round_land() {
    // Three by three squares of water; the middle one is land but for a
    // shallow channel from west to east.
    use super::passage::way;
    let s = f64::from(squares::SIDE);
    let mid = |x: i32, y: i32| [(f64::from(x) + 0.5) * s, (f64::from(y) + 0.5) * s];
    let mut map = std::collections::HashMap::new();
    for (x, y) in (0..9).map(|i| (i % 3, i / 3)) {
        map.insert([x, y], vec![(0, u64::MAX), (1, u64::MAX)]);
    }
    map.insert([1, 1], vec![(0, 1 << 8 | 1 << 24)]);
    let go = |level, a, b| way(&map, level, |_| 1.0, a, b).expect("a way");
    let across = go(0, mid(0, 1), mid(2, 1));
    assert_eq!(across, [[0, 1], [1, 1], [2, 1]]);
    let round = go(1, mid(0, 1), mid(2, 1));
    assert!(round.len() == 5 && !round.contains(&[1, 1]), "{round:?}");
    // Nothing joins the north side to it.
    assert!(!go(0, mid(1, 0), mid(1, 2)).contains(&[1, 1]));
    assert_eq!(go(0, mid(1, 0), mid(1, 0)), [[1, 0]]);
    assert!(way(&map, 0, |_| 1.0, mid(0, 0), mid(5, 5)).is_none());
    let heavy = |s| if s == [1, 1] { 9.0 } else { 1.0 };
    let light = way(&map, 0, heavy, mid(0, 1), mid(2, 1)).expect("a way");
    assert!(!light.contains(&[1, 1]));

    // Straight on is worth a look as well as the way round, and nothing far
    // behind either end is.
    use super::passage::worth_opening;
    for x in 3..12 {
        map.insert([x, 1], vec![(0, u64::MAX), (1, u64::MAX)]);
    }
    let all: Vec<_> = map.into_iter().collect();
    let useful = worth_opening(&all, mid(0, 1), mid(2, 1), 1.1);
    let some = useful.some;
    assert!(round.iter().chain(&across).all(|s| some.contains(s)));
    assert!(!some.contains(&[6, 1]), "{some:?}");
    assert!(round.iter().all(|s| useful.must.contains(s)));
    assert!(useful.bound_m.is_finite());
}

#[test]
fn a_square_knows_what_water_joins_on_its_edge() {
    let (_, place) = sea_at_a_corner();
    let (lat, lon) = place(0.0, 0.0);
    let deep = |d: f64| {
        [
            ("drval1", AttrValue::Float(d)),
            ("drval2", AttrValue::Float(20.0)),
        ]
    };
    let sides_with = |d: f64| {
        let cell = fixtures::cell_of(
            vec![
                fixtures::attributed_area(
                    "M_COVR",
                    lat,
                    lon,
                    3000.0,
                    &[("CATCOV", AttrValue::Int(1))],
                ),
                fixtures::attributed_area("DEPARE", lat, lon, 3000.0, &deep(d)),
            ],
            10_000,
        );
        // The square north-west of the corner: water at the south end of its
        // east side and the east end of its south side.
        let s = squares::square_of([cell.extent.xmin, cell.extent.ymin]);
        super::passage::sides(
            &build_mesh(extract_square(&[&cell], s), None)
                .expect("meshes")
                .0,
        )
    };
    let places = 1 << 31 | 1 << 63;
    let found = sides_with(12.0);
    assert_eq!(found.iter().map(|w| w.0).collect::<Vec<_>>(), [0, 1]);
    assert!(found.iter().all(|w| w.1 & places == places), "{found:x?}");
    assert!(found
        .iter()
        .all(|w| w.1 & !(0xffff << 16 | 0xffff << 48) == 0));
    assert_eq!(sides_with(5.0).len(), 1);
    assert!(sides_with(1.0).is_empty());
}

#[test]
fn metres_per_unit_are_those_of_the_projection() {
    let world = lat_lon_to_world(0.0, 180.0).x as f64 - lat_lon_to_world(0.0, -180.0).x as f64;
    for i in 0..1700 {
        let lat = -84.95 + f64::from(i) * 0.1;
        let right = 40_075_016.686 / world.abs() * lat.to_radians().cos();
        let got = metres_per_unit(f64::from(lat_lon_to_world(lat, 0.0).y));
        assert!((got / right - 1.0).abs() < 1e-6, "{lat}: {got} {right}");
    }
}

mod sailing {
    use std::cmp::Reverse;
    use std::collections::{BinaryHeap, HashMap};

    use super::super::weather::{By, Handling, Polar, Side, Weather, Wind};
    use super::*;

    const HALF: f64 = 15_000.0;

    /// Deep water 30 km across with an island in the middle.
    fn big_sea() -> OpenMesh {
        let f = vec![
            area("M_COVR", 0.0, 0.0, HALF, &[("CATCOV", AttrValue::Int(1))]),
            depth(0.0, HALF, 20.0, 40.0),
            area("LNDARE", 1500.0, 1000.0, 2500.0, &[]),
        ];
        meshed(&fixtures::cell_of(f, 100_000))
    }

    fn polar() -> Polar {
        let row = |k: f64| {
            [0.0, 0.1, 3.4, 4.2, 5.3, 4.9, 3.7, 3.1]
                .map(|v| v * k)
                .to_vec()
        };
        let angles = vec![0.0, 30.0, 38.0, 45.0, 90.0, 120.0, 150.0, 180.0];
        Polar::new(vec![6.0, 20.0], angles, vec![row(1.0), row(1.6)]).unwrap()
    }

    /// `from(east, north, hours)`: degrees the wind comes from, and knots.
    fn weather(from: impl Fn(f64, f64, f64) -> (f64, f64), tack_s: f64) -> Weather {
        let (lo, hi) = (at(-HALF, HALF), at(HALF, -HALF));
        const N: usize = 13;
        let step = [0, 1].map(|k| (hi[k] - lo[k]) / (N - 1) as f64);
        let mut blows = vec![];
        for h in 0..25 {
            for y in 0..N {
                for x in 0..N {
                    let share = |i: usize| i as f64 / (N - 1) as f64 * 2.0 - 1.0;
                    let (deg, kn) = from(share(x) * HALF, -share(y) * HALF, f64::from(h));
                    let (s, c) = deg.to_radians().sin_cos();
                    let v = kn * 1852.0 / 3600.0;
                    blows.push([(-s * v) as f32, (c * v) as f32]);
                }
            }
        }
        let times = (0..25).map(|h| f64::from(h) * 3600.0).collect();
        let wind = Wind::new(lo, step, [N, N], times, blows).unwrap();
        let by = Handling {
            motor_kn: 5.0,
            motor_below_kn: 0.5,
            tack_s,
            start_s: 0.0,
            engine_hour: 1.0,
            most_kn: 99.0,
            most_beating_kn: 99.0,
        };
        Weather::new(wind, &polar(), by, 5.0, 0.0)
    }

    fn sail(mesh: &OpenMesh, w: &Weather, a: P, b: P) -> MeshRoute {
        let reach = Reach {
            snap_m: 150.0,
            far_m: [0.0; 2],
        };
        let found = find_ways(mesh, &params(), a, b, reach, &[], 1, Some(w), &|_| ());
        found.expect("a way").swap_remove(0)
    }

    fn tacks(w: &Weather, line: &MeshRoute) -> usize {
        let sailed = w.along(&line.points, &line.engine);
        let right: Vec<bool> = sailed
            .iter()
            .filter_map(|s| Some(s.wind?.1 > 0.0))
            .collect();
        right.windows(2).filter(|r| r[0] != r[1]).count()
    }

    /// Hours to `b` by trying every course from every spot of a fine grid at
    /// the time the boat is there.
    fn by_all_means(mesh: &OpenMesh, w: &Weather, a: P, b: P, tack_s: f64) -> f64 {
        const STEP: f64 = 500.0;
        let layer = mesh.layer(&params());
        let none = search::Ids::default();
        let search = search::Search::new(&layer, &none);
        let unit = STEP / metres_per_unit(a[1]);
        let spot = |c: [i32; 2]| [a[0] + f64::from(c[0]) * unit, a[1] + f64::from(c[1]) * unit];
        let gcd = |mut x: i32, mut y: i32| {
            while y != 0 {
                (x, y) = (y, x % y);
            }
            x.abs()
        };
        let all = (-6..=6).flat_map(|x| (-6..=6).map(move |y| [x, y]));
        let moves: Vec<[i32; 2]> = all.filter(|m| gcd(m[0], m[1]) == 1).collect();
        let goal = [0, 1].map(|k| ((b[k] - a[k]) / unit).round() as i32);
        let mut best: HashMap<([i32; 2], u8), f64> = HashMap::new();
        let mut heap = BinaryHeap::from([(Reverse(0u64), [0, 0], 2u8)]);
        best.insert(([0, 0], 2), 0.0);
        while let Some((Reverse(ms), c, side)) = heap.pop() {
            let t = best[&(c, side)];
            if ms > (t * 1000.0) as u64 {
                continue;
            }
            if c == goal {
                return t / 3600.0;
            }
            let from = spot(c);
            let Some(tri) = mesh.find(from) else { continue };
            for m in &moves {
                let next = [c[0] + m[0], c[1] + m[1]];
                let to = spot(next);
                if layer.open[tri as usize] == 0 || search.glide(from, tri, to, f64::MAX).is_none()
                {
                    continue;
                }
                let on = u8::from(w.side(from, to, t, By::Sail) == Side::Starboard);
                let tack = if on != side && side != 2 { tack_s } else { 0.0 };
                let there = t + tack + w.slowness(from, to, t + tack, By::Sail).1;
                let known = best.entry((next, on)).or_insert(f64::MAX);
                if there < *known {
                    *known = there;
                    heap.push((Reverse((there * 1000.0) as u64), next, on));
                }
            }
        }
        f64::MAX
    }

    #[test]
    fn nearly_as_fast_as_by_trying_everything() {
        let mesh = big_sea();
        let ends = [
            (at(0.0, -13_000.0), at(2000.0, 13_000.0)),
            (at(-12_000.0, 0.0), at(12_000.0, 3000.0)),
        ];
        type Blows = fn(f64, f64, f64) -> (f64, f64);
        let winds: [(&str, Blows); 5] = [
            ("steady", |_, _, _| (0.0, 12.0)),
            ("veers", |_, _, h| (-30.0 + 15.0 * h, 12.0)),
            ("more in the east", |e, _, _| (10.0, 10.0 + e / 2000.0)),
            ("bends", |_, n, _| (20.0 + n / 500.0, 10.0)),
            ("from behind", |_, _, _| (180.0, 14.0)),
        ];
        for (name, blows) in winds {
            for (i, (a, b)) in ends.into_iter().enumerate() {
                let w = weather(blows, 60.0);
                let line = sail(&mesh, &w, a, b);
                let ours = w.along(&line.points, &line.engine).last().unwrap().until / 3600.0;
                let best = by_all_means(&mesh, &w, a, b, 60.0);
                assert!(ours < best * 1.02, "{name} {i}: {ours} {best}");
            }
        }
    }

    #[test]
    fn a_course_when_leaving_later() {
        let mesh = big_sea();
        let w = weather(|_, _, h| (-30.0 + 15.0 * h, 8.0 + h / 2.0), 60.0);
        let (a, b) = (at(0.0, -13_000.0), at(2000.0, 13_000.0));
        let now = sail(&mesh, &w, a, b);
        let later = [0.0, 3.0, 6.0].map(|h| w.leaving(h * 3600.0));
        let all = leaving_at(&mesh, &params(), &now.course, &later, 3).expect("a course");
        let line = w.along(&now.points, &now.engine);
        let takes = line.last().unwrap().until;
        assert!(
            (all[0].takes / takes - 1.0).abs() < 0.01,
            "{} {takes}",
            all[0].takes
        );
        assert_eq!(all[0].tacks, tacks(&w, &now));
        for (got, w) in all.iter().zip(&later) {
            let new = sail(&mesh, w, a, b);
            let takes = w.along(&new.points, &new.engine).last().unwrap().until;
            // The wind has gone round: a course made for it is better.
            assert!(
                (0.98..1.1).contains(&(got.takes / takes)),
                "{} {takes}",
                got.takes
            );
        }
        let island = [a, at(2000.0, 1750.0), b];
        assert!(leaving_at(&mesh, &params(), &island, &later, 1).is_none());
    }

    #[test]
    fn dear_tacks_are_few() {
        let mesh = big_sea();
        let (a, b) = (at(-6000.0, -13_000.0), at(-6000.0, 13_000.0));
        let count = |tack_s| {
            let w = weather(|_, _, _| (0.0, 12.0), tack_s);
            tacks(&w, &sail(&mesh, &w, a, b))
        };
        let (cheap, dear) = (count(10.0), count(300.0));
        assert!((1..=3).contains(&dear) && dear <= cheap, "{cheap} {dear}");
    }

    /// Two calms on the way, with a little wind between them.
    #[test]
    fn one_long_run_under_engine_not_two() {
        let mesh = big_sea();
        let (a, b) = (at(-9000.0, -13_500.0), at(-9000.0, 13_500.0));
        let runs = |start_s: f64| {
            let calm = |n: f64| (n.abs() - 6000.0).abs() < 2600.0;
            let blows = |_: f64, n: f64, _: f64| (90.0, if calm(n) { 1.0 } else { 9.0 });
            let mut w = weather(blows, 60.0);
            w.set_engine(3.0, start_s);
            let engine = sail(&mesh, &w, a, b).engine;
            let on = |i: usize| engine[i] && (i == 0 || !engine[i - 1]);
            (0..engine.len()).filter(|i| on(*i)).count()
        };
        assert_eq!((runs(0.0), runs(1800.0)), (2, 1));
    }

    /// A boat as fast on every course is routed as without any wind.
    #[test]
    fn no_wind_no_difference() {
        let mesh = big_sea();
        let (a, b) = (at(0.0, -13_000.0), at(2000.0, 13_000.0));
        let nowhere = Wind::new(
            [0.0; 2],
            [1.0; 2],
            [2, 2],
            vec![0.0, 1.0],
            vec![[0.0; 2]; 8],
        );
        let by = Handling {
            motor_kn: 5.0,
            motor_below_kn: 0.0,
            tack_s: 60.0,
            start_s: 0.0,
            engine_hour: 1.0,
            most_kn: 99.0,
            most_beating_kn: 99.0,
        };
        let same = Polar::new(vec![1.0, 2.0], vec![0.0, 180.0], vec![vec![5.0; 2]; 2]);
        let w = Weather::new(nowhere.unwrap(), &same.unwrap(), by, 5.0, 0.0);
        let still = {
            let reach = Reach {
                snap_m: 150.0,
                far_m: [0.0; 2],
            };
            find_ways(&mesh, &params(), a, b, reach, &[], 1, None, &|_| ()).unwrap()
        };
        assert_eq!(sail(&mesh, &w, a, b).points, still[0].points);
    }
}
