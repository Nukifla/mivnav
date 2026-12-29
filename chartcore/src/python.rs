// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! Python bindings (`pyo3` feature). Everything touching decrypted chart data
//! runs in-process here (see [`crate::oex`]). Besides tiling it exposes
//! routing: the mesh router ([`mesh`]), and [`HazardIndex`]/`verify_route` for
//! checking a drawn route (see [`crate::routing`]).

mod mesh;

use std::io;
use std::path::{Path, PathBuf};
use std::time::Duration;

use pyo3::create_exception;
use pyo3::exceptions::{PyException, PyValueError};
use pyo3::prelude::*;
use pyo3::types::{PyBytes, PyDict};

use crate::coords::LLBox;
use crate::model;
use crate::mvt::decode::decode_tile;
use crate::mvt::{CellTiler, ScaminBias};
use crate::oex::{ChartKind, OexConfig, OexControl, OexError, OexState};
use crate::osenc::{self, OsencError};
use crate::s52::{self, S52Data};

create_exception!(
    chartcore,
    ChartError,
    PyException,
    "Chart decode/serve error."
);
create_exception!(
    chartcore,
    DecryptError,
    ChartError,
    "oexserverd refused to decrypt: invalid key or unregistered system fingerprint."
);
create_exception!(chartcore, ExpiredError, ChartError, "Chart expired.");
create_exception!(
    chartcore,
    DaemonError,
    ChartError,
    "oexserverd unavailable or misbehaving."
);

/// Upper bound on `serve_tile`'s cut `parallelism`; backend's
/// `OchartsConfig.parallelism` validates the same ceiling. A thread count
/// for one tile's cut fan-out, not a concurrent-request limit.
const PARALLELISM_MAX: usize = 16;

fn oex_err(e: OexError) -> PyErr {
    DaemonError::new_err(e.to_string())
}

fn osenc_err(e: OsencError) -> PyErr {
    match e {
        OsencError::Decrypt(_) => DecryptError::new_err(e.to_string()),
        OsencError::Expired(_) => ExpiredError::new_err(e.to_string()),
        // A daemon response-stream timeout surfaces here as a plain io::Error
        // — route it to DaemonError (retry-able) rather than a permanent
        // per-cell decode error.
        OsencError::Io(ref io_err) if io_err.kind() == std::io::ErrorKind::TimedOut => {
            DaemonError::new_err(e.to_string())
        }
        _ => ChartError::new_err(e.to_string()),
    }
}

fn s57_err(e: crate::s57::S57Error) -> PyErr {
    match e {
        crate::s57::S57Error::Io(ref io) if io.kind() == std::io::ErrorKind::NotFound => {
            pyo3::exceptions::PyFileNotFoundError::new_err(e.to_string())
        }
        _ => ChartError::new_err(e.to_string()),
    }
}

fn state_str(s: OexState) -> &'static str {
    match s {
        OexState::Unknown => "unknown",
        OexState::Starting => "starting",
        OexState::Running => "running",
        OexState::Error => "error",
    }
}

/// Supervised `oexserverd` instance (see [`crate::oex::OexControl`]).
#[pyclass(module = "chartcore")]
struct Daemon {
    control: OexControl,
}

#[pymethods]
impl Daemon {
    /// `daemon`: path to the `oexserverd` executable (see `ensure_daemon`).
    /// `work_dir`: private directory for per-request response pipes.
    #[new]
    #[pyo3(signature = (daemon, work_dir, request_pipe=None, debug=false))]
    fn new(
        daemon: PathBuf,
        work_dir: PathBuf,
        request_pipe: Option<PathBuf>,
        debug: bool,
    ) -> PyResult<Daemon> {
        let mut config = OexConfig::new(daemon, work_dir);
        if let Some(pipe) = request_pipe {
            config.request_pipe = pipe;
        }
        config.debug = debug;
        let control = OexControl::new(config).map_err(|e| DaemonError::new_err(e.to_string()))?;
        Ok(Daemon { control })
    }

    /// Request daemon start (asynchronous; poll `state()` or use
    /// `wait_for_state`).
    fn start(&self) {
        self.control.start();
    }

    fn stop(&self) {
        self.control.stop();
    }

    /// Stop, then start again — the only recovery from the "error" state.
    fn restart(&self, py: Python<'_>) {
        py.detach(|| self.control.restart());
    }

    /// One of "unknown" / "starting" / "running" / "error".
    fn state(&self) -> &'static str {
        state_str(self.control.state())
    }

    fn last_error(&self) -> Option<String> {
        self.control.last_error()
    }

    /// Captured daemon stdout/stderr (bounded).
    fn log(&self) -> Vec<String> {
        self.control.log()
    }

    /// Block until the state equals `state`; False on timeout.
    fn wait_for_state(&self, py: Python<'_>, state: &str, timeout: f64) -> PyResult<bool> {
        let want = match state {
            "unknown" => OexState::Unknown,
            "starting" => OexState::Starting,
            "running" => OexState::Running,
            "error" => OexState::Error,
            _ => return Err(PyValueError::new_err(format!("unknown state {state:?}"))),
        };
        Ok(py.detach(|| {
            self.control
                .wait_for_state(want, Duration::from_secs_f64(timeout))
        }))
    }
}

/// Loaded S-52 lookup tables ([`crate::s52`]) for ATON symbol resolution.
/// Immutable — load once per process, share across every `Cell.open`.
#[pyclass(module = "chartcore", frozen)]
struct S52 {
    data: S52Data,
}

#[pymethods]
impl S52 {
    /// Load lookups from `chartsymbols.xml`, or a directory with optional
    /// `*Patch*.xml` overlays (the CLI's `--s52-data` semantics).
    #[staticmethod]
    fn load(py: Python<'_>, path: PathBuf) -> PyResult<S52> {
        let data = py.detach(|| s52::load(&path)).map_err(|e| {
            ChartError::new_err(format!("loading S-52 data {}: {e}", path.display()))
        })?;
        if data.is_empty() {
            return Err(ChartError::new_err(format!(
                "no S-52 lookups in {}",
                path.display()
            )));
        }
        Ok(S52 { data })
    }

    #[getter]
    fn lookup_count(&self) -> usize {
        self.data.len()
    }
}

/// The git-ignored S-52 data cache, shared with the CLI's `--fetch-s52` —
/// the backend's last-resort lookup location.
#[pyfunction]
fn s52_default_cache_dir() -> String {
    s52::default_cache_dir().to_string_lossy().into_owned()
}

/// Rough heap footprint of a decoded cell and its tiler, for the backend's RAM
/// budget.
///
/// A `WorldXy` vertex is 16 bytes, a sounding `PointZ` 24. The tiler's
/// per-feature MVT tags clone the render-relevant attributes, so attributes
/// are charged twice (an upper bound: `attr_tags` only drops keys). The
/// per-feature constant is fitted to measured RSS.
fn cell_bytes(cell: &model::Cell) -> u64 {
    use std::mem::size_of;
    let xy = size_of::<crate::coords::WorldXy>() as u64;
    let pz = size_of::<model::PointZ>() as u64;
    let mut total = 0u64;
    for f in &cell.features {
        // Per-feature fixed cost: the `Feature` struct, its `BTreeMap` nodes,
        // the tiler's per-feature tag `Vec`, `derive`'s additions and the
        // allocator's overhead. Fitted: 690-785 bytes per feature remained on
        // real chart sets after the vertex and tag terms below.
        total += 900;
        total += f.acronym.len() as u64;
        let mut attrs = 0u64;
        for (k, v) in &f.attributes {
            attrs += 64 + k.len() as u64;
            attrs += match v {
                model::AttrValue::Str(s) => s.len() as u64 + 24,
                model::AttrValue::StrList(l) => l.iter().map(|s| s.len() as u64 + 24).sum(),
                _ => 16,
            };
        }
        // The attributes themselves, plus the tiler's tag clone of them.
        total += 2 * attrs + 24;
        if let Some(g) = &f.geometry {
            total += 48
                + match g {
                    model::Geometry::Point(_) => xy,
                    model::Geometry::MultiPoint(p) => p.len() as u64 * pz,
                    model::Geometry::Lines(ls) => {
                        ls.iter().map(|l| l.len() as u64 * xy + 24).sum::<u64>()
                    }
                    model::Geometry::Areas(polys) => polys
                        .iter()
                        .map(|p| {
                            p.outer.len() as u64 * xy
                                + p.holes
                                    .iter()
                                    .map(|h| h.len() as u64 * xy + 24)
                                    .sum::<u64>()
                                + 48
                        })
                        .sum(),
                };
        }
    }
    total
}

/// Rough heap footprint of a `HazardIndex`'s rings, for the backend's
/// hazard-cache RAM budget.
fn hazard_bytes(idx: &crate::routing::HazardIndex) -> u64 {
    let points: usize = idx.rings.iter().map(Vec::len).sum();
    points as u64 * 8 + idx.rings.len() as u64 * 48 + 64
}

fn open_stream(
    daemon: Option<&Daemon>,
    path: &Path,
    key: &str,
    header_only: bool,
) -> PyResult<Box<dyn std::io::Read + Send>> {
    crate::oex::open_chart_stream(daemon.map(|d| &d.control), path, key, header_only)
        .map_err(oex_err)
}

/// An opened chart cell: decoded feature model + derived facts + a ready
/// tile cutter, all in RAM. Immutable once constructed; `cut` is pure.
#[pyclass(module = "chartcore", frozen)]
struct Cell {
    // `CellTiler` owns the decoded `model::Cell`, so no self-reference and no
    // unsafe. `frozen` (no &mut) + `Sync` means it's freely shareable, which
    // is what lets the serve path cut concurrently.
    tiler: CellTiler,
    approx_bytes: u64,
    feature_count: usize,
}

/// A spot in world units, and how many metres one is there.
fn probe(lon: f64, lat: f64) -> (geo::Point<f64>, f64) {
    const PROBE_M: f64 = 1000.0;
    let c = crate::coords::lat_lon_to_world(lat, lon);
    let unit_m = PROBE_M / crate::routing::hazards::radius_world_units(c, PROBE_M);
    (geo::Point::new(c.x as f64, c.y as f64), unit_m)
}

/// What a geometry is, and how far from `p` in world units: 0 inside an area.
fn units_to(g: &crate::model::Geometry, p: &geo::Point<f64>) -> (&'static str, f64) {
    use crate::model::Geometry;
    use geo::{Distance, Euclidean};
    let ring = crate::routing::hazards::geo_ring;
    let pt = |q: &crate::coords::WorldXy| geo::Point::new(q.x as f64, q.y as f64);
    let least = |d: &mut dyn Iterator<Item = f64>| d.fold(f64::INFINITY, f64::min);
    match g {
        Geometry::Point(q) => ("point", Euclidean.distance(p, &pt(q))),
        Geometry::MultiPoint(qs) => (
            "multipoint",
            least(&mut qs.iter().map(|q| Euclidean.distance(p, &pt(&q.pos)))),
        ),
        Geometry::Lines(ls) => (
            "line",
            least(&mut ls.iter().map(|l| Euclidean.distance(p, &ring(l)))),
        ),
        Geometry::Areas(ps) => (
            "area",
            least(&mut ps.iter().map(|a| {
                let holes = a.holes.iter().map(|h| ring(h)).collect();
                Euclidean.distance(p, &geo::Polygon::new(ring(&a.outer), holes))
            })),
        ),
    }
}

/// How large an area is, holes included, in square world units; else 0.
fn area_units(g: &crate::model::Geometry) -> f64 {
    use geo::Area;
    let crate::model::Geometry::Areas(ps) = g else {
        return 0.0;
    };
    let ring = crate::routing::hazards::geo_ring;
    ps.iter()
        .map(|a| geo::Polygon::new(ring(&a.outer), vec![]).unsigned_area())
        .sum()
}

#[pymethods]
impl Cell {
    /// Open and fully decode a chart cell. Plain files read directly;
    /// encrypted `.oesu`/`.oesenc` go through `daemon` with `key`; an S-57
    /// base cell (`.000`) is read by the pure-Rust S-57 reader with its
    /// sibling `.001`… updates applied. Without `s52`, ATON `sym_s`/`lbl_*`
    /// stay absent (documented graceful skip).
    #[staticmethod]
    #[pyo3(signature = (path, key="", daemon=None, s52=None))]
    fn open(
        py: Python<'_>,
        path: PathBuf,
        key: &str,
        daemon: Option<PyRef<'_, Daemon>>,
        s52: Option<PyRef<'_, S52>>,
    ) -> PyResult<Cell> {
        let daemon = daemon.as_deref();
        let s52 = s52.as_deref();
        py.detach(|| {
            let mut cell = if crate::s57::is_base_cell(&path) {
                crate::s57::read_cell(&path, &Default::default()).map_err(s57_err)?
            } else {
                let stream = open_stream(daemon, &path, key, false)?;
                osenc::read_cell(stream).map_err(osenc_err)?
            };
            crate::derive::apply_with(&mut cell, s52.map(|s| &s.data));
            let approx_bytes = cell_bytes(&cell);
            let feature_count = cell.features.len();
            Ok(Cell {
                tiler: CellTiler::new(cell),
                approx_bytes,
                feature_count,
            })
        })
    }

    #[getter]
    fn name(&self) -> &str {
        &self.tiler.cell().meta.name
    }

    /// Drop the simplified geometry `serve_tile_union(reuse=True)` left here.
    fn release_prepared(&self) {
        self.tiler.release_prepared();
    }

    /// Roughly what that geometry occupies now, in bytes; not part of
    /// `approx_bytes`.
    #[getter]
    fn prepared_bytes(&self) -> u64 {
        self.tiler.prepared_bytes()
    }

    #[getter]
    fn edition(&self) -> u32 {
        self.tiler.cell().meta.edition
    }

    #[getter]
    fn update(&self) -> u32 {
        self.tiler.cell().meta.update
    }

    /// Compilation scale denominator, e.g. 12000 for 1:12000.
    #[getter]
    fn scale(&self) -> u32 {
        self.tiler.cell().meta.compilation_scale
    }

    /// Estimated resident bytes of the decoded model (RAM budget input).
    #[getter]
    fn approx_bytes(&self) -> u64 {
        self.approx_bytes
    }

    /// Hash of everything this cell contributes to tiles, equal across
    /// editions that did not change it (`chartcore::digest`).
    #[getter]
    fn content_digest(&self, py: Python<'_>) -> String {
        py.detach(|| crate::digest::content_digest(self.tiler.cell()))
    }

    #[getter]
    fn feature_count(&self) -> usize {
        self.feature_count
    }

    /// Diagnostic: every feature whose geometry lies within `radius_m` of
    /// (`lon`, `lat`) — `(acronym, kind, distance_m, attributes)`, nearest
    /// first, distance 0 inside an area.
    fn features_near(
        &self,
        lon: f64,
        lat: f64,
        radius_m: f64,
    ) -> Vec<(
        String,
        &'static str,
        f64,
        std::collections::BTreeMap<String, String>,
    )> {
        let (p, unit_m) = probe(lon, lat);
        let mut out = Vec::new();
        for f in &self.tiler.cell().features {
            let Some(g) = &f.geometry else { continue };
            let (kind, d) = units_to(g, &p);
            let d_m = d * unit_m;
            if d_m <= radius_m {
                let attrs = f
                    .attributes
                    .iter()
                    .map(|(k, v)| (k.clone(), format!("{v:?}")))
                    .collect();
                out.push((f.acronym.clone(), kind, d_m, attrs));
            }
        }
        out.sort_by(|a, b| a.2.total_cmp(&b.2));
        out
    }

    /// Everything with a name within `radius_m` of (`lon`, `lat`):
    /// `(acronym, name, distance_m, area_km2, is_lighthouse)`, nearest first,
    /// distance 0 inside an area. The national name where there is one. An area
    /// is only as large as this cell shows of it.
    fn names_near(
        &self,
        py: Python<'_>,
        lon: f64,
        lat: f64,
        radius_m: f64,
    ) -> Vec<(String, String, f64, f64, bool)> {
        py.detach(|| {
            let (p, unit_m) = probe(lon, lat);
            let text = |f: &model::Feature, key: &str| {
                let s = f.attr(key)?.as_str()?.trim();
                (!s.is_empty()).then(|| s.to_string())
            };
            let near = |f: &model::Feature| {
                let name = text(f, "NOBJNM").or_else(|| text(f, "OBJNAM"))?;
                let g = f.geometry.as_ref()?;
                let d_m = units_to(g, &p).1 * unit_m;
                let km2 = || area_units(g) * unit_m * unit_m / 1e6;
                (d_m <= radius_m).then(|| {
                    let lit = crate::derive::objects::is_lighthouse(f);
                    (f.acronym.clone(), name, d_m, km2(), lit)
                })
            };
            let mut out: Vec<_> = self.tiler.cell().features.iter().filter_map(near).collect();
            out.sort_by(|a, b| a.2.total_cmp(&b.2));
            out
        })
    }

    /// The MVT cut of tile z/x/y, or None if empty. `finer` masks this
    /// cell's geometry wherever already-selected finer cells chart it, so
    /// one cell is authoritative per region (`chartcore::mvt::mask`).
    #[pyo3(signature = (z, x, y, finer=None))]
    fn cut(
        &self,
        py: Python<'_>,
        z: u8,
        x: u32,
        y: u32,
        finer: Option<Vec<PyRef<'_, Coverage>>>,
    ) -> Option<Py<PyBytes>> {
        let finer: Vec<&crate::coverage::Coverage> =
            finer.iter().flatten().map(|c| &c.inner).collect();
        let data = py.detach(|| self.tiler.cut_with(z, x, y, &finer))?;
        Some(PyBytes::new(py, &data).unbind())
    }

    /// The unsafe-water polygon for this cell at `safety_depth_m` (metres,
    /// chart datum): land, shoals shallower than this, charted hazards and
    /// entry-prohibited areas, buffered outward by `margin_m`, plus
    /// `BRIDGE`/`CBLOHD` obstructions that `air_draft_m` (mast height above
    /// the waterline, metres) cannot clear. `air_draft_m=0.0` means no
    /// air-draft check. `None` when nothing in this cell is unsafe. See
    /// `crate::routing::hazards` for exactly what counts.
    #[pyo3(signature = (safety_depth_m, margin_m=0.0, air_draft_m=0.0))]
    fn hazard_index(
        &self,
        py: Python<'_>,
        safety_depth_m: f64,
        margin_m: f64,
        air_draft_m: f64,
    ) -> Option<HazardIndex> {
        py.detach(|| {
            crate::routing::build_hazard_index(
                self.tiler.cell(),
                safety_depth_m,
                margin_m,
                air_draft_m,
            )
        })
        .map(|inner| HazardIndex { inner })
    }

    /// [`build_land_only_hazard_index`](crate::routing::build_land_only_hazard_index):
    /// this cell's `LNDARE`/`SLCONS` union alone, buffered by `margin_m`.
    /// `hazard_indexes_for_bbox` (`mivnav.features.routing.hazards`) adds it
    /// without authority-clipping, so a finer chart that does not re-chart the
    /// land cannot erase a coarser chart's coastline.
    #[pyo3(signature = (margin_m=0.0))]
    fn land_hazard_index(&self, py: Python<'_>, margin_m: f64) -> Option<HazardIndex> {
        py.detach(|| crate::routing::build_land_only_hazard_index(self.tiler.cell(), margin_m))
            .map(|inner| HazardIndex { inner })
    }

    /// The `UNSARE` (unsurveyed area) ring union for this cell alone,
    /// unbuffered. `None` when this cell charts none. A drawn route's legs are
    /// checked against it, and against `openable_bridge_union`, for
    /// `check_manually_legs`.
    fn unsurveyed_union(&self, py: Python<'_>) -> Option<HazardIndex> {
        py.detach(|| crate::routing::build_unsurveyed_union(self.tiler.cell()))
            .map(|inner| HazardIndex { inner })
    }

    /// Every `BRIDGE` this boat cannot clear closed but whose `CATBRG` says it
    /// can open. `hazard_index` leaves these out; they only raise the "check
    /// manually" flag. `None` when `air_draft_m <= 0.0`. See
    /// `crate::routing::build_openable_bridge_union`.
    fn openable_bridge_union(&self, py: Python<'_>, air_draft_m: f64) -> Option<HazardIndex> {
        py.detach(|| crate::routing::build_openable_bridge_union(self.tiler.cell(), air_draft_m))
            .map(|inner| HazardIndex { inner })
    }
}

/// `"A"`/`"B"` (case-sensitive) -> [`crate::routing::IalaRegion`], defaulting
/// anything else to `A`.
fn parse_iala_region(s: &str) -> crate::routing::IalaRegion {
    match s {
        "B" => crate::routing::IalaRegion::B,
        _ => crate::routing::IalaRegion::A,
    }
}

fn llbox_tuple(b: &LLBox) -> (f64, f64, f64, f64) {
    (b.w_lon, b.s_lat, b.e_lon, b.n_lat)
}

/// Header-only cell identification (name/edition/update/scale/extent). Uses
/// the header-only daemon command for encrypted cells — cheap enough for
/// startup scans of a whole chart set. For an S-57 `.000` the edition and
/// update are those after applying its sibling update files.
#[pyfunction]
#[pyo3(signature = (path, key="", daemon=None))]
fn read_header<'py>(
    py: Python<'py>,
    path: PathBuf,
    key: &str,
    daemon: Option<PyRef<'py, Daemon>>,
) -> PyResult<Bound<'py, PyDict>> {
    let daemon_ref = daemon.as_deref();
    let header = py.detach(|| {
        if crate::s57::is_base_cell(&path) {
            let h = crate::s57::read_header(&path).map_err(s57_err)?;
            return Ok(osenc::CellHeader {
                meta: h.meta,
                extent: h.extent,
                coverage: h.coverage,
            });
        }
        let stream = open_stream(daemon_ref, &path, key, true)?;
        osenc::read_header(stream).map_err(osenc_err)
    })?;
    let d = PyDict::new(py);
    d.set_item("name", &header.meta.name)?;
    d.set_item("edition", header.meta.edition)?;
    d.set_item("update", header.meta.update)?;
    d.set_item("scale", header.meta.compilation_scale)?;
    d.set_item("extent", llbox_tuple(&header.extent))?;
    // None means no M_COVR records — absence of shape info, not "charts
    // nothing" — so the caller falls back to the extent rectangle.
    d.set_item(
        "coverage",
        header
            .coverage
            .map(|inner| Py::new(py, Coverage { inner }))
            .transpose()?,
    )?;
    Ok(d)
}

/// A cell's true data coverage — where it actually charts, as opposed to
/// the rectangle it declares ([`crate::coverage`]). Handed out by
/// [`read_header`] so the serving path can decide before decoding.
#[pyclass(module = "chartcore", frozen)]
struct Coverage {
    inner: crate::coverage::Coverage,
}

#[pymethods]
impl Coverage {
    /// How much of tile z/x/y this cell charts: `"none"`/`"partial"`/`"full"`.
    /// `"none"` means the cell must not be decoded for this tile; `"full"`
    /// means no coarser cell can add anything there.
    fn tile_state(&self, z: u8, x: u32, y: u32) -> &'static str {
        match crate::mvt::coverage_tile_state(&self.inner, z, x, y) {
            crate::mvt::TileState::Uncovered => "none",
            crate::mvt::TileState::Partial => "partial",
            crate::mvt::TileState::Full => "full",
        }
    }

    /// Does this cell keep ground in tile z/x/y that `finer` (already-selected
    /// finer coverages) doesn't already chart? Conservative toward keeping:
    /// reports no-residual only when finer provably covers it all.
    fn has_residual_in_tile(&self, finer: Vec<PyRef<'_, Coverage>>, z: u8, x: u32, y: u32) -> bool {
        let finer: Vec<&crate::coverage::Coverage> = finer.iter().map(|c| &c.inner).collect();
        crate::mvt::coverage_has_residual_in_tile(&self.inner, &finer, z, x, y)
    }

    /// (w, s, e, n) degrees bounding every coverage ring — a superset of
    /// the coverage, never a statement about the area it bounds.
    fn extent(&self) -> (f64, f64, f64, f64) {
        let e = &self.inner.extent;
        (
            crate::coords::worldx_to_lon(e.xmin),
            crate::coords::worldy_to_lat(e.ymax),
            crate::coords::worldx_to_lon(e.xmax),
            crate::coords::worldy_to_lat(e.ymin),
        )
    }

    #[getter]
    fn ring_count(&self) -> usize {
        self.inner.rings.len()
    }

    /// Every coverage ring as `[(lon, lat), …]`, for the debug coverage
    /// overlay (GeoJSON). Not on the serve path — that uses `tile_state` /
    /// `has_residual_in_tile`.
    fn rings_lonlat(&self) -> Vec<Vec<(f64, f64)>> {
        self.inner
            .rings
            .iter()
            .map(|ring| {
                ring.iter()
                    .map(|p| {
                        (
                            crate::coords::worldx_to_lon(p.x),
                            crate::coords::worldy_to_lat(p.y),
                        )
                    })
                    .collect()
            })
            .collect()
    }

    fn __repr__(&self) -> String {
        let (w, s, e, n) = self.extent();
        format!(
            "<Coverage {} rings, extent ({w:.4}, {s:.4}, {e:.4}, {n:.4})>",
            self.inner.rings.len()
        )
    }
}

/// A cell's unsafe-water polygon at one safety depth and clearance margin
/// (`crate::routing::hazards`). Handed out by [`Cell::hazard_index`]. Opaque
/// and immutable, like [`Coverage`].
#[pyclass(module = "chartcore", frozen)]
struct HazardIndex {
    inner: crate::routing::HazardIndex,
}

#[pymethods]
impl HazardIndex {
    /// (w, s, e, n) degrees bounding every hazard ring.
    fn extent(&self) -> (f64, f64, f64, f64) {
        let e = &self.inner.extent;
        (
            crate::coords::worldx_to_lon(e.xmin),
            crate::coords::worldy_to_lat(e.ymax),
            crate::coords::worldx_to_lon(e.xmax),
            crate::coords::worldy_to_lat(e.ymin),
        )
    }

    #[getter]
    fn ring_count(&self) -> usize {
        self.inner.rings.len()
    }

    /// Rough heap footprint, for the backend's hazard-cache RAM budget
    /// (`OchartsService.hazards`, keyed on cell + safety depth + margin).
    #[getter]
    fn approx_bytes(&self) -> u64 {
        hazard_bytes(&self.inner)
    }

    /// Is `(lon, lat)` unsafe to sail into — land, too shallow, a charted
    /// hazard, or entry-prohibited, at the depth/margin this index was built
    /// for?
    fn contains(&self, lon: f64, lat: f64) -> bool {
        let p = crate::coords::lat_lon_to_world(lat, lon);
        crate::routing::hazard_contains(&self.inner, p)
    }

    /// Every hazard ring as a `[(lon, lat), …]` polyline, for a debug overlay.
    /// Not on any serve path.
    fn rings_lonlat(&self) -> Vec<Vec<(f64, f64)>> {
        self.inner
            .rings
            .iter()
            .map(|ring| {
                ring.iter()
                    .map(|p| {
                        (
                            crate::coords::worldx_to_lon(p.x),
                            crate::coords::worldy_to_lat(p.y),
                        )
                    })
                    .collect()
            })
            .collect()
    }

    /// Remove any ground already charted by a more detailed chart:
    /// `finer_coverages`, one or more other cells' [`Coverage`]. `None` when
    /// `finer_coverages` is empty (this object is then the answer) or when the
    /// finer charts cover the whole hazard. See
    /// `crate::routing::hazards::clip_to_authority`.
    fn clipped_to_authority(
        &self,
        py: Python<'_>,
        finer_coverages: Vec<PyRef<'_, Coverage>>,
    ) -> Option<HazardIndex> {
        let rings: Vec<Vec<crate::coords::WorldXy>> = finer_coverages
            .iter()
            .flat_map(|c| c.inner.rings.iter().cloned())
            .collect();
        py.detach(|| crate::routing::clip_to_authority(&self.inner, &rings))
            .map(|inner| HazardIndex { inner })
    }

    fn __repr__(&self) -> String {
        let (w, s, e, n) = self.extent();
        format!(
            "<HazardIndex {} rings, extent ({w:.4}, {s:.4}, {e:.4}, {n:.4})>",
            self.inner.rings.len()
        )
    }
}

/// Exact per-leg hazard check over a waypoint chain, taken as it is. One
/// `bool` per leg (`waypoints.len() - 1`), `True` where that straight segment
/// crosses `hazard_indexes`' union at the depth/margin/air draft those indexes
/// were built at. For the backend's `/routing/verify`.
///
/// `waypoints` are `(lon, lat)`. Empty on fewer than 2 waypoints.
#[pyfunction]
fn verify_route(
    waypoints: Vec<(f64, f64)>,
    hazard_indexes: Vec<PyRef<'_, HazardIndex>>,
) -> Vec<bool> {
    let rings: Vec<Vec<crate::coords::WorldXy>> = hazard_indexes
        .iter()
        .flat_map(|idx| idx.inner.rings.iter().cloned())
        .collect();
    crate::routing::legs::verify_route_legs(&waypoints, &rings)
}

/// Bridges [`crate::routing::mesh::BuildProgress`] to a Python callable
/// `progress(phase: str, done: int, total: int, note: str | None)`.
///
/// `report` re-acquires the GIL (the build runs inside `py.detach`), a few
/// dozen times per national build, never per tile. A raising callback is
/// printed, never propagated: progress reporting must not fail a build.
struct PyProgress {
    cb: Py<PyAny>,
}

impl crate::routing::mesh::BuildProgress for PyProgress {
    fn report(&self, phase: &str, done: u64, total: u64, note: Option<&str>) {
        Python::attach(|py| {
            if let Err(e) = self.cb.call1(py, (phase, done, total, note)) {
                e.print(py);
            }
        });
    }
}

/// A Python `bytes` machine key for a sealed `.mivnav`
/// ([`crate::mivnav::sealed`]): exactly 32 bytes, or `ValueError`.
fn artifact_key_arg(key: Option<Vec<u8>>) -> PyResult<Option<crate::mivnav::ArtifactKey>> {
    key.map(|k| {
        <[u8; 32]>::try_from(k.as_slice())
            .map_err(|_| PyValueError::new_err("an artifact key is exactly 32 bytes"))
    })
    .transpose()
}

/// Whether the `.mivnav` at `path` may be used for this chart set right now,
/// and if not, why: [`crate::mivnav::ArtifactReader::staleness`] against the
/// `versions` its reader expects, plus the states that stop the file being
/// opened at all (absent, unreadable, sealed).
///
/// `key` is the machine key a sealed file opens with
/// ([`crate::mivnav::sealed`]); given, the file must be sealed, absent, it
/// must be plaintext — the same rule the route path applies.
///
/// Returns a dict:
///
/// - `present` — the path exists and opened as a `.mivnav`.
/// - `usable` — present and current for `identity` at `versions`.
/// - `reason` — human text when not usable, `None` when it is.
/// - `kind` — machine-readable: `"missing"`, `"unreadable"`, `"locked"`
///   (sealed, no key given), `"foreign"` (sealed under another key),
///   `"unsealed"` (plaintext, but a key was given), `"chart_set"`,
///   `"sequence"`, `"versions"`, or `None` when usable.
/// - `sealed` — `True`/`False` from the file's magic, `None` when absent.
/// - `bytes`, `built_sequence`, `current_sequence`.
///
/// Reads only the header and section table (sealed: plus the first and last
/// blocks), so it is cheap on a big file. Never raises: a missing file is
/// a normal answer.
fn artifact_status_dict<'py>(
    py: Python<'py>,
    path: PathBuf,
    identity: crate::mivnav::ChartSetIdentity,
    key: Option<Vec<u8>>,
    versions: &crate::mivnav::ArtifactVersions,
) -> PyResult<Bound<'py, PyDict>> {
    use crate::mivnav::{ArtifactReader, FormatError, Staleness};

    let key = artifact_key_arg(key)?;
    let d = PyDict::new(py);
    d.set_item("path", path.to_string_lossy())?;
    d.set_item("current_sequence", identity.sequence)?;
    d.set_item("bytes", std::fs::metadata(&path).map(|m| m.len()).ok())?;
    d.set_item("built_sequence", py.None())?;
    d.set_item("sealed", artifact_file_sealed(&path))?;

    if !path.exists() {
        d.set_item("present", false)?;
        d.set_item("usable", false)?;
        d.set_item("kind", "missing")?;
        d.set_item(
            "reason",
            format!("no .mivnav has been built at {}", path.to_string_lossy()),
        )?;
        return Ok(d);
    }

    let reader = match py.detach(|| ArtifactReader::open(&path, key.as_ref())) {
        Ok(r) => r,
        Err(e) => {
            let kind = match e {
                FormatError::Locked => "locked",
                FormatError::WrongKey => "foreign",
                FormatError::NotSealed => "unsealed",
                _ => "unreadable",
            };
            d.set_item("present", false)?;
            d.set_item("usable", false)?;
            d.set_item("kind", kind)?;
            d.set_item("reason", format!("artifact could not be opened: {e}"))?;
            return Ok(d);
        }
    };
    d.set_item("present", true)?;
    d.set_item("built_sequence", reader.header().chart_set.sequence)?;

    match reader.staleness(identity, versions) {
        None => {
            d.set_item("usable", true)?;
            d.set_item("kind", py.None())?;
            d.set_item("reason", py.None())?;
        }
        Some(stale) => {
            d.set_item("usable", false)?;
            d.set_item(
                "kind",
                match stale {
                    Staleness::ChartSet { .. } => "chart_set",
                    Staleness::Sequence { .. } => "sequence",
                    Staleness::Versions(_) => "versions",
                },
            )?;
            d.set_item("reason", stale.to_string())?;
        }
    }
    Ok(d)
}

/// `Some(true)` for a sealed `.mivnav`, `Some(false)` for any other file
/// (plaintext or not an artifact at all), `None` when it cannot be read.
fn artifact_file_sealed(path: &std::path::Path) -> Option<bool> {
    use std::os::unix::fs::FileExt;
    let f = std::fs::File::open(path).ok()?;
    let mut magic = [0u8; 8];
    let n = f.read_at(&mut magic, 0).ok()?;
    Some(crate::mivnav::sealed::is_sealed(&magic[..n]))
}

/// Seal the plaintext `.mivnav` at `path` in place under `key`
/// ([`crate::mivnav::seal_artifact_in_place`]): stream it into a sealed
/// temp file beside it (bounded memory, blocks encrypted in parallel),
/// check the result opens, and rename it over the plaintext. A reader
/// holding the old file keeps its inode. Needs free disk for one more
/// copy of the file while it runs.
///
/// Returns `(plaintext_bytes, sealed_bytes)`. `ValueError` when `path` is
/// not a sound plaintext artifact (already sealed, damaged, replaced
/// while sealing), `OSError` for I/O. Releases the GIL.
#[pyfunction]
fn mivnav_seal_artifact(py: Python<'_>, path: PathBuf, key: Vec<u8>) -> PyResult<(u64, u64)> {
    use crate::mivnav::FormatError;
    let key = artifact_key_arg(Some(key))?.expect("Some in, Some out");
    match py.detach(|| crate::mivnav::seal_artifact_in_place(&path, &key)) {
        Ok(o) => Ok((o.plaintext_bytes, o.sealed_bytes)),
        Err(FormatError::Io(e)) => Err(e.into()),
        Err(e) => Err(PyValueError::new_err(e.to_string())),
    }
}

/// Begin counting degenerate serve-time geometry ops into a breadcrumb
/// (`geom_log`). Idempotent, opt-in. The name is what the backend's `status()`
/// expects.
#[pyfunction]
fn install_gdal_log() {
    crate::geom_log::install();
}

/// Geometry-op breadcrumb since `install_gdal_log`, or None if never armed:
/// `{"warnings","failures","debug","recent"}`, the shape the backend's
/// `status()` expects.
#[pyfunction]
fn gdal_log(py: Python<'_>) -> Option<Py<PyDict>> {
    let log = crate::geom_log::captured()?;
    let d = PyDict::new(py);
    d.set_item("warnings", log.warnings).ok()?;
    d.set_item("failures", log.failures).ok()?;
    d.set_item("debug", log.debug).ok()?;
    d.set_item("recent", log.recent).ok()?;
    Some(d.unbind())
}

/// Record a degenerate geometry op for testing the breadcrumb above. The entry
/// is synthetic, with the `TopologyException` string the backend's test looks
/// for.
#[pyfunction]
fn provoke_gdal_error_for_test() {
    let _ = crate::geom_log::note::<()>(
        None,
        "TopologyException: provoked degenerate geometry op (test hook)",
    );
}

/// Merge encoded MVT tiles (same z/x/y) into one: same-named layers combine,
/// feature order preserved — pass coarse-to-detailed so detail draws on top.
#[pyfunction]
fn merge_tiles(py: Python<'_>, tiles: Vec<Vec<u8>>) -> PyResult<Py<PyBytes>> {
    let merged = py.detach(|| crate::mvt::merge::merge_tiles(&tiles));
    match merged {
        Ok(data) => Ok(PyBytes::new(py, &data).unbind()),
        Err(e) => Err(ChartError::new_err(format!("tile merge failed: {e}"))),
    }
}

/// Like [`merge_tiles`], but stamps each `tiles[i]`'s features with a `"set"`
/// tag naming `set_ids[i]` (`set_ids.len()` must equal `tiles.len()`). Used by
/// `/tiles/all` and `/poi/tiles/all` (POI needs no per-cell reconciliation).
#[pyfunction]
fn merge_tiles_tagged(
    py: Python<'_>,
    tiles: Vec<Vec<u8>>,
    set_ids: Vec<Option<String>>,
) -> PyResult<Py<PyBytes>> {
    if set_ids.len() != tiles.len() {
        return Err(ChartError::new_err(format!(
            "merge_tiles_tagged: {} tiles but {} set_ids",
            tiles.len(),
            set_ids.len()
        )));
    }
    let merged = py.detach(|| crate::mvt::merge::merge_tiles_tagged(&tiles, &set_ids));
    match merged {
        Ok(data) => Ok(PyBytes::new(py, &data).unbind()),
        Err(e) => Err(ChartError::new_err(format!("tile merge failed: {e}"))),
    }
}

/// Like [`merge_tiles`], but reconciles each point's SCAMIN gate to the most
/// permissive value across `donors` (same cells cut without masking), so a
/// point charted by several cells does not flicker between zooms. `z` sizes
/// the point-fuse tolerance in ground distance.
#[pyfunction]
fn merge_tiles_reconciled(
    py: Python<'_>,
    masked: Vec<Vec<u8>>,
    donors: Vec<Vec<u8>>,
    z: u8,
) -> PyResult<Py<PyBytes>> {
    let merged = py.detach(|| crate::mvt::merge::merge_tiles_reconciled(&masked, &donors, z));
    match merged {
        Ok(data) => Ok(PyBytes::new(py, &data).unbind()),
        Err(e) => Err(ChartError::new_err(format!("tile merge failed: {e}"))),
    }
}

/// Encoded MVT tile containing only a whole-tile `_nodata` polygon — the
/// set-level no-data claim. Tile-independent: same bytes for every z/x/y.
#[pyfunction]
fn nodata_tile(py: Python<'_>) -> Py<PyBytes> {
    PyBytes::new(py, &crate::mvt::nodata_tile()).unbind()
}

/// Call `serve_tile`/`serve_tile_union`'s `admit` hook (see their `admit`
/// param) with the caller-side indices of every cell the tile will load:
/// kept cells, then donors (donors are only loaded when there is more than
/// one — mirror that here so the caller meters exactly what gets loaded).
/// Generic over the spec tuple so both entry points share it.
fn admit_cells<S: SpecIndex>(
    py: Python<'_>,
    admit: Option<&Py<PyAny>>,
    specs: &[S],
    kept: &[usize],
    donors: &[usize],
) -> PyResult<()> {
    let Some(admit) = admit else { return Ok(()) };
    let mut idx: Vec<usize> = kept.iter().map(|&ci| specs[ci].index()).collect();
    if donors.len() > 1 {
        idx.extend(donors.iter().map(|&ci| specs[ci].index()));
    }
    admit.call1(py, (idx,))?;
    Ok(())
}

/// The caller's own index carried in slot 0 of a serve spec tuple.
trait SpecIndex {
    fn index(&self) -> usize;
}
impl<A, B, C, D> SpecIndex for (usize, A, B, C, D) {
    fn index(&self) -> usize {
        self.0
    }
}
impl<A, B, C, D, E> SpecIndex for (usize, A, B, C, D, E) {
    fn index(&self) -> usize {
        self.0
    }
}

/// The whole serve pipeline below the cache: reference-scale selection +
/// cut + coverage-mask + SCAMIN-reconciled merge, in one call. `specs`:
/// `(index, scale, max_zoom, name, coverage)`, `index` fed back to `load_cell`.
#[pyfunction]
#[pyo3(signature = (specs, z, x, y, over_zoom, under_zoom, detail_gap, overview_detail_cutoff, max_cells, chart_detail, chart_detail_spread, chart_detail_anchor, parallelism, claim_allowed, load_cell, set_max_zoom=None, admit=None))]
#[allow(clippy::too_many_arguments)]
fn serve_tile(
    py: Python<'_>,
    specs: Vec<(usize, u32, u8, String, Option<Py<Coverage>>)>,
    z: u8,
    x: u32,
    y: u32,
    over_zoom: u8,
    under_zoom: u8,
    detail_gap: u8,
    overview_detail_cutoff: u8,
    max_cells: usize,
    // SCAMIN bias (mvt::ScaminBias): feature shows iff display_scale_denom(z)
    // <= bias.effective(scamin), scamin' = A·(scamin/A)^k. Only the final
    // drop, not selection; clamped to sane bands by `ScaminBias::new`.
    chart_detail: f64,
    chart_detail_spread: f64,
    chart_detail_anchor: f64,
    // Threads of the shared bounded cut pool this tile may use. `1` = serial;
    // `>1` cuts cells in parallel but reassembles in the same order, so the
    // output is byte-identical.
    parallelism: usize,
    claim_allowed: bool,
    load_cell: Py<PyAny>,
    // The set's advertised tileset max_zoom (the one tile SCAMIN drop must
    // exempt from overzoom). None falls back to the max per-cell max_zoom
    // charting this tile — safe (never drops) but under-declutters some tiles.
    set_max_zoom: Option<u8>,
    // Admission hook: called once, after selection and before any cell is
    // loaded, with the caller's indices (`specs[_].0`) of every cell this tile
    // will load: kept cells, then donors. The caller blocks in it until it may
    // spend the memory those cells cost (several hundred MB for a low-zoom
    // union tile), or raises (e.g. `TimeoutError`) to refuse; the error
    // propagates out of this call unchanged. Release is the caller's job (a
    // `finally` around this call). `None` = unmetered.
    admit: Option<Py<PyAny>>,
) -> PyResult<(
    Option<Py<PyBytes>>,
    Option<(bool, usize, usize, Vec<(String, u32)>)>,
)> {
    use crate::mvt::select::{select, CellDesc, Knobs};

    // Selection — coverage rings + scalars only, no decode.
    let (kept, masks, donors, claims_nodata, overflow) = {
        // `Coverage` is a frozen pyclass, so `Py::get` hands out `&inner`
        // without a borrow guard, which lets selection run with the GIL
        // released. A low-zoom tile's select over several hundred cells can
        // take seconds, and would block every other request meanwhile.
        let descs: Vec<CellDesc<'_, crate::coverage::Coverage>> = specs
            .iter()
            .map(|s| CellDesc {
                scale: s.1,
                max_zoom: s.2,
                name: &s.3,
                coverage: s.4.as_ref().map(|c| &c.get().inner),
            })
            .collect();
        let knobs = Knobs {
            over_zoom,
            under_zoom,
            detail_gap,
            overview_detail_cutoff,
            max_cells,
        };
        let sel = py.detach(|| select(&descs, z, x, y, &knobs));
        (
            sel.kept,
            sel.masks,
            sel.donors,
            sel.claims_nodata,
            sel.overflow,
        )
    };
    let overflow_out = overflow.map(|o| (o.rescued, o.kept_before_trim, o.cap, o.dropped));
    admit_cells(py, admit.as_ref(), &specs, &kept, &donors)?;

    let parallelism = parallelism.clamp(1, PARALLELISM_MAX);

    let mut cuts: Vec<Vec<u8>> = Vec::new();
    if claim_allowed && claims_nodata {
        cuts.push(crate::mvt::nodata_tile());
    }
    // Donor cuts (unmasked) for SCAMIN reconciliation — only when >1 donor.
    let mut donor_cuts: Vec<Vec<u8>> = Vec::new();
    let want_donors = donors.len() > 1;

    if parallelism <= 1 {
        for (pos, &ci) in kept.iter().enumerate() {
            // `masks[pos]`, not `kept[pos + 1..]`: only a strictly finer kept
            // cell may mask (see `select::Selection::masks`).
            let finer: Vec<Py<Coverage>> = masks[pos]
                .iter()
                .filter_map(|&j| specs[j].4.as_ref().map(|c| c.clone_ref(py)))
                .collect();
            let cell = load_cell.call1(py, (specs[ci].0,))?;
            let cut: Option<Vec<u8>> = cell
                .call_method1(py, "cut", (z, x, y, finer))?
                .extract(py)?;
            if let Some(data) = cut {
                cuts.push(data);
            }
        }
        if want_donors {
            for &ci in &donors {
                let cell = load_cell.call1(py, (specs[ci].0,))?;
                let none: Option<Vec<Py<Coverage>>> = None;
                let d: Option<Vec<u8>> =
                    cell.call_method1(py, "cut", (z, x, y, none))?.extract(py)?;
                if let Some(data) = d {
                    donor_cuts.push(data);
                }
            }
        }
    } else {
        // Fan per-cell cuts across the shared rayon pool. GIL-held loading of
        // decoded `Cell`s must happen here so the geometry cut (py.detach)
        // touches no Python object; handles live in these Vecs for lifetime.
        let kept_objs: Vec<Py<PyAny>> = kept
            .iter()
            .map(|&ci| load_cell.call1(py, (specs[ci].0,)))
            .collect::<PyResult<_>>()?;
        let kept_cells: Vec<&Cell> = kept_objs
            .iter()
            .map(|o| {
                o.bind(py)
                    .downcast::<Cell>()
                    .map(|b| b.get())
                    .map_err(PyErr::from)
            })
            .collect::<PyResult<_>>()?;
        let kept_tasks: Vec<crate::mvt::CutTask<'_>> = kept_cells
            .iter()
            .enumerate()
            .map(|(pos, cell)| crate::mvt::CutTask {
                tiler: &cell.tiler,
                // `masks[pos]` — see the serial branch above.
                finer: masks[pos]
                    .iter()
                    .filter_map(|&j| specs[j].4.as_ref().map(|c| &c.bind(py).get().inner))
                    .collect(),
            })
            .collect();

        let donor_objs: Vec<Py<PyAny>> = if want_donors {
            donors
                .iter()
                .map(|&ci| load_cell.call1(py, (specs[ci].0,)))
                .collect::<PyResult<_>>()?
        } else {
            Vec::new()
        };
        let donor_cells: Vec<&Cell> = donor_objs
            .iter()
            .map(|o| {
                o.bind(py)
                    .downcast::<Cell>()
                    .map(|b| b.get())
                    .map_err(PyErr::from)
            })
            .collect::<PyResult<_>>()?;
        let donor_tasks: Vec<crate::mvt::CutTask<'_>> = donor_cells
            .iter()
            .map(|cell| crate::mvt::CutTask {
                tiler: &cell.tiler,
                finer: Vec::new(),
            })
            .collect();

        let (kept_res, donor_res) = py.detach(|| {
            (
                crate::mvt::cut_tiles(&kept_tasks, z, x, y, parallelism),
                crate::mvt::cut_tiles(&donor_tasks, z, x, y, parallelism),
            )
        });
        cuts.extend(kept_res.into_iter().flatten());
        donor_cuts.extend(donor_res.into_iter().flatten());
    }
    if cuts.is_empty() {
        return Ok((None, overflow_out));
    }

    let merged = if !donor_cuts.is_empty() {
        py.detach(|| crate::mvt::merge::merge_tiles_reconciled(&cuts, &donor_cuts, z))
            .map_err(|e| ChartError::new_err(format!("tile merge failed: {e}")))?
    } else if cuts.len() == 1 {
        cuts.into_iter().next().expect("len == 1")
    } else {
        py.detach(|| crate::mvt::merge::merge_tiles(&cuts))
            .map_err(|e| ChartError::new_err(format!("tile merge failed: {e}")))?
    };
    // Drop features SCAMIN would hide at integer zoom z, unless this is the
    // overzoomed finest tile (z >= max_zoom). Runs after reconciliation, so a
    // legitimately loosened gate is respected.
    let max_zoom = set_max_zoom.unwrap_or_else(|| specs.iter().map(|s| s.2).max().unwrap_or(0));
    let bias = ScaminBias::new(chart_detail, chart_detail_spread, chart_detail_anchor);
    let merged = py
        .detach(|| crate::mvt::drop_scamin_hidden_tile(&merged, z, max_zoom, bias))
        .map_err(|e| ChartError::new_err(format!("scamin drop failed: {e}")))?;
    if merged.is_empty() {
        return Ok((None, overflow_out));
    }
    Ok((Some(PyBytes::new(py, &merged).unbind()), overflow_out))
}

/// One chart set's cells, kept on the Rust side so asking which of them chart
/// a tile is one call instead of one per cell.
#[pyclass(frozen, module = "chartcore")]
struct ChartIndex {
    cells: Vec<(crate::mvt::plan::Extent, Option<Py<Coverage>>)>,
}

#[pymethods]
impl ChartIndex {
    /// `cells` is `(extent (w, s, e, n), coverage or None)` per cell.
    #[new]
    fn new(cells: Vec<((f64, f64, f64, f64), Option<Py<Coverage>>)>) -> ChartIndex {
        ChartIndex {
            cells: cells
                .into_iter()
                .map(|((w, s, e, n), c)| ([w, s, e, n], c))
                .collect(),
        }
    }

    /// `(position, "full" | "partial")` of every cell that charts the tile,
    /// in order. A cell without a coverage goes by its extent: "partial".
    fn charting(&self, z: u8, x: u32, y: u32) -> Vec<(usize, &'static str)> {
        use crate::mvt::TileState;
        self.cells
            .iter()
            .enumerate()
            .filter_map(|(i, (ext, cov))| {
                let cov = cov.as_ref().map(|c| &c.get().inner);
                match crate::mvt::plan::cell_tile_state(ext, cov, z, x, y) {
                    TileState::Uncovered => None,
                    TileState::Partial => Some((i, "partial")),
                    TileState::Full => Some((i, "full")),
                }
            })
            .collect()
    }
}

/// Every z/x/y in `min_zoom..=max_zoom` that some cell charts, coarsest zoom
/// first: the disk pre-render plan. `cells` is `(extent (w, s, e, n), coverage
/// or None)` per cell. See `chartcore::mvt::plan`; the backend's Python
/// planner (`CellWarmer._pretile_tiles`) must give the same answer.
#[pyfunction]
fn charted_tiles(
    py: Python<'_>,
    cells: Vec<((f64, f64, f64, f64), Option<PyRef<'_, Coverage>>)>,
    min_zoom: u8,
    max_zoom: u8,
) -> Vec<(u8, u32, u32)> {
    let cells: Vec<(crate::mvt::plan::Extent, Option<&crate::coverage::Coverage>)> = cells
        .iter()
        .map(|((w, s, e, n), c)| ([*w, *s, *e, *n], c.as_ref().map(|c| &c.inner)))
        .collect();
    py.detach(|| crate::mvt::plan::charted_tiles(&cells, min_zoom, max_zoom))
}

/// The union serve pipeline for `/tiles/all`: same selection as
/// [`serve_tile`], run once over pooled cells from every subscribed chart set,
/// plus per-feature `"set"` tags.
#[pyfunction]
#[pyo3(signature = (specs, z, x, y, over_zoom, under_zoom, detail_gap, overview_detail_cutoff, max_cells, chart_detail, chart_detail_spread, chart_detail_anchor, parallelism, claim_allowed, load_cell, set_max_zoom=None, admit=None, reuse=false))]
#[allow(clippy::too_many_arguments)]
fn serve_tile_union(
    py: Python<'_>,
    // (index, scale, max_zoom, name, coverage, set_id): set_id is the only
    // addition over `serve_tile`'s specs, carried purely for the "set" tag.
    specs: Vec<(usize, u32, u8, String, Option<Py<Coverage>>, String)>,
    z: u8,
    x: u32,
    y: u32,
    over_zoom: u8,
    under_zoom: u8,
    detail_gap: u8,
    overview_detail_cutoff: u8,
    max_cells: usize,
    chart_detail: f64,
    chart_detail_spread: f64,
    chart_detail_anchor: f64,
    // Same parallelism knob, clamp, and byte-identical guarantee as `serve_tile`.
    parallelism: usize,
    claim_allowed: bool,
    load_cell: Py<PyAny>,
    set_max_zoom: Option<u8>,
    // Admission hook, as in [`serve_tile`].
    admit: Option<Py<PyAny>>,
    // Keep the geometry each cell simplifies for this zoom, for the next tile
    // (`Cell.release_prepared` drops it, `Cell.prepared_bytes` sizes it). For
    // bulk renders that walk a zoom; same bytes either way.
    reuse: bool,
) -> PyResult<(
    Option<Py<PyBytes>>,
    Option<(bool, usize, usize, Vec<(String, u32)>)>,
)> {
    use crate::mvt::select::{select, CellDesc, Knobs};
    use crate::mvt::union::{render, UnionCell, UnionTile};

    let (kept, masks, donors, claims_nodata, overflow) = {
        // Select with the GIL released, see [`serve_tile`].
        let descs: Vec<CellDesc<'_, crate::coverage::Coverage>> = specs
            .iter()
            .map(|s| CellDesc {
                scale: s.1,
                max_zoom: s.2,
                name: &s.3,
                coverage: s.4.as_ref().map(|c| &c.get().inner),
            })
            .collect();
        let knobs = Knobs {
            over_zoom,
            under_zoom,
            detail_gap,
            overview_detail_cutoff,
            max_cells,
        };
        let sel = py.detach(|| select(&descs, z, x, y, &knobs));
        (
            sel.kept,
            sel.masks,
            sel.donors,
            sel.claims_nodata,
            sel.overflow,
        )
    };
    let overflow_out = overflow.map(|o| (o.rescued, o.kept_before_trim, o.cap, o.dropped));
    admit_cells(py, admit.as_ref(), &specs, &kept, &donors)?;

    let load = |indices: &[usize]| -> PyResult<Vec<Py<PyAny>>> {
        indices
            .iter()
            .map(|&ci| load_cell.call1(py, (specs[ci].0,)))
            .collect()
    };
    fn cells<'a>(py: Python<'a>, objs: &'a [Py<PyAny>]) -> PyResult<Vec<&'a Cell>> {
        objs.iter()
            .map(|o| Ok(o.bind(py).downcast::<Cell>()?.get()))
            .collect()
    }
    let kept_objs = load(&kept)?;
    // a lone donor has nothing to reconcile with
    let donor_objs = load(if donors.len() > 1 { &donors } else { &[] })?;
    let kept_cells: Vec<UnionCell<'_>> = cells(py, &kept_objs)?
        .into_iter()
        .enumerate()
        .map(|(pos, cell)| UnionCell {
            tiler: &cell.tiler,
            // `masks[pos]`, not `kept[pos + 1..]`: only a strictly finer kept
            // cell may mask (see `select::Selection::masks`).
            finer: masks[pos]
                .iter()
                .filter_map(|&j| specs[j].4.as_ref().map(|c| &c.get().inner))
                .collect(),
            set_id: &specs[kept[pos]].5,
        })
        .collect();
    let donor_cells: Vec<&crate::mvt::CellTiler> = cells(py, &donor_objs)?
        .into_iter()
        .map(|c| &c.tiler)
        .collect();
    let tile = UnionTile {
        zoom: z,
        x,
        y,
        claim: claim_allowed && claims_nodata,
        max_zoom: set_max_zoom.unwrap_or_else(|| specs.iter().map(|s| s.2).max().unwrap_or(0)),
        bias: ScaminBias::new(chart_detail, chart_detail_spread, chart_detail_anchor),
        parallelism: parallelism.clamp(1, PARALLELISM_MAX),
        keep: if reuse {
            crate::mvt::Keep::Reuse
        } else {
            crate::mvt::Keep::Nothing
        },
    };
    let merged = py.detach(|| render(&kept_cells, &donor_cells, &tile));
    if merged.is_empty() {
        return Ok((None, overflow_out));
    }
    Ok((Some(PyBytes::new(py, &merged).unbind()), overflow_out))
}

/// Diagnostic: reference-scale selection for a tile, no decode. Returns
/// `(kept, rescued, claims_nodata)`; same inputs as `serve_tile`'s selection,
/// for reproducing seam decisions from a script.
#[pyfunction]
#[allow(clippy::too_many_arguments)]
fn select_debug(
    py: Python<'_>,
    specs: Vec<(usize, u32, u8, String, Option<Py<Coverage>>)>,
    z: u8,
    x: u32,
    y: u32,
    over_zoom: u8,
    under_zoom: u8,
    detail_gap: u8,
    overview_detail_cutoff: u8,
    max_cells: usize,
) -> PyResult<(Vec<(String, u32, u8)>, bool, bool)> {
    use crate::mvt::select::{select, CellDesc, Knobs};
    let guards: Vec<Option<PyRef<'_, Coverage>>> = specs
        .iter()
        .map(|s| s.4.as_ref().map(|c| c.borrow(py)))
        .collect();
    let descs: Vec<CellDesc<'_, crate::coverage::Coverage>> = specs
        .iter()
        .zip(&guards)
        .map(|(s, g)| CellDesc {
            scale: s.1,
            max_zoom: s.2,
            name: &s.3,
            coverage: g.as_ref().map(|r| &r.inner),
        })
        .collect();
    let sel = select(
        &descs,
        z,
        x,
        y,
        &Knobs {
            over_zoom,
            under_zoom,
            detail_gap,
            overview_detail_cutoff,
            max_cells,
        },
    );
    let kept = sel
        .kept
        .iter()
        .map(|&i| (descs[i].name.to_string(), descs[i].scale, descs[i].max_zoom))
        .collect();
    Ok((kept, sel.rescued, sel.claims_nodata))
}

/// Layer names present in an encoded MVT tile (tests/diagnostics).
#[pyfunction]
fn tile_layers(tile: Vec<u8>) -> PyResult<Vec<String>> {
    let decoded = decode_tile(&tile).map_err(|e| ChartError::new_err(e))?;
    Ok(decoded.layers.into_iter().map(|l| l.name).collect())
}

/// Feature tag dicts of one layer in an encoded MVT tile
/// (tests/diagnostics; empty when the layer is absent).
#[pyfunction]
fn tile_feature_tags<'py>(
    py: Python<'py>,
    tile: Vec<u8>,
    layer: &str,
) -> PyResult<Vec<Bound<'py, PyDict>>> {
    use crate::mvt::TagValue;
    let decoded = decode_tile(&tile).map_err(|e| ChartError::new_err(e))?;
    let mut out = Vec::new();
    for l in decoded.layers.into_iter().filter(|l| l.name == layer) {
        for f in &l.features {
            let d = PyDict::new(py);
            for (k, v) in &f.tags {
                match v {
                    TagValue::Str(s) => d.set_item(k, s)?,
                    TagValue::Double(x) => d.set_item(k, x)?,
                    TagValue::Int(i) => d.set_item(k, i)?,
                    TagValue::Bool(b) => d.set_item(k, b)?,
                }
            }
            out.push(d);
        }
    }
    Ok(out)
}

/// (min_zoom, max_zoom) for a chart's compilation scale.
#[pyfunction]
fn zoom_range_for_scale(scale: u32) -> (u8, u8) {
    crate::mvt::zoom_range_for_scale(scale)
}

/// Ensure the pinned `oexserverd` vendor binary exists in `cache_dir`
/// (public download, skipped when present); returns the executable path.
#[pyfunction]
fn ensure_daemon(py: Python<'_>, cache_dir: PathBuf) -> PyResult<String> {
    let path = py
        .detach(|| crate::oex::ensure_daemon(&cache_dir))
        .map_err(|e| DaemonError::new_err(e.to_string()))?;
    Ok(path.to_string_lossy().into_owned())
}

/// Generate the system fingerprint via `oexserverd -g`: returns
/// (fpr_file_name, hex_value) — the shop's (xfprName, xfpr).
#[pyfunction]
#[pyo3(signature = (daemon, tmp_dir, timeout=60.0))]
fn get_fingerprint(
    py: Python<'_>,
    daemon: PathBuf,
    tmp_dir: PathBuf,
    timeout: f64,
) -> PyResult<(String, String)> {
    let fpr = py
        .detach(|| crate::oex::get_fingerprint(&daemon, &tmp_dir, Duration::from_secs_f64(timeout)))
        .map_err(oex_err)?;
    Ok((fpr.name, fpr.value_hex))
}

/// `props` dict → typed MVT tags: `str` → string, `bool` → bool (checked
/// before `int` — Python `bool` is an `int` subclass), `int` → sint,
/// `float` → double. Shared by [`build_pmtiles`]/[`build_vector_pmtiles`].
fn dict_to_tags(
    py: Python<'_>,
    props: &Py<PyDict>,
) -> PyResult<Vec<(String, crate::mvt::TagValue)>> {
    use crate::mvt::TagValue;
    let mut tags: Vec<(String, TagValue)> = Vec::new();
    for (k, v) in props.bind(py).iter() {
        let key: String = k.extract()?;
        let tag = if let Ok(b) = v.downcast::<pyo3::types::PyBool>() {
            TagValue::Bool(b.is_true())
        } else if let Ok(s) = v.extract::<String>() {
            TagValue::Str(s)
        } else if let Ok(i) = v.extract::<i64>() {
            TagValue::Int(i)
        } else if let Ok(f) = v.extract::<f64>() {
            TagValue::Double(f)
        } else {
            return Err(PyValueError::new_err(format!(
                "unsupported tag value type for key {key:?}: {}",
                v.get_type().name()?
            )));
        };
        tags.push((key, tag));
    }
    Ok(tags)
}

/// Feature's start zoom (rank tier) from the `min_zoom` prop; also stays an
/// MVT tag for the frontend's label sort-key. Clamped to `0..=max_zoom` so
/// an out-of-range rank still lands at the deepest tile (visible via overzoom).
fn feature_min_zoom(py: Python<'_>, props: &Py<PyDict>, max_zoom: u8) -> PyResult<Option<u8>> {
    Ok(props
        .bind(py)
        .get_item("min_zoom")?
        .and_then(|v| v.extract::<i64>().ok())
        .map(|z| z.clamp(0, max_zoom as i64) as u8))
}

/// Bake point features into an MVT PMTiles archive (gdal-free ingest-bake).
/// A feature's integer `min_zoom` prop places it only from that rank
/// upward, so low zooms stay light; absent/non-int tiles across full range.
#[pyfunction]
fn build_pmtiles(
    py: Python<'_>,
    features: Vec<(f64, f64, Py<PyDict>)>,
    layer: String,
    min_zoom: u8,
    max_zoom: u8,
    out: PathBuf,
) -> PyResult<usize> {
    use crate::coords::LLBox;
    use crate::mvt::{build_point_tileset, PointFeature};
    use crate::pmtiles::{write_archive_to_path, ArchiveInfo};

    if min_zoom > max_zoom {
        return Err(PyValueError::new_err(format!(
            "empty zoom range {min_zoom}..{max_zoom}"
        )));
    }
    if max_zoom >= 32 {
        return Err(PyValueError::new_err("max_zoom must be < 32"));
    }

    // Tag conversion on the GIL (cheap); tiling below detaches.
    let mut points: Vec<PointFeature> = Vec::with_capacity(features.len());
    let (mut w, mut e, mut s, mut n) = (f64::MAX, f64::MIN, f64::MAX, f64::MIN);
    for (lon, lat, props) in &features {
        let tags = dict_to_tags(py, props)?;
        let feat_min_zoom = feature_min_zoom(py, props, max_zoom)?;

        w = w.min(*lon);
        e = e.max(*lon);
        s = s.min(*lat);
        n = n.max(*lat);
        points.push(PointFeature {
            lon: *lon,
            lat: *lat,
            tags,
            min_zoom: feat_min_zoom,
        });
    }

    let bounds = if points.is_empty() {
        LLBox::default()
    } else {
        LLBox {
            w_lon: w,
            e_lon: e,
            s_lat: s,
            n_lat: n,
        }
    };

    let ((tiles, info), _) = py.detach(|| {
        let ts = build_point_tileset(&points, &layer, min_zoom, max_zoom);
        let info = ArchiveInfo {
            name: layer.clone(),
            bounds,
            min_zoom,
            max_zoom,
            layers: ts.layers.iter().cloned().collect(),
        };
        ((ts.tiles, info), ())
    });

    let count = tiles.len();
    write_archive_to_path(&out, &tiles, &info)
        .map_err(|e| ChartError::new_err(format!("writing {}: {e}", out.display())))?;
    Ok(count)
}

/// Bake point and line features into one multi-layer MVT archive, the
/// line-capable sibling of [`build_pmtiles`], used by the OSM basemap bake
/// (`mivnav.features.osm.ingest`). No polygons.
#[pyfunction]
fn build_vector_pmtiles(
    py: Python<'_>,
    point_layers: Vec<(String, Vec<(f64, f64, Py<PyDict>)>)>,
    line_layers: Vec<(String, Vec<(Vec<(f64, f64)>, Py<PyDict>)>)>,
    min_zoom: u8,
    max_zoom: u8,
    out: PathBuf,
) -> PyResult<usize> {
    use crate::coords::LLBox;
    use crate::mvt::{build_layer_tileset, VectorFeature, VectorGeom};
    use crate::pmtiles::{write_archive_to_path, ArchiveInfo};

    if min_zoom > max_zoom {
        return Err(PyValueError::new_err(format!(
            "empty zoom range {min_zoom}..{max_zoom}"
        )));
    }
    if max_zoom >= 32 {
        return Err(PyValueError::new_err("max_zoom must be < 32"));
    }

    let (mut w, mut e, mut s, mut n) = (f64::MAX, f64::MIN, f64::MAX, f64::MIN);
    let mut named_layers: Vec<(String, Vec<VectorFeature>)> = Vec::new();

    for (name, features) in &point_layers {
        let mut out_feats = Vec::with_capacity(features.len());
        for (lon, lat, props) in features {
            let tags = dict_to_tags(py, props)?;
            let feat_min_zoom = feature_min_zoom(py, props, max_zoom)?;
            w = w.min(*lon);
            e = e.max(*lon);
            s = s.min(*lat);
            n = n.max(*lat);
            out_feats.push(VectorFeature {
                geom: VectorGeom::Point(*lon, *lat),
                tags,
                min_zoom: feat_min_zoom,
            });
        }
        named_layers.push((name.clone(), out_feats));
    }

    for (name, features) in &line_layers {
        let mut out_feats = Vec::with_capacity(features.len());
        for (coords, props) in features {
            if coords.len() < 2 {
                continue;
            }
            let tags = dict_to_tags(py, props)?;
            let feat_min_zoom = feature_min_zoom(py, props, max_zoom)?;
            for &(lon, lat) in coords {
                w = w.min(lon);
                e = e.max(lon);
                s = s.min(lat);
                n = n.max(lat);
            }
            out_feats.push(VectorFeature {
                geom: VectorGeom::Line(coords.clone()),
                tags,
                min_zoom: feat_min_zoom,
            });
        }
        named_layers.push((name.clone(), out_feats));
    }

    let bounds = if w > e {
        LLBox::default()
    } else {
        LLBox {
            w_lon: w,
            e_lon: e,
            s_lat: s,
            n_lat: n,
        }
    };

    let ((tiles, info), _) = py.detach(|| {
        let layer_refs: Vec<(&str, &[VectorFeature])> = named_layers
            .iter()
            .map(|(name, feats)| (name.as_str(), feats.as_slice()))
            .collect();
        let ts = build_layer_tileset(&layer_refs, min_zoom, max_zoom);
        let info = ArchiveInfo {
            name: "osm".to_string(),
            bounds,
            min_zoom,
            max_zoom,
            layers: ts.layers.iter().cloned().collect(),
        };
        ((ts.tiles, info), ())
    });

    let count = tiles.len();
    write_archive_to_path(&out, &tiles, &info)
        .map_err(|e| ChartError::new_err(format!("writing {}: {e}", out.display())))?;
    Ok(count)
}

/// Bake raster XYZ tiles into a PMTiles v3 archive, streaming: the raster
/// counterpart of [`build_pmtiles`].
#[pyfunction]
fn build_raster_pmtiles(
    py: Python<'_>,
    out: PathBuf,
    tiles: Bound<'_, PyAny>,
    name: String,
    bounds: (f64, f64, f64, f64),
    min_zoom: u8,
    max_zoom: u8,
    tile_type: u8,
    tile_format: String,
) -> PyResult<usize> {
    use crate::pmtiles::{
        finish_raster_archive, spool_raster_tiles, RasterArchiveInfo, RasterTile,
    };

    if min_zoom > max_zoom {
        return Err(PyValueError::new_err(format!(
            "empty zoom range {min_zoom}..{max_zoom}"
        )));
    }

    let (w, s, e, n) = bounds;
    let info = RasterArchiveInfo {
        name,
        bounds: LLBox {
            w_lon: w,
            e_lon: e,
            s_lat: s,
            n_lat: n,
        },
        min_zoom,
        max_zoom,
        tile_type,
        tile_format,
    };

    // Pass 1: drive under the GIL; extract each tile's bytes as a borrowed
    // &[u8] view. `Vec<u8>: FromPyObject` would copy element by element, which
    // is very slow for 100 KB+ imagery tiles.
    let source_error = |e: PyErr| io::Error::other(e.to_string());
    let rust_iter = tiles
        .try_iter()?
        .map(move |item| -> io::Result<RasterTile> {
            let item = item.map_err(source_error)?;
            let (z, x, y, data): (u8, u32, u32, Bound<'_, PyBytes>) =
                item.extract().map_err(source_error)?;
            Ok((z, x, y, data.as_bytes().to_vec()))
        });
    let spooled = spool_raster_tiles(&out, rust_iter)
        .map_err(|e| ChartError::new_err(format!("writing {}: {e}", out.display())))?;

    // Pass 2 touches no Python object — release the GIL for it.
    let count = py
        .detach(|| finish_raster_archive(&out, &spooled, &info))
        .map_err(|e| ChartError::new_err(format!("writing {}: {e}", out.display())))?;
    Ok(count)
}

/// Is this file a chart this bridge can open, and does it need the daemon?
/// Returns "oesu" / "oesenc" (daemon), "senc" or "s57" (S-57 base cell,
/// `.000`; read directly with its update files) or None.
#[pyfunction]
fn chart_kind(path: PathBuf) -> Option<&'static str> {
    if crate::s57::is_base_cell(&path) {
        return Some("s57");
    }
    match ChartKind::from_path(&path)? {
        ChartKind::Oesu => Some("oesu"),
        ChartKind::Oesenc => Some("oesenc"),
        ChartKind::Senc => Some("senc"),
    }
}

/// Render one ATON symbol key to a pivot-centred SVG, or None for a
/// non-ATON key (frontend treats a 404 as expected, not an error). `roles`
/// swaps day colours for `#fe00XX` theme-substitution sentinels; default day paint.
#[pyfunction]
#[pyo3(signature = (key, roles = false))]
fn render_aton_icon(py: Python<'_>, key: &str, roles: bool) -> Option<String> {
    let mode = if roles {
        crate::icons::ColourMode::Roles
    } else {
        crate::icons::ColourMode::Day
    };
    // Pure CPU over a &str — no Python objects touched, so release the GIL.
    py.detach(|| crate::icons::pack::render_with(key, mode).ok())
}

#[pymodule]
pub fn chartcore(m: &Bound<'_, PyModule>) -> PyResult<()> {
    m.add("__version__", crate::version())?;
    m.add("ChartError", m.py().get_type::<ChartError>())?;
    m.add("DecryptError", m.py().get_type::<DecryptError>())?;
    m.add("ExpiredError", m.py().get_type::<ExpiredError>())?;
    m.add("DaemonError", m.py().get_type::<DaemonError>())?;
    m.add_class::<Daemon>()?;
    m.add_class::<Cell>()?;
    m.add_class::<S52>()?;
    m.add_class::<Coverage>()?;
    m.add_class::<HazardIndex>()?;
    m.add_class::<ChartIndex>()?;
    m.add_function(wrap_pyfunction!(charted_tiles, m)?)?;
    m.add_function(wrap_pyfunction!(verify_route, m)?)?;
    mesh::register(m)?;
    m.add_function(wrap_pyfunction!(mivnav_seal_artifact, m)?)?;
    m.add_function(wrap_pyfunction!(s52_default_cache_dir, m)?)?;
    m.add_function(wrap_pyfunction!(read_header, m)?)?;
    m.add_function(wrap_pyfunction!(merge_tiles, m)?)?;
    m.add_function(wrap_pyfunction!(merge_tiles_tagged, m)?)?;
    m.add_function(wrap_pyfunction!(merge_tiles_reconciled, m)?)?;
    m.add_function(wrap_pyfunction!(install_gdal_log, m)?)?;
    m.add_function(wrap_pyfunction!(gdal_log, m)?)?;
    m.add_function(wrap_pyfunction!(provoke_gdal_error_for_test, m)?)?;
    m.add_function(wrap_pyfunction!(nodata_tile, m)?)?;
    m.add_function(wrap_pyfunction!(serve_tile, m)?)?;
    m.add_function(wrap_pyfunction!(serve_tile_union, m)?)?;
    m.add_function(wrap_pyfunction!(select_debug, m)?)?;
    m.add_function(wrap_pyfunction!(tile_layers, m)?)?;
    m.add_function(wrap_pyfunction!(tile_feature_tags, m)?)?;
    m.add_function(wrap_pyfunction!(zoom_range_for_scale, m)?)?;
    m.add_function(wrap_pyfunction!(ensure_daemon, m)?)?;
    m.add_function(wrap_pyfunction!(get_fingerprint, m)?)?;
    m.add_function(wrap_pyfunction!(chart_kind, m)?)?;
    m.add_function(wrap_pyfunction!(build_pmtiles, m)?)?;
    m.add_function(wrap_pyfunction!(build_vector_pmtiles, m)?)?;
    m.add_function(wrap_pyfunction!(build_raster_pmtiles, m)?)?;
    m.add_function(wrap_pyfunction!(render_aton_icon, m)?)?;
    Ok(())
}
