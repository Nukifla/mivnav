// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! Python bindings of the mesh router ([`crate::routing::mesh`]).

use std::collections::HashMap;
use std::panic::resume_unwind;
use std::path::PathBuf;
use std::sync::mpsc::channel;
use std::sync::Arc;

use pyo3::exceptions::PyValueError;
use pyo3::prelude::*;
use pyo3::types::{PyBytes, PyDict};
use rayon::prelude::*;

use super::{artifact_key_arg, artifact_status_dict, parse_iala_region, Cell, PyProgress};
use crate::coords::{lat_lon_to_world, worldx_to_lon, worldy_to_lat};
use crate::mivnav::{BuildProgress, ChartSetIdentity};
use crate::model;
use crate::routing::mesh::cells::{self, DEEPEST_M};
use crate::routing::mesh::harbour::{approach, gates};
use crate::routing::mesh::profile::Ground;
use crate::routing::mesh::store::Source;
use crate::routing::mesh::{
    self, passage, squares, store, LayerParams, NoRoute, Pull, Reach, Reason, RouteCheck, Weights,
    What, P,
};
use crate::routing::{CatzocMode, ConstraintParams};

pub(super) fn register(m: &Bound<'_, PyModule>) -> PyResult<()> {
    m.add_class::<MeshCell>()?;
    m.add_class::<MeshCheck>()?;
    m.add_function(wrap_pyfunction!(mesh_cells, m)?)?;
    m.add_function(wrap_pyfunction!(mesh_slim, m)?)?;
    m.add_function(wrap_pyfunction!(mesh_keep_charts, m)?)?;
    m.add_function(wrap_pyfunction!(mesh_squares, m)?)?;
    m.add_function(wrap_pyfunction!(mesh_square_box, m)?)?;
    m.add_function(wrap_pyfunction!(mesh_square, m)?)?;
    m.add_function(wrap_pyfunction!(mesh_status, m)?)?;
    m.add_function(wrap_pyfunction!(mesh_square_sides, m)?)?;
    m.add_function(wrap_pyfunction!(mesh_sea_way, m)?)?;
    m.add_function(wrap_pyfunction!(mesh_worth_opening, m)?)?;
    m.add_function(wrap_pyfunction!(mesh_route, m)?)?;
    m.add_function(wrap_pyfunction!(mesh_profile, m)?)?;
    m.add_function(wrap_pyfunction!(mesh_not_ready, m)?)?;
    m.add_function(wrap_pyfunction!(mesh_make_ready, m)?)?;
    m.add_function(wrap_pyfunction!(mesh_open_home, m)?)?;
    m.add_function(wrap_pyfunction!(mesh_has_home, m)?)?;
    m.add_class::<MeshBoat>()?;
    m.add_function(wrap_pyfunction!(mesh_cache_clear, m)?)
}

fn world((lon, lat): (f64, f64)) -> P {
    let w = lat_lon_to_world(lat, lon);
    [w.x as f64, w.y as f64]
}

fn lonlat(p: P) -> (f64, f64) {
    (
        worldx_to_lon(p[0].round() as i32),
        worldy_to_lat(p[1].round() as i32),
    )
}

/// A mesh or charts file and what it must have been made from: path, id,
/// sequence.
type File = (PathBuf, String, u64);

fn sources(files: Vec<File>) -> Vec<Source> {
    let one = |(path, id, sequence): File| Source {
        path,
        chart_set: ChartSetIdentity::new(&id, sequence),
    };
    files.into_iter().map(one).collect()
}

/// What the mesh router reads of a cell, as bytes for [`mesh_keep_charts`]:
/// the cell itself, far bigger, can go.
#[pyfunction]
fn mesh_slim<'py>(py: Python<'py>, cell: PyRef<'_, Cell>) -> Bound<'py, PyBytes> {
    let model = cell.tiler.cell();
    PyBytes::new(py, &py.detach(|| cells::encode(&cells::slim(model))))
}

/// Keep the `charts` of a set, `(name, mesh_slim(cell))` each, in one file at
/// `path`, sealed under `key`: squares are built from it ([`mesh_square`]) and
/// routes checked against it ([`mesh_cells`]). Returns its size.
#[pyfunction]
#[pyo3(signature = (path, chart_set_id, chart_set_sequence, charts, key=None))]
fn mesh_keep_charts(
    py: Python<'_>,
    path: PathBuf,
    chart_set_id: &str,
    chart_set_sequence: u64,
    charts: Vec<(String, Vec<u8>)>,
    key: Option<Vec<u8>>,
) -> PyResult<u64> {
    let key = artifact_key_arg(key)?;
    let identity = ChartSetIdentity::new(chart_set_id, chart_set_sequence);
    py.detach(|| {
        store::write_charts(&path, identity, key.as_ref(), &charts)?;
        Ok(std::fs::metadata(&path)?.len())
    })
}

/// The squares of the map that a box of `(lon, lat)` corners reaches into.
#[pyfunction]
fn mesh_squares(west: f64, south: f64, east: f64, north: f64) -> Vec<(i32, i32)> {
    let [a, z] = [(west, north), (east, south)].map(|p| {
        let w = lat_lon_to_world(p.1, p.0);
        squares::square_of([w.x, w.y])
    });
    (a[0]..=z[0])
        .flat_map(|x| (a[1]..=z[1]).map(move |y| (x, y)))
        .collect()
}

/// Its west, south, east and north side, in degrees.
#[pyfunction]
fn mesh_square_box(square: (i32, i32)) -> (f64, f64, f64, f64) {
    let [lo, hi] = squares::corners([square.0, square.1]);
    (
        worldx_to_lon(lo[0]),
        worldy_to_lat(hi[1]),
        worldx_to_lon(hi[0]),
        worldy_to_lat(lo[1]),
    )
}

/// Build one square of the map and publish it at `out`, sealed under `key`.
/// `charts`: files of [`mesh_keep_charts`], each with the names of its cells
/// that reach into the square; the finest chart wins, whichever set it is of.
/// Squares of the same charts fit together. Releases the GIL; `progress` as
/// for `mivnav_build_artifact`. Returns what it made.
#[pyfunction]
#[pyo3(signature = (out, square, charts, *, progress=None, key=None))]
fn mesh_square<'py>(
    py: Python<'py>,
    out: File,
    square: (i32, i32),
    charts: Vec<(File, Vec<String>)>,
    progress: Option<Py<PyAny>>,
    key: Option<Vec<u8>>,
) -> PyResult<Bound<'py, PyDict>> {
    let key = artifact_key_arg(key)?;
    let (path, id, sequence) = out;
    let identity = ChartSetIdentity::new(&id, sequence);
    let sink = progress.map(|cb| PyProgress { cb });
    let stats = py.detach(|| {
        let mut cells: Vec<(u32, String, String, model::Cell)> = vec![];
        for ((path, set, sequence), names) in charts {
            let from = ChartSetIdentity::new(&set, sequence);
            let file = store::open_charts(&path, from, key.as_ref())
                .map_err(|e| PyValueError::new_err(format!("{set}: {e}")))?;
            let read: Vec<_> = names.into_par_iter().map(|n| (file.read(&n), n)).collect();
            for (cell, name) in read {
                let cell = cell
                    .map_err(|e| PyValueError::new_err(e.to_string()))?
                    .ok_or_else(|| PyValueError::new_err(format!("{set} keeps no chart {name}")))?;
                cells.push((cell.meta.compilation_scale, set.clone(), name, cell));
            }
        }
        // Every square must rank its charts alike.
        cells.sort_by(|a, b| (a.0, &a.1, &a.2).cmp(&(b.0, &b.1, &b.2)));
        let models: Vec<&model::Cell> = cells.iter().map(|c| &c.3).collect();
        let input = mesh::extract_square(&models, [square.0, square.1]);
        drop(models);
        drop(cells);
        let progress = sink.as_ref().map(|p| p as &dyn BuildProgress);
        let (built, stats) = mesh::build_mesh(input, progress).map_err(PyValueError::new_err)?;
        store::write_mesh(&path, identity, key.as_ref(), &built)?;
        PyResult::Ok(stats)
    })?;
    let d = PyDict::new(py);
    d.set_item("bytes", std::fs::metadata(&path)?.len())?;
    d.set_item("polygons", stats.polygons)?;
    d.set_item("triangles", stats.triangles)?;
    d.set_item("marks", stats.marks)?;
    d.set_item("dropped_edges", stats.dropped_edges)?;
    Ok(d)
}

/// Which places on the edge of a square ([`mesh_square`]'s file) are joined by
/// water, for [`mesh_sea_way`].
#[pyfunction]
#[pyo3(signature = (square, key=None))]
fn mesh_square_sides(square: File, key: Option<Vec<u8>>) -> PyResult<Vec<(u8, u64)>> {
    let key = artifact_key_arg(key)?;
    let source = sources(vec![square]).remove(0);
    store::read_sides(&source, key.as_ref()).map_err(PyValueError::new_err)
}

/// The squares the shortest way by sea passes, from one `(lon, lat)` to
/// another; none when water does not join them. `deep`: only by open water, 10
/// m and more, else by any that is 2 m deep. With each square, how many times
/// longer than it is to count it. Rough: what a boat can really do is
/// [`mesh_route`]'s to say.
#[pyfunction]
fn mesh_sea_way(
    py: Python<'_>,
    squares: Vec<((i32, i32), f64, Vec<(u8, u64)>)>,
    start: (f64, f64),
    end: (f64, f64),
    deep: bool,
) -> Vec<(i32, i32)> {
    let weights: HashMap<_, _> = squares.iter().map(|(s, w, _)| ([s.0, s.1], *w)).collect();
    let map = squares
        .into_iter()
        .map(|(s, _, w)| ([s.0, s.1], w))
        .collect();
    let weight = |s| weights.get(&s).map_or(1.0, |w| w.max(0.0));
    py.detach(|| passage::way(&map, u8::from(deep), weight, world(start), world(end)))
        .into_iter()
        .flatten()
        .map(|s| (s[0], s[1]))
        .collect()
}

/// What a trip from one `(lon, lat)` to another may have a use for, by what
/// [`mesh_square_sides`] says of each square of the map: `(some, must,
/// bound_m)`. `some`: the squares by which a way, by water 2 m deep, could be
/// at most `dearer` times as long as the one by open water; `must`: those on
/// ways no longer than that one. No way outside `some` is shorter than
/// `bound_m`.
#[pyfunction]
#[allow(clippy::type_complexity)]
fn mesh_worth_opening(
    py: Python<'_>,
    squares: Vec<((i32, i32), Vec<(u8, u64)>)>,
    start: (f64, f64),
    end: (f64, f64),
    dearer: f64,
) -> (Vec<(i32, i32)>, Vec<(i32, i32)>, f64) {
    let map: Vec<_> = squares.into_iter().map(|(s, w)| ([s.0, s.1], w)).collect();
    let found = py.detach(|| passage::worth_opening(&map, world(start), world(end), dearer));
    let pairs = |all: Vec<squares::Square>| all.into_iter().map(|s| (s[0], s[1])).collect();
    (pairs(found.some), pairs(found.must), found.bound_m)
}

/// `mivnav_artifact_status` for a mesh file: the same dict.
#[pyfunction]
#[pyo3(signature = (path, chart_set_id, chart_set_sequence, key=None))]
fn mesh_status<'py>(
    py: Python<'py>,
    path: PathBuf,
    chart_set_id: &str,
    chart_set_sequence: u64,
    key: Option<Vec<u8>>,
) -> PyResult<Bound<'py, PyDict>> {
    let identity = ChartSetIdentity::new(chart_set_id, chart_set_sequence);
    artifact_status_dict(py, path, identity, key, &store::MESH_VERSIONS)
}

/// Decimetres; up, so that no water is taken that the check then finds too
/// shallow.
fn need_dm(m: f64) -> i16 {
    (m * 10.0 - 1e-5).ceil().clamp(-990.0, 9980.0) as i16
}

/// A boat and its preferences, as [`mesh_route`] takes them.
#[pyclass(module = "chartcore", frozen)]
struct MeshBoat(LayerParams);

#[pymethods]
impl MeshBoat {
    #[new]
    #[pyo3(signature = (
        *, required_depth_m, required_air_draft_m, lateral_margin_m, allow_restricted_entry,
        iala_region, avoid_depth_m, avoid_depth_weight, prefer_depth_m, prefer_depth_weight,
        shallow_avoidance_radius_m, shallow_avoidance_weight, buoyage_avoidance_radius_m,
        buoyage_avoidance_weight, tss_avoidance_weight, caution_area_avoidance_weight,
        low_confidence_survey_avoidance_weight, turn_m,
    ))]
    #[allow(clippy::too_many_arguments)]
    fn new(
        required_depth_m: f64,
        required_air_draft_m: f64,
        lateral_margin_m: f64,
        allow_restricted_entry: bool,
        iala_region: &str,
        avoid_depth_m: f64,
        avoid_depth_weight: f64,
        prefer_depth_m: f64,
        prefer_depth_weight: f64,
        shallow_avoidance_radius_m: f64,
        shallow_avoidance_weight: f64,
        buoyage_avoidance_radius_m: f64,
        buoyage_avoidance_weight: f64,
        tss_avoidance_weight: f64,
        caution_area_avoidance_weight: f64,
        low_confidence_survey_avoidance_weight: f64,
        turn_m: f64,
    ) -> MeshBoat {
        let dm = |m: f64| (m * 10.0).round().clamp(-990.0, 9980.0) as i16;
        MeshBoat(LayerParams {
            required_dm: need_dm(required_depth_m),
            air_dm: (required_air_draft_m > 0.0).then(|| dm(required_air_draft_m)),
            avoid_dm: need_dm(avoid_depth_m),
            prefer_dm: need_dm(prefer_depth_m),
            lateral_margin_m,
            allow_restricted: allow_restricted_entry,
            relaxed: false,
            iala_region: parse_iala_region(iala_region),
            weights: Weights {
                tss: tss_avoidance_weight,
                caution: caution_area_avoidance_weight,
                survey: low_confidence_survey_avoidance_weight,
                avoid_depth: avoid_depth_weight,
                prefer_depth: prefer_depth_weight,
                shoal: shallow_avoidance_weight,
                shoal_radius_m: shallow_avoidance_radius_m,
                buoy: buoyage_avoidance_weight,
                buoy_radius_m: buoyage_avoidance_radius_m,
                turn_m,
            },
        })
    }
}

/// Which of these squares of the map, `(file, square)`, this boat's water is
/// not kept for: their places in the list.
#[pyfunction]
#[pyo3(signature = (squares, boat, *, key=None))]
fn mesh_not_ready(
    py: Python<'_>,
    squares: Vec<(File, (i32, i32))>,
    boat: PyRef<'_, MeshBoat>,
    key: Option<Vec<u8>>,
) -> PyResult<Vec<usize>> {
    let key = artifact_key_arg(key)?;
    let (files, at): (Vec<File>, Vec<(i32, i32)>) = squares.into_iter().unzip();
    let at = at.into_iter().map(|(x, y)| [x, y]);
    let squares: Vec<_> = sources(files).into_iter().zip(at).collect();
    let params = boat.0;
    Ok(py.detach(|| store::not_ready(&squares, &params, key.as_ref())))
}

/// Work out this boat's water on the squares `wanted` ahead of any trip and
/// keep it on disk, sealed under `key`: a trip then only reads it. `squares`:
/// the files of those and of all round them. The mesh routes use stays open.
/// Returns how many of them are kept now.
#[pyfunction]
#[pyo3(signature = (squares, wanted, boat, *, key=None))]
fn mesh_make_ready(
    py: Python<'_>,
    squares: Vec<File>,
    wanted: Vec<(i32, i32)>,
    boat: PyRef<'_, MeshBoat>,
    key: Option<Vec<u8>>,
) -> PyResult<usize> {
    let key = artifact_key_arg(key)?;
    let squares = sources(squares);
    let wanted: Vec<_> = wanted.into_iter().map(|(x, y)| [x, y]).collect();
    let params = boat.0;
    py.detach(|| store::make_ready(&squares, &wanted, &params, key.as_ref()))
        .map_err(PyValueError::new_err)
}

/// Search the map made of `squares` (files of [`mesh_square`]) for up to `max_ways` ways there, different in
/// kind (either side of an island, not of a buoy), best first. Points are
/// `(lon, lat)`.
///
/// Returns a dict: `ways`, each a dict of `waypoints`, `worth_m` (its
/// length and some of what makes the water unpleasant: what the ways are
/// ranked by),
/// `relaxed` (it had to consider water that only may be deep enough),
/// `start_snap_m`, `end_snap_m` — or, without a route, `no_route`: `"not_connected"` or `"blocked"`, and
/// `elsewhere`: there may be one by squares that are not open. `ValueError` with
/// the reason when the file cannot be used.
///
/// An end moves to usable water at most `snap_m` away; `reach_m` (start, end)
/// when there is no way otherwise and the charts say nobody can go there.
///
/// `max_ways=0` only gets the mesh ready for this boat, so the next route is
/// found at once; the points are not looked at.
///
/// `sketch(ways)` is called with the ways as they take shape, many times:
/// the likely best first, each rough at first. Which ones there are and in
/// what order may still change.
///
/// `bare_depth_m`: what the boat needs just to float. Where an end is not to
/// be reached with more, the ways stop, or begin, at the spot in `gates`
/// (start, end; else `None`) where the approach to it begins. `approaching`
/// then finds that last stretch, from a spot near `end` that is deep enough,
/// into `end`, deep enough for `bare_depth_m` only.
///
/// `pulls`: where a line was taken hold of and where it was let go, in order
/// along the way. There is one way then, past all of them ([`mesh::round`]),
/// and no sketch.
///
/// The answer is NOT checked against the charts: that is [`MeshCheck`]'s,
/// whose blocked points go back in as `avoid`.
#[pyfunction]
#[pyo3(signature = (
    squares, start, end, *, key=None, avoid=Vec::new(), snap_m,
    required_depth_m, required_air_draft_m, lateral_margin_m, allow_restricted_entry,
    iala_region, avoid_depth_m, avoid_depth_weight, prefer_depth_m, prefer_depth_weight,
    shallow_avoidance_radius_m, shallow_avoidance_weight, buoyage_avoidance_radius_m,
    buoyage_avoidance_weight, tss_avoidance_weight, caution_area_avoidance_weight,
    low_confidence_survey_avoidance_weight, turn_m, max_ways=1, sketch=None, reach_m=(0.0, 0.0),
    bare_depth_m=None, approaching=false, pulls=Vec::new(),
))]
#[allow(clippy::too_many_arguments)]
fn mesh_route<'py>(
    py: Python<'py>,
    squares: Vec<File>,
    start: (f64, f64),
    end: (f64, f64),
    key: Option<Vec<u8>>,
    avoid: Vec<(f64, f64)>,
    snap_m: f64,
    required_depth_m: f64,
    required_air_draft_m: f64,
    lateral_margin_m: f64,
    allow_restricted_entry: bool,
    iala_region: &str,
    avoid_depth_m: f64,
    avoid_depth_weight: f64,
    prefer_depth_m: f64,
    prefer_depth_weight: f64,
    shallow_avoidance_radius_m: f64,
    shallow_avoidance_weight: f64,
    buoyage_avoidance_radius_m: f64,
    buoyage_avoidance_weight: f64,
    tss_avoidance_weight: f64,
    caution_area_avoidance_weight: f64,
    low_confidence_survey_avoidance_weight: f64,
    turn_m: f64,
    max_ways: usize,
    sketch: Option<Py<PyAny>>,
    reach_m: (f64, f64),
    bare_depth_m: Option<f64>,
    approaching: bool,
    pulls: Vec<((f64, f64), (f64, f64))>,
) -> PyResult<Bound<'py, PyDict>> {
    let key = artifact_key_arg(key)?;
    let squares = sources(squares);
    let MeshBoat(params) = MeshBoat::new(
        required_depth_m,
        required_air_draft_m,
        lateral_margin_m,
        allow_restricted_entry,
        iala_region,
        avoid_depth_m,
        avoid_depth_weight,
        prefer_depth_m,
        prefer_depth_weight,
        shallow_avoidance_radius_m,
        shallow_avoidance_weight,
        buoyage_avoidance_radius_m,
        buoyage_avoidance_weight,
        tss_avoidance_weight,
        caution_area_avoidance_weight,
        low_confidence_survey_avoidance_weight,
        turn_m,
    );
    let avoid: Vec<P> = avoid.into_iter().map(world).collect();
    let pull = |(from, to)| Pull {
        from: world(from),
        to: world(to),
    };
    let pulls: Vec<Pull> = pulls.into_iter().map(pull).collect();
    let (found, gates, elsewhere) = py.detach(|| {
        let open = store::open(&squares, Some(&params), key.as_ref());
        let open = open.map_err(PyValueError::new_err)?;
        if !open.ready(&params) {
            open.prepare(&params);
        }
        if max_ways == 0 {
            return PyResult::Ok((Ok(vec![]), [None; 2], false));
        }
        let (from, to) = (world(start), world(end));
        let far_m = reach_m.into();
        let reach = Reach { snap_m, far_m };
        let bare_dm = bare_depth_m.map_or(params.required_dm, need_dm);
        if approaching {
            let way = approach(&open, &params, bare_dm, from, to, reach, &avoid);
            return Ok((way, [None; 2], false));
        }
        let gates = gates(&open, &params, bare_dm, [from, to], reach);
        let (from, to) = (gates[0].unwrap_or(from), gates[1].unwrap_or(to));
        let find = |show: mesh::Sketch| {
            mesh::find_ways(&open, &params, from, to, reach, &avoid, max_ways, show)
        };
        let out = |found: &Result<Vec<_>, NoRoute>| {
            found.is_err() && mesh::may_lead_out(&open, &params, [from, to], reach)
        };
        if !pulls.is_empty() {
            let found = mesh::go_round(&open, &params, [from, to], reach, &avoid, &pulls);
            let elsewhere = out(&found);
            return Ok((found, gates, elsewhere));
        }
        let Some(sketch) = sketch else {
            let found = find(&|_| ());
            let elsewhere = out(&found);
            return Ok((found, gates, elsewhere));
        };
        // Python is called from here, never from a search thread: one that
        // waits for the interpreter could hold up whoever has it.
        let (send, sketches) = channel::<Vec<Vec<P>>>();
        std::thread::scope(|s| {
            let search = s.spawn(move || {
                find(&|ways| {
                    let _ = send.send(ways);
                })
            });
            for ways in sketches {
                let line = |way: Vec<P>| way.into_iter().map(lonlat).collect::<Vec<_>>();
                let ways: Vec<_> = ways.into_iter().map(line).collect();
                Python::attach(|py| sketch.call1(py, (ways,)).map(drop))?;
            }
            let found = search.join().unwrap_or_else(|p| resume_unwind(p));
            let elsewhere = out(&found);
            Ok((found, gates, elsewhere))
        })
    })?;
    let d = PyDict::new(py);
    d.set_item("gates", (gates[0].map(lonlat), gates[1].map(lonlat)))?;
    match found {
        Ok(found) => {
            let ways = found
                .into_iter()
                .map(|r| {
                    let way = PyDict::new(py);
                    let waypoints: Vec<_> = r.points.into_iter().map(lonlat).collect();
                    way.set_item("waypoints", waypoints)?;
                    way.set_item("worth_m", r.worth_m)?;
                    way.set_item("relaxed", r.relaxed)?;
                    way.set_item("start_snap_m", r.start_moved_m)?;
                    way.set_item("end_snap_m", r.end_moved_m)?;
                    PyResult::Ok(way)
                })
                .collect::<PyResult<Vec<_>>>()?;
            d.set_item("ways", ways)?;
        }
        Err(why) => {
            let why = match why {
                NoRoute::NotConnected => "not_connected",
                NoRoute::Blocked => "blocked",
            };
            d.set_item("no_route", why)?;
            d.set_item("elsewhere", elsewhere)?;
        }
    }
    Ok(d)
}

/// A chart cell as the check reads it, out of a mesh file ([`mesh_cells`]).
#[pyclass(module = "chartcore", frozen)]
struct MeshCell {
    cell: Arc<model::Cell>,
}

/// The cells called `names` out of a file of [`mesh_keep_charts`]: a list as
/// long, `None` for one it does not have. No chart is decoded for it. `ValueError`
/// with the reason when the file cannot be used, or not for a boat needing
/// `required_depth_m`.
#[pyfunction]
#[pyo3(signature = (path, chart_set_id, chart_set_sequence, names, *, key=None, required_depth_m))]
fn mesh_cells(
    py: Python<'_>,
    path: PathBuf,
    chart_set_id: &str,
    chart_set_sequence: u64,
    names: Vec<String>,
    key: Option<Vec<u8>>,
    required_depth_m: f64,
) -> PyResult<Vec<Option<MeshCell>>> {
    if required_depth_m > DEEPEST_M {
        return Err(PyValueError::new_err(
            "it has no charts for a boat this deep",
        ));
    }
    let key = artifact_key_arg(key)?;
    let identity = ChartSetIdentity::new(chart_set_id, chart_set_sequence);
    let read = || {
        let charts = store::open_charts(&path, identity, key.as_ref())?;
        let one = |n: &String| charts.get(n).map_err(|e| e.to_string());
        names
            .par_iter()
            .map(one)
            .collect::<Result<Vec<_>, String>>()
    };
    let cells = py.detach(read).map_err(PyValueError::new_err)?;
    let wrap = |c: Option<Arc<model::Cell>>| c.map(|cell| MeshCell { cell });
    Ok(cells.into_iter().map(wrap).collect())
}

#[derive(FromPyObject)]
enum AnyCell {
    Slim(Py<MeshCell>),
    Whole(Py<Cell>),
}

/// The current charts for one boat, by the rules the standard router obeys,
/// to check mesh routes with. `cells`: finest first, each a `Cell` or a
/// `MeshCell`, all that chart the water under the route.
#[pyclass(module = "chartcore", frozen)]
struct MeshCheck {
    cells: Vec<AnyCell>,
    params: ConstraintParams,
}

#[pymethods]
impl MeshCheck {
    #[new]
    #[pyo3(signature = (
        cells, *, required_depth_m, required_air_draft_m, lateral_margin_m, allow_restricted_entry,
    ))]
    fn new(
        cells: Vec<AnyCell>,
        required_depth_m: f64,
        required_air_draft_m: f64,
        lateral_margin_m: f64,
        allow_restricted_entry: bool,
    ) -> MeshCheck {
        let params = ConstraintParams {
            required_depth_m,
            avoid_depth_m: 0.0,
            soft_prefer_depth_m: 0.0,
            required_air_draft_m,
            lateral_margin_m,
            catzoc_mode: CatzocMode::Off,
            allow_restricted_entry,
            build_charted_depth: false,
            split_depth_band: true,
        };
        MeshCheck { cells, params }
    }

    /// Check a `(lon, lat)` route. Returns `(blocked, depth_band,
    /// check_manually, points)`: three flags per leg, and where on the
    /// route the blocked legs are blocked.
    #[allow(clippy::type_complexity)]
    fn check(
        &self,
        py: Python<'_>,
        waypoints: Vec<(f64, f64)>,
    ) -> (Vec<bool>, Vec<bool>, Vec<bool>, Vec<(f64, f64)>) {
        let route: Vec<P> = waypoints.into_iter().map(world).collect();
        let cells = self.models();
        let (legs, points) = py.detach(|| RouteCheck::new(&cells, &self.params).check(&route));
        (
            legs.iter().map(|l| l.blocked).collect(),
            legs.iter().map(|l| l.depth_band).collect(),
            legs.iter().map(|l| l.check_manually).collect(),
            points.into_iter().map(lonlat).collect(),
        )
    }

    /// Why legs of a `(lon, lat)` route need a human's judgement:
    /// `(leg, what, least_m, most_m, (lon, lat))`, see `RouteCheck::reasons`.
    #[allow(clippy::type_complexity)]
    fn reasons(
        &self,
        py: Python<'_>,
        waypoints: Vec<(f64, f64)>,
    ) -> Vec<(usize, &'static str, Option<f64>, Option<f64>, (f64, f64))> {
        let route: Vec<P> = waypoints.into_iter().map(world).collect();
        let cells = self.models();
        let found = py.detach(|| RouteCheck::new(&cells, &self.params).reasons(&route));
        let word = |w: What| match w {
            What::Depth => "depth",
            What::Sounding => "sounding",
            What::Wreck => "wreck",
            What::Rock => "rock",
            What::Obstruction => "obstruction",
            What::Unsurveyed => "unsurveyed",
            What::Bridge => "bridge",
        };
        let wire = |r: Reason| (r.leg, word(r.what), r.least_m, r.most_m, lonlat(r.at));
        found.into_iter().map(wire).collect()
    }

    /// Is this `(lon, lat)` on land, by the finest of the charts there?
    fn on_land(&self, py: Python<'_>, at: (f64, f64)) -> bool {
        let cells = self.models();
        py.detach(|| RouteCheck::new(&cells, &self.params).on_land(world(at)))
    }
}

impl MeshCheck {
    fn models(&self) -> Vec<&model::Cell> {
        let cells = self.cells.iter();
        cells
            .map(|c| match c {
                AnyCell::Slim(c) => &*c.get().cell,
                AnyCell::Whole(c) => c.get().tiler.cell(),
            })
            .collect()
    }
}

/// Charted depths along a `(lon, lat)` line, from the map made of `squares`: a dict of
/// `least` (`(depth_m, (lon, lat))`, but for `skip_m` metres at both ends),
/// `blocked` (the first spot there that is land, a structure, a danger of
/// unknown depth or closed to all), `unknown` (part of it has no charted
/// depth), and `start` and `end`: `"unknown"`, `"never"` (as `blocked`) or
/// the shallow and the deep end of the charted depth.
///
/// `None` when `if_open` and another mesh, or none, is open. `ValueError` with
/// the reason when the file cannot be used.
#[pyfunction]
#[pyo3(signature = (squares, points, *, key=None, skip_m=0.0, if_open=false))]
#[allow(clippy::too_many_arguments)]
fn mesh_profile<'py>(
    py: Python<'py>,
    squares: Vec<File>,
    points: Vec<(f64, f64)>,
    key: Option<Vec<u8>>,
    skip_m: f64,
    if_open: bool,
) -> PyResult<Option<Bound<'py, PyDict>>> {
    let key = artifact_key_arg(key)?;
    let squares = sources(squares);
    let line: Vec<P> = points.into_iter().map(world).collect();
    let (Some(&first), Some(&last)) = (line.first(), line.last()) else {
        return Err(PyValueError::new_err("no points"));
    };
    let read = || {
        let open = if if_open {
            store::opened(&squares, key.as_ref())?
        } else {
            Some(store::open(&squares, None, key.as_ref())?)
        };
        let look = |m: Arc<store::OpenMesh>| {
            let ground = |p| m.ground_at(p);
            (m.profile(&line, skip_m), ground(first), ground(last))
        };
        Ok(open.map(look))
    };
    let found = py.detach(read).map_err(PyValueError::new_err::<String>)?;
    let Some((along, start, end)) = found else {
        return Ok(None);
    };
    let d = PyDict::new(py);
    d.set_item("least", along.least.map(|(m, p)| (m, lonlat(p))))?;
    d.set_item("blocked", along.blocked.map(lonlat))?;
    d.set_item("unknown", along.unknown)?;
    for (name, ground) in [("start", start), ("end", end)] {
        match ground {
            Ground::Unknown => d.set_item(name, "unknown")?,
            Ground::Never => d.set_item(name, "never")?,
            Ground::Depth(lo, hi) => d.set_item(name, (lo, hi))?,
        }
    }
    Ok(Some(d))
}

/// Keep these squares of the map open with this boat's water on them, round
/// where it is: a trip within them waits for nothing. Instead of those kept
/// so far, until [`mesh_cache_clear`]. Uses at most `threads`.
#[pyfunction]
#[pyo3(signature = (squares, boat, threads, *, key=None))]
fn mesh_open_home(
    py: Python<'_>,
    squares: Vec<File>,
    boat: PyRef<'_, MeshBoat>,
    threads: usize,
    key: Option<Vec<u8>>,
) -> PyResult<()> {
    let key = artifact_key_arg(key)?;
    let (squares, params) = (sources(squares), boat.0);
    py.detach(|| store::open_home(&squares, &params, threads, key.as_ref()))
        .map_err(PyValueError::new_err)
}

/// Is a map kept open round the boat ([`mesh_open_home`])?
#[pyfunction]
fn mesh_has_home() -> bool {
    store::has_home()
}

/// Let go of the opened mesh and its memory (~a few hundred MB for a
/// national set), and with `home` of the one round the boat too (else that stays, with
/// the charts routes are checked against). `True` when
/// there was any; the next route opens it again.
#[pyfunction]
#[pyo3(signature = (home=true))]
fn mesh_cache_clear(home: bool) -> bool {
    let had_home = home && store::close_home();
    store::clear_cache(home || !store::has_home()) || had_home
}
