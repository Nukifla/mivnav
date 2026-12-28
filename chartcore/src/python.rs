// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! Python bindings (`pyo3` feature). Everything touching decrypted chart data
//! runs in-process here (see [`crate::oex`]). Besides tiling it exposes
//! routing: the fine search (`artifact_route`), the `.mivnav` engine
//! (`mivnav_route`, `mivnav_coarse_route`, the build),
//! `routing_corridor_bbox`, and [`HazardIndex`]/`verify_route` for checking a
//! drawn route (see [`crate::routing`]).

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
    /// The fine search's per-cell constraint parts, kept across routing
    /// calls.
    constraints: crate::routing::artifact::constraints::PartsCache,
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

/// The routing core's view of a query's `Cell`s: each decoded cell's
/// constraint parts come from its own cache.
fn cached_parts<'a>(
    cells: &'a [PyRef<'_, Cell>],
) -> crate::routing::artifact::constraints::CachedParts<'a> {
    crate::routing::artifact::constraints::CachedParts::new(
        cells
            .iter()
            .map(|c| (c.tiler.cell(), &c.constraints))
            .collect(),
    )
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
                constraints: Default::default(),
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

    /// Estimated bytes held by this cell's routing-constraint cache. Grows
    /// after open, as routes are planned over the cell, and is not part of
    /// `approx_bytes`, which is fixed at open.
    #[getter]
    fn constraint_cache_bytes(&self) -> usize {
        self.constraints.approx_bytes()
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
    /// unbuffered. `None` when this cell charts none. Not a cost (that is
    /// `survey_union`): a finished route's legs are checked against it, and
    /// against `openable_bridge_union`, to fill
    /// `PlanResponse.check_manually_legs`.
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
    crate::routing::corridor::verify_route_legs(&waypoints, &rings)
}

/// The lon/lat area the fine search (`artifact_route`) for this
/// `from`/`to` might search — `(w, s, e, n)` degrees, same convention
/// `HazardIndex.extent` uses. The backend selects candidate cells by this
/// box so the two stay in sync — see
/// `crate::routing::corridor::corridor_bbox_lonlat`.
#[pyfunction]
fn routing_corridor_bbox(
    from_lon: f64,
    from_lat: f64,
    to_lon: f64,
    to_lat: f64,
) -> (f64, f64, f64, f64) {
    let from = crate::coords::lat_lon_to_world(from_lat, from_lon);
    let to = crate::coords::lat_lon_to_world(to_lat, to_lon);
    crate::routing::corridor_bbox_lonlat(from, to)
}

/// A route found by the fine search (`crate::routing::artifact`). Handed out
/// by [`artifact_route`].
#[pyclass(module = "chartcore", frozen)]
struct ArtifactRoute {
    inner: crate::routing::ArtifactRoute,
}

#[pymethods]
impl ArtifactRoute {
    /// `(lon, lat)` pairs, start to end inclusive. Both ends are grid cell
    /// centres, not the requested points, so two nearby clicks give the same
    /// route. `start_snap_m`/`end_snap_m` say how far that moved them.
    #[getter]
    fn waypoints(&self) -> Vec<(f64, f64)> {
        self.inner.waypoints.clone()
    }

    #[getter]
    fn distance_m(&self) -> f64 {
        self.inner.distance_m
    }

    /// One entry per leg (`len(waypoints) - 1`): `True` where the exact
    /// verifier (`crate::routing::corridor::verify_route_legs`, as in
    /// [`verify_route`]) could not confirm that leg clear of the hard
    /// constraint union.
    #[getter]
    fn approximate_legs(&self) -> Vec<bool> {
        self.inner.approximate_legs.clone()
    }

    /// One entry per leg: `True` where the leg used endpoint grace (crossed
    /// uncharted water within the grace radius of a requested endpoint),
    /// crosses unsurveyed water, or crosses an openable `BRIDGE` this boat
    /// cannot clear closed. Never a reason the route was shaped or refused.
    #[getter]
    fn check_manually_legs(&self) -> Vec<bool> {
        self.inner.check_manually_legs.clone()
    }

    /// `True` when no route existed without crossing a "may be deep
    /// enough" `DEPARE` (`DRVAL1` shallower than required, `DRVAL2`
    /// deeper), and this one does. Those legs are in `check_manually_legs`.
    #[getter]
    fn crosses_depth_band(&self) -> bool {
        self.inner.depth_band_legs.iter().any(|&b| b)
    }

    /// Ground metres between the requested start and `waypoints[0]`. Nonzero
    /// even for a navigable start, by up to half a grid diagonal, because the
    /// endpoint snaps to a cell centre.
    #[getter]
    fn start_snap_m(&self) -> f64 {
        self.inner.start_snap_m
    }

    /// The same, for the destination.
    #[getter]
    fn end_snap_m(&self) -> f64 {
        self.inner.end_snap_m
    }

    #[getter]
    fn grid_dims(&self) -> (u32, u32) {
        (
            self.inner.diagnostics.grid_cols,
            self.inner.diagnostics.grid_rows,
        )
    }

    /// The resolution actually searched at, metres per cell.
    #[getter]
    fn cell_size_m(&self) -> f64 {
        self.inner.diagnostics.cell_size_m
    }

    /// The ladder rung chosen for this corridor
    /// (`{2,4,8,16,32,64,128,256,1024}` metres), before the grid's own cell
    /// budget could force anything coarser.
    #[getter]
    fn ladder_cell_m(&self) -> f64 {
        self.inner.diagnostics.ladder_cell_m
    }

    /// `finest_allowed_cell` for these charts: `max(2m, scale/2000,
    /// catzoc_horizontal/4)`, ladder-snapped. What the source allows, whatever
    /// the corridor size: the first number to look at when a channel is
    /// inexplicably closed.
    #[getter]
    fn finest_allowed_cell_m(&self) -> f64 {
        self.inner.diagnostics.finest_allowed_cell_m
    }

    /// The coarsest CATZOC horizontal figure applied, after the mode scaling:
    /// how far hard hazards were actually grown, in metres.
    #[getter]
    fn catzoc_horizontal_m(&self) -> f64 {
        self.inner.diagnostics.catzoc_horizontal_m
    }

    /// The finest compilation-scale denominator over the cells consulted
    /// (1:12 000 -> 12000); `0` when none recorded one.
    #[getter]
    fn compilation_scale(&self) -> u32 {
        self.inner.diagnostics.compilation_scale
    }

    #[getter]
    fn blocked_cells(&self) -> u32 {
        self.inner.diagnostics.blocked_cells
    }

    /// Grid cells that are unknown water, i.e. outside every cell's `M_COVR`
    /// coverage. Blocking unless graced.
    #[getter]
    fn unknown_cells(&self) -> u32 {
        self.inner.diagnostics.unknown_cells
    }

    #[getter]
    fn nodes_expanded(&self) -> u32 {
        self.inner.diagnostics.nodes_expanded
    }

    #[getter]
    fn corridor_widen_attempts(&self) -> u32 {
        self.inner.diagnostics.corridor_widen_attempts
    }

    /// The route's own integrated cost in integer millimetre-equivalents.
    /// Reported, not compared to a bound.
    #[getter]
    fn route_cost_mm(&self) -> i64 {
        self.inner.diagnostics.route_cost_mm
    }

    fn __repr__(&self) -> String {
        let n_approx = self.inner.approximate_legs.iter().filter(|&&a| a).count();
        let n_manual = self
            .inner
            .check_manually_legs
            .iter()
            .filter(|&&a| a)
            .count();
        format!(
            "<ArtifactRoute {} waypoints, {:.0}m, {:.0}m/cell, {n_approx} approximate, {n_manual} check-manually>",
            self.inner.waypoints.len(),
            self.inner.distance_m,
            self.inner.diagnostics.cell_size_m,
        )
    }
}

/// The fine search over one corridor (`crate::routing::artifact`). The backend
/// runs it for every stitched leg and smoothing window; `mivnav_route` runs it
/// for the direct search.
///
/// It takes decoded `Cell`s, not prebuilt [`HazardIndex`]es, because it reads
/// more classes than those hold and buffers each feature by its own `CATZOC`.
/// Pass every cell the corridor might cross; `routing_corridor_bbox` gives the
/// box to select them by.
///
/// - `endpoint_grace_radius_m` (default `150.0`): how far from the requested
///   start/destination a leg may cross uncharted water. Never land or a known
///   hazard. `0.0` disables it.
/// - `catzoc_allowance_mode` (default `"full"`): `"full"`, `"half"`,
///   `"depth_only"` or `"off"`, see `crate::routing::artifact::catzoc` for the
///   figures. Anything unrecognised counts as `"full"`, the strictest. On
///   charts with no `M_QUAL` at all, `"full"` buffers every hazard by a
///   kilometre.
/// - `allow_restricted_entry` (default `False`): releases `RESARE` `RESTRN=8`
///   (entry restricted), `MARCUL` and `FSHFAC` together, down to a soft-avoid
///   cost. Never releases `RESTRN=7` (entry prohibited).
///
/// `required_depth_m` is `draft + under_keel_margin_m` already combined;
/// `required_air_draft_m` is mast height, `0.0` = no overhead check;
/// `lateral_margin_m` is buffered onto every hard feature. The weights are the
/// `RoutingConfig` dials, all defaulting to `0.0`/off.
///
/// `None` when no path exists within the corridor ladder, or when an endpoint
/// is blocked and no navigable cell lies within the grace radius. There is no
/// partial route.
///
/// Releases the GIL: a search is pure CPU over owned data.
#[pyfunction]
#[pyo3(signature = (
    from_lon, from_lat, to_lon, to_lat, cells,
    required_depth_m,
    required_air_draft_m=0.0,
    lateral_margin_m=0.0,
    endpoint_grace_radius_m=150.0,
    catzoc_allowance_mode="full",
    allow_restricted_entry=false,
    tss_avoidance_weight=0.0,
    fairway_preference_weight=0.0,
    cable_avoidance_weight=0.0,
    caution_area_avoidance_weight=0.0,
    low_confidence_survey_avoidance_weight=0.0,
    turn_cost_weight=0.0,
    avoid_depth_m=0.0,
    soft_prefer_depth_m=0.0,
    avoid_depth_weight=0.0,
    prefer_depth_weight=0.0,
    shallow_avoidance_radius_m=0.0,
    shallow_avoidance_weight=0.0,
    buoyage_avoidance_radius_m=0.0,
    buoyage_avoidance_weight=0.0,
    iala_region=None,
))]
#[allow(clippy::too_many_arguments)]
fn artifact_route(
    py: Python<'_>,
    from_lon: f64,
    from_lat: f64,
    to_lon: f64,
    to_lat: f64,
    cells: Vec<PyRef<'_, Cell>>,
    required_depth_m: f64,
    required_air_draft_m: f64,
    lateral_margin_m: f64,
    endpoint_grace_radius_m: f64,
    catzoc_allowance_mode: &str,
    allow_restricted_entry: bool,
    tss_avoidance_weight: f64,
    fairway_preference_weight: f64,
    cable_avoidance_weight: f64,
    caution_area_avoidance_weight: f64,
    low_confidence_survey_avoidance_weight: f64,
    turn_cost_weight: f64,
    avoid_depth_m: f64,
    soft_prefer_depth_m: f64,
    avoid_depth_weight: f64,
    prefer_depth_weight: f64,
    shallow_avoidance_radius_m: f64,
    shallow_avoidance_weight: f64,
    buoyage_avoidance_radius_m: f64,
    buoyage_avoidance_weight: f64,
    iala_region: Option<&str>,
) -> Option<ArtifactRoute> {
    let params = crate::routing::ArtifactParams {
        required_depth_m,
        avoid_depth_m,
        soft_prefer_depth_m,
        required_air_draft_m,
        lateral_margin_m,
        endpoint_grace_radius_m,
        catzoc_mode: crate::routing::CatzocMode::parse(catzoc_allowance_mode),
        allow_restricted_entry,
        // Never on for a served route — the finest-everywhere brute force
        // is a test oracle only (`crate::mivnav::reference_route`).
        force_finest_resolution: false,
    };
    let weights = crate::routing::ArtifactWeights {
        tss_avoidance_weight,
        fairway_preference_weight,
        cable_avoidance_weight,
        caution_area_avoidance_weight,
        low_confidence_survey_avoidance_weight,
        turn_cost_weight,
        avoid_depth_weight,
        prefer_depth_weight,
        shallow_avoidance_radius_m,
        shallow_avoidance_weight,
        buoyage_avoidance_radius_m,
        buoyage_avoidance_weight,
        iala_region: iala_region.map(parse_iala_region),
    };
    // Borrow the decoded models out of the `frozen` (and therefore `Sync`)
    // `Cell` pyclasses before detaching — `&crate::model::Cell` is what
    // crosses the GIL boundary, never the `PyRef` itself.
    let models: Vec<&crate::model::Cell> = cells.iter().map(|c| c.tiler.cell()).collect();
    let source = cached_parts(&cells);
    py.detach(|| {
        crate::routing::artifact::artifact_route_lonlat_with(
            from_lon, from_lat, to_lon, to_lat, &models, &params, &weights, &source,
        )
    })
    .map(|inner| ArtifactRoute { inner })
}

/// The debug-overlay bundle for one fine-search request: the constraint set
/// that would be built (every ring class, as `[lon, lat]` pairs), and what the
/// search would do with it, including which failure point fired (`reason`:
/// `"ok"` / `"no_field"` / `"start_blocked"` / `"goal_blocked"` / `"severed"`
/// / `"grid_too_large"`), plus one code per cell of the search grid
/// (`field.codes`: `0` open · `1` hard · `2` unknown-blocked · `3`
/// unknown-graced · `4` soft-penalised).
///
/// Only on request (`PlanRequest.debug`): the ring lists can run to tens of
/// thousands of points. Takes the same parameters as [`artifact_route`].
#[pyfunction]
#[pyo3(signature = (
    from_lon, from_lat, to_lon, to_lat, cells,
    required_depth_m,
    required_air_draft_m=0.0,
    lateral_margin_m=0.0,
    endpoint_grace_radius_m=150.0,
    catzoc_allowance_mode="full",
    allow_restricted_entry=false,
    tss_avoidance_weight=0.0,
    fairway_preference_weight=0.0,
    cable_avoidance_weight=0.0,
    caution_area_avoidance_weight=0.0,
    low_confidence_survey_avoidance_weight=0.0,
    turn_cost_weight=0.0,
    avoid_depth_m=0.0,
    soft_prefer_depth_m=0.0,
    avoid_depth_weight=0.0,
    prefer_depth_weight=0.0,
    shallow_avoidance_radius_m=0.0,
    shallow_avoidance_weight=0.0,
    buoyage_avoidance_radius_m=0.0,
    buoyage_avoidance_weight=0.0,
    iala_region=None,
))]
#[allow(clippy::too_many_arguments)]
fn artifact_route_debug<'py>(
    py: Python<'py>,
    from_lon: f64,
    from_lat: f64,
    to_lon: f64,
    to_lat: f64,
    cells: Vec<PyRef<'_, Cell>>,
    required_depth_m: f64,
    required_air_draft_m: f64,
    lateral_margin_m: f64,
    endpoint_grace_radius_m: f64,
    catzoc_allowance_mode: &str,
    allow_restricted_entry: bool,
    tss_avoidance_weight: f64,
    fairway_preference_weight: f64,
    cable_avoidance_weight: f64,
    caution_area_avoidance_weight: f64,
    low_confidence_survey_avoidance_weight: f64,
    turn_cost_weight: f64,
    avoid_depth_m: f64,
    soft_prefer_depth_m: f64,
    avoid_depth_weight: f64,
    prefer_depth_weight: f64,
    shallow_avoidance_radius_m: f64,
    shallow_avoidance_weight: f64,
    buoyage_avoidance_radius_m: f64,
    buoyage_avoidance_weight: f64,
    iala_region: Option<&str>,
) -> PyResult<Bound<'py, PyDict>> {
    use crate::coords::{worldx_to_lon, worldy_to_lat};
    use pyo3::types::PyBytes;

    let params = crate::routing::ArtifactParams {
        required_depth_m,
        avoid_depth_m,
        soft_prefer_depth_m,
        required_air_draft_m,
        lateral_margin_m,
        endpoint_grace_radius_m,
        catzoc_mode: crate::routing::CatzocMode::parse(catzoc_allowance_mode),
        allow_restricted_entry,
        force_finest_resolution: false,
    };
    let weights = crate::routing::ArtifactWeights {
        tss_avoidance_weight,
        fairway_preference_weight,
        cable_avoidance_weight,
        caution_area_avoidance_weight,
        low_confidence_survey_avoidance_weight,
        turn_cost_weight,
        avoid_depth_weight,
        prefer_depth_weight,
        shallow_avoidance_radius_m,
        shallow_avoidance_weight,
        buoyage_avoidance_radius_m,
        buoyage_avoidance_weight,
        iala_region: iala_region.map(parse_iala_region),
    };
    let models: Vec<&crate::model::Cell> = cells.iter().map(|c| c.tiler.cell()).collect();
    let source = cached_parts(&cells);
    let dbg = py.detach(|| {
        crate::routing::artifact_debug_lonlat(
            from_lon, from_lat, to_lon, to_lat, &models, &params, &weights, &source,
        )
    });

    let rings_to_py = |rings: &[Vec<crate::coords::WorldXy>]| -> Vec<Vec<(f64, f64)>> {
        rings
            .iter()
            .map(|ring| {
                ring.iter()
                    .map(|p| (worldx_to_lon(p.x), worldy_to_lat(p.y)))
                    .collect()
            })
            .collect()
    };

    let c = &dbg.constraints;
    let rings = PyDict::new(py);
    for (name, set) in [
        ("hard", &c.hard),
        ("charted_depth", &c.charted_depth),
        ("coverage", &c.coverage),
        ("depth_avoid", &c.depth_avoid),
        ("depth_soft", &c.depth_soft),
        ("unsurveyed", &c.unsurveyed),
        ("caution", &c.caution),
        ("cable", &c.cable),
        ("tss", &c.tss),
        ("preferred", &c.preferred),
        ("survey", &c.survey),
        ("atba", &c.atba),
        ("check_manually", &c.check_manually),
    ] {
        rings.set_item(name, rings_to_py(set))?;
    }

    let finite = |v: f64| if v.is_finite() { Some(v) } else { None };
    let out = PyDict::new(py);
    out.set_item("reason", dbg.search.reason)?;
    out.set_item("start_snap_m", finite(dbg.search.start_snap_m))?;
    out.set_item("goal_snap_m", finite(dbg.search.goal_snap_m))?;
    out.set_item("constraint_rings", rings)?;

    match &dbg.search.field {
        None => out.set_item("field", py.None())?,
        Some(f) => {
            let fd = PyDict::new(py);
            fd.set_item("cols", f.cols)?;
            fd.set_item("rows", f.rows)?;
            fd.set_item("cell_size_m", f.cell_size_m)?;
            fd.set_item(
                "corners",
                f.corners.iter().map(|&(x, y)| [x, y]).collect::<Vec<_>>(),
            )?;
            fd.set_item("codes", PyBytes::new(py, &f.codes))?;
            fd.set_item("start_cell", f.start_cell.map(|(x, y)| [x, y]))?;
            fd.set_item("goal_cell", f.goal_cell.map(|(x, y)| [x, y]))?;
            out.set_item("field", fd)?;
        }
    }
    Ok(out)
}

/// Summary of the `crate::mivnav` topology layer, run over the same decoded
/// cells [`mivnav_route`] hands the fine search. Diagnostics only, never the
/// routing decision.
struct TopologyDiagnostics {
    band_m: f64,
    components: u32,
    portals: u32,
    shortcuts: u32,
    route_found: bool,
    hops: u32,
    cost_mm: i64,
    /// Width-demoted portals on the topology route: ids of crossings whose
    /// `min_horizontal_width_dm` is below the request's `mivnav_beam_m`, kept
    /// as full edges but flagged for [`crate::mivnav::refine_demoted_route`].
    /// Empty unless `mivnav_beam_m > 0`.
    demoted_portals: Vec<u32>,
    /// Directionally penalised portals on the topology route (wrong side of a
    /// lateral mark for the direction of travel). Empty unless
    /// `mivnav_directional_rules` was set.
    directional_penalized_portals: Vec<u32>,
    /// `(west_lon, south_lat, east_lon, north_lat)` — only when a
    /// topology route was actually found.
    corridor_bbox: Option<(f64, f64, f64, f64)>,
    /// Best known lower bound on the optimal fine route cost between these
    /// endpoints, millimetre fixed-point: the great-circle distance at the
    /// request's effective multiplier floor
    /// ([`crate::mivnav::straight_line_lower_bound_mm`] /
    /// [`crate::mivnav::effective_min_multiplier`]). Feeds
    /// [`MivnavRoute::optimality_gap`].
    ///
    /// Not the ALT landmark bound: that one bounds the tile-centre topology
    /// cost, which the fine search can beat by cutting corners. It is
    /// [`Self::topology_lower_bound_mm`].
    best_known_lower_bound_mm: i64,
    /// ALT landmark lower bound on the topology route cost
    /// (`topology_cost_mm`), off the artifact's own
    /// [`crate::mivnav::BandLandmarks`]. `0` on the rebuilt path (no landmark
    /// table) and whenever an endpoint is not a topology-graph node. Not
    /// comparable to the fine route cost.
    topology_lower_bound_mm: i64,
    /// Where these numbers came from: [`TOPOLOGY_SOURCE_ARTIFACT`] (a
    /// persisted `.mivnav`) or [`TOPOLOGY_SOURCE_REBUILT`] (this request
    /// rebuilt the region from its own candidate cells).
    source: &'static str,
    /// Why a persisted artifact was not used, when one was asked for: the
    /// [`crate::mivnav::Staleness`] text, or the I/O/decode error. `None`
    /// means either "the artifact was used" or "no artifact was asked for";
    /// `source` tells which.
    ///
    /// Carried all the way to the response, because a rebuild gives the same
    /// numbers and would otherwise go unnoticed.
    fallback_reason: Option<String>,
}

/// [`TopologyDiagnostics::source`]: the numbers came off a persisted
/// `.mivnav` artifact.
const TOPOLOGY_SOURCE_ARTIFACT: &str = "artifact";
/// [`TopologyDiagnostics::source`]: the region was rebuilt from this
/// request's own candidate cells.
const TOPOLOGY_SOURCE_REBUILT: &str = "rebuilt";

impl Default for TopologyDiagnostics {
    /// "Nothing computed", for an empty `cells` list. `route_found` is `false`
    /// here too, but `components/portals/shortcuts == 0` tells it apart from
    /// "ran and found nothing".
    fn default() -> Self {
        TopologyDiagnostics {
            band_m: 0.0,
            components: 0,
            portals: 0,
            shortcuts: 0,
            route_found: false,
            hops: 0,
            cost_mm: 0,
            demoted_portals: Vec::new(),
            directional_penalized_portals: Vec::new(),
            corridor_bbox: None,
            best_known_lower_bound_mm: 0,
            topology_lower_bound_mm: 0,
            source: TOPOLOGY_SOURCE_REBUILT,
            fallback_reason: None,
        }
    }
}

/// Everything [`crate::mivnav::refine_demoted_route`] needs, carried out of
/// whichever topology path ran ([`topology_diagnostics`] or
/// [`topology_from_artifact`]).
///
/// `None` unless `mivnav_beam_m > 0`: assembling these inputs costs a
/// hazard-ring extraction ([`crate::mivnav::region_hazard_rings`]) or a
/// [`crate::mivnav::load_hazard_rings`] read that an ordinary request should
/// not pay.
struct RefineInputs {
    /// Shared with the process-global artifact cache on the served path
    /// ([`topology_from_artifact`]); a fresh `Arc` wrapping the
    /// per-request rebuild on the fallback path ([`topology_diagnostics`]).
    built: std::sync::Arc<crate::mivnav::BuiltRegion>,
    /// The selected band's portals — `find`-indexed by id in
    /// [`crate::mivnav::refine_demoted_route`], so a filtered/reordered
    /// slice is still safe.
    portals: Vec<crate::mivnav::Portal>,
    demoted: Vec<u32>,
    /// Depth-blind hard rings: the pre-stored `HazardRings` section, or
    /// re-derived from the request's cells. Empty is valid — the caller then
    /// re-verifies splices against the draft-aware set alone.
    hazard_rings: Vec<Vec<crate::coords::WorldXy>>,
}

/// Builds the region, runs the band→components→portals→shortcuts pipeline, and
/// searches [`crate::mivnav::topology_route_graced`]. A degenerate `cells`
/// (empty, or every extent invalid) gives [`TopologyDiagnostics::default`].
#[allow(clippy::too_many_arguments)]
fn topology_diagnostics(
    cells: &[crate::model::Cell],
    from_lon: f64,
    from_lat: f64,
    to_lon: f64,
    to_lat: f64,
    required_depth_m: f64,
    grace_radius_m: f64,
    catzoc_mode: crate::routing::CatzocMode,
    topology_weights: crate::mivnav::TopologyWeights,
    min_beam_dm: u16,
    directional_rules: bool,
) -> (TopologyDiagnostics, Option<RefineInputs>) {
    use crate::coords::{lat_lon_to_world, worldx_to_lon, worldy_to_lat, Extent};
    use crate::mivnav::{
        band_to_dm, build_directional_semantics, build_region, build_shortcuts, corridor_extent,
        detect_portals, label_band, region_hazard_rings, select_band,
        topology_route_graced_demoting,
    };

    let mut region_extent = Extent::invalid();
    for c in cells {
        region_extent.extend(&c.extent);
    }
    if !region_extent.valid {
        return (TopologyDiagnostics::default(), None);
    }

    // The same CATZOC policy as the fine search in this request, or the
    // cross-check would run against different hazards.
    let built = build_region(cells, region_extent, catzoc_mode);
    let band_m = select_band(required_depth_m);
    let comps = label_band(&built, band_m);
    let portals = detect_portals(&built, &comps);
    let shortcuts = build_shortcuts(&built, &portals);

    let from = lat_lon_to_world(from_lat, from_lon);
    let to = lat_lon_to_world(to_lat, to_lon);
    // Directional / buoyage rules, opt-in per request. Built from the cells at
    // hand; the persisted-artifact path reads its `Semantics` section instead
    // (`topology_from_artifact`).
    let semantics = directional_rules.then(|| build_directional_semantics(cells));
    // `topology_weights` must be the fine search's own fairway/TSS weights,
    // for the same reason as `catzoc_mode` above. With `min_beam_dm == 0`
    // `_demoting` is `topology_route_graced_with`.
    let found = topology_route_graced_demoting(
        &built,
        &portals,
        from,
        to,
        band_to_dm(required_depth_m),
        grace_radius_m,
        min_beam_dm,
        semantics.as_ref(),
        topology_weights,
    );

    let corridor_bbox = found.as_ref().map(|(topo, _, _)| {
        // `Extent`'s own y axis grows south (`ymin` = north edge), see
        // `LLBox`'s `from_extent`.
        let c = corridor_extent(&built, topo, 0.0);
        (
            worldx_to_lon(c.xmin),
            worldy_to_lat(c.ymax),
            worldx_to_lon(c.xmax),
            worldy_to_lat(c.ymin),
        )
    });

    let demoted_portals = found
        .as_ref()
        .map(|(t, _, _)| t.demoted_portals.clone())
        .unwrap_or_default();
    let directional_penalized_portals = found
        .as_ref()
        .map(|(t, _, _)| t.directional_penalized_portals.clone())
        .unwrap_or_default();
    // The straight-line great-circle bound is the only one valid against the
    // fine route cost. The ALT landmark bound needs a built artifact, so
    // `topology_lower_bound_mm` stays 0 here.
    let best_known_lower_bound_mm = crate::mivnav::straight_line_lower_bound_mm(
        (from_lon, from_lat),
        (to_lon, to_lat),
        crate::mivnav::effective_min_multiplier(topology_weights.fairway_preference_weight),
    );
    let diag = TopologyDiagnostics {
        band_m,
        components: comps.count,
        portals: portals.len() as u32,
        shortcuts: shortcuts.len() as u32,
        route_found: found.is_some(),
        hops: found.as_ref().map_or(0, |(t, _, _)| t.hops.len() as u32),
        cost_mm: found.as_ref().map_or(0, |(t, _, _)| t.cost_mm),
        demoted_portals: demoted_portals.clone(),
        directional_penalized_portals,
        corridor_bbox,
        best_known_lower_bound_mm,
        topology_lower_bound_mm: 0,
        source: TOPOLOGY_SOURCE_REBUILT,
        fallback_reason: None,
    };

    // Only pay for the refinement inputs when a beam was set and a portal was
    // demoted: `region_hazard_rings` decodes hard geometry out of every cell.
    let refine_inputs = (min_beam_dm > 0 && !demoted_portals.is_empty()).then(|| RefineInputs {
        built: std::sync::Arc::new(built),
        portals,
        demoted: demoted_portals,
        hazard_rings: region_hazard_rings(cells, catzoc_mode),
    });

    (diag, refine_inputs)
}

/// The same topology answer as [`topology_diagnostics`], read off a persisted
/// `.mivnav` instead of rebuilt from the request's own cells:
///
/// ```text
/// ArtifactReader::from_file -> staleness -> load_region -> load_band
///   -> topology_route_graced_with
/// ```
///
/// `Err` carries text meant to be shown: [`crate::mivnav::Staleness`] names
/// which component moved, an I/O or decode failure carries the decoder's own
/// message. The caller ([`mivnav_route`]) puts it in
/// [`TopologyDiagnostics::fallback_reason`] and rebuilds.
///
/// A stale artifact can be opened for diagnosis, but is never read for an
/// answer: it could answer a draft question against the wrong threshold.
#[allow(clippy::too_many_arguments)]
fn topology_from_artifact(
    artifact_path: &std::path::Path,
    chart_set: crate::mivnav::ChartSetIdentity,
    from_lon: f64,
    from_lat: f64,
    to_lon: f64,
    to_lat: f64,
    required_depth_m: f64,
    grace_radius_m: f64,
    topology_weights: crate::mivnav::TopologyWeights,
    min_beam_dm: u16,
    directional_rules: bool,
    key: Option<&crate::mivnav::ArtifactKey>,
) -> Result<(TopologyDiagnostics, Option<RefineInputs>), String> {
    use crate::coords::{lat_lon_to_world, worldx_to_lon, worldy_to_lat};
    use crate::mivnav::{
        artifact_cache, band_to_dm, corridor_extent, effective_min_multiplier, select_band,
        select_band_index, snap_point, straight_line_lower_bound_mm,
        topology_route_graced_demoting,
    };

    // One opened, staleness-checked artifact, from a process-global cache
    // keyed on `(path, identity)`, so the file is read and the region decoded
    // once, not per request (`crate::mivnav::artifact_cache`).
    let art = artifact_cache::get(artifact_path, chart_set, key)?;
    let built = art.region();
    let band_index = select_band_index(required_depth_m);
    let band = art.band(band_index)?;

    let band_m = select_band(required_depth_m);
    let from = lat_lon_to_world(from_lat, from_lon);
    let to = lat_lon_to_world(to_lat, to_lon);
    // Directional / buoyage rules, opt-in per request, read off the artifact's
    // own `Semantics` section. An artifact without that section gives an empty
    // set, and the crossing rules do not fire.
    let semantics = directional_rules.then(|| art.semantics());
    // With `min_beam_dm == 0` `_demoting` is `topology_route_graced_with`.
    let found = topology_route_graced_demoting(
        built,
        &band.portals,
        from,
        to,
        band_to_dm(required_depth_m),
        grace_radius_m,
        min_beam_dm,
        semantics.as_deref(),
        topology_weights,
    );

    // `Extent`'s y axis grows south, so `ymax` is the southern edge.
    let corridor_bbox = found.as_ref().map(|(topo, _, _)| {
        let c = corridor_extent(built, topo, 0.0);
        (
            worldx_to_lon(c.xmin),
            worldy_to_lat(c.ymax),
            worldx_to_lon(c.xmax),
            worldy_to_lat(c.ymin),
        )
    });

    let demoted_portals = found
        .as_ref()
        .map(|(t, _, _)| t.demoted_portals.clone())
        .unwrap_or_default();
    let directional_penalized_portals = found
        .as_ref()
        .map(|(t, _, _)| t.directional_penalized_portals.clone())
        .unwrap_or_default();
    // The straight-line bound is the only one valid against the fine cost. The
    // ALT landmark bound off the artifact's own table bounds the topology cost
    // only and is surfaced separately.
    let best_known_lower_bound_mm = straight_line_lower_bound_mm(
        (from_lon, from_lat),
        (to_lon, to_lat),
        effective_min_multiplier(topology_weights.fairway_preference_weight),
    );
    let topology_lower_bound_mm = match (snap_point(built, from), snap_point(built, to)) {
        (Some(s), Some(g)) => band.landmarks.lower_bound_mm(s.tile, g.tile),
        _ => 0,
    };
    let diag = TopologyDiagnostics {
        band_m,
        components: band.components.count,
        portals: band.portals.len() as u32,
        shortcuts: band.shortcuts.len() as u32,
        route_found: found.is_some(),
        hops: found.as_ref().map_or(0, |(t, _, _)| t.hops.len() as u32),
        cost_mm: found.as_ref().map_or(0, |(t, _, _)| t.cost_mm),
        demoted_portals: demoted_portals.clone(),
        directional_penalized_portals,
        corridor_bbox,
        best_known_lower_bound_mm,
        topology_lower_bound_mm,
        source: TOPOLOGY_SOURCE_ARTIFACT,
        fallback_reason: None,
    };

    // Refine a demoted crossing without holding decoded cells: the pre-stored
    // `HazardRings` section supplies the geometry. An artifact without it
    // gives an empty set, and the caller re-derives from the request's cells.
    // Only assembled when a beam was set and a portal was demoted, so an
    // ordinary request pays for none of the clones below.
    let refine_inputs = (min_beam_dm > 0 && !demoted_portals.is_empty()).then(|| RefineInputs {
        built: std::sync::Arc::clone(built),
        portals: band.portals.clone(),
        demoted: demoted_portals,
        hazard_rings: (*art.hazard_rings()).clone(),
    });

    Ok((diag, refine_inputs))
}

#[cfg(test)]
mod topology_diagnostics_tests {
    use super::*;
    use crate::routing::CatzocMode;

    /// The DE6OSTIM fixture, decoded, as in this crate's other `mivnav` and
    /// `routing::artifact` tests.
    fn de6ostim_cell() -> crate::model::Cell {
        let path = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../backend/data/fnc/DE6OSTIM.S57");
        let file = std::fs::File::open(&path).expect("DE6OSTIM fixture reads");
        let mut cell = crate::osenc::read_cell(file).expect("DE6OSTIM fixture decodes");
        crate::derive::apply(&mut cell);
        cell
    }

    /// `topology_diagnostics` must use the `catzoc_mode` it is given. Tested
    /// directly, because under `Full` this fixture's harbour closes entirely
    /// and `mivnav_route` returns `None` before the topology layer runs.
    #[test]
    fn topology_diagnostics_uses_the_callers_catzoc_mode_not_a_hardcoded_one() {
        let cell = de6ostim_cell();
        let cells = std::slice::from_ref(&cell);

        let (off, _) = topology_diagnostics(
            cells,
            11.3711,
            53.9930,
            11.3711,
            53.9896,
            0.5,
            150.0,
            CatzocMode::Off,
            crate::mivnav::TopologyWeights::default(),
            0,
            false,
        );
        let (full, _) = topology_diagnostics(
            cells,
            11.3711,
            53.9930,
            11.3711,
            53.9896,
            0.5,
            150.0,
            CatzocMode::Full,
            crate::mivnav::TopologyWeights::default(),
            0,
            false,
        );

        assert!(
            off.route_found,
            "the ordinary Off case must still find a route"
        );
        assert_ne!(
            (off.components, off.portals, off.route_found),
            (full.components, full.portals, full.route_found),
            "Off and Full must build DIFFERENT topologies on this real cell — identical \
             numbers here is exactly the bug's own signature (both silently using Off)"
        );
    }
}

/// A route found by [`mivnav_route`].
///
/// The route is the fine search's own (`crate::routing::artifact`), over the
/// decoded `cells` the caller hands in. The `topology_*` getters come from
/// running `crate::mivnav`'s topology search alongside it, off a persisted
/// `.mivnav` or a rebuild from the same cells. They are a cross-check and do
/// not gate or alter the route.
///
/// The topology corridor does not select the cells for the fine search either.
/// `routing::artifact::constraints::build` derives two region-global scalars
/// (finest `compilation_scale`, coarsest `catzoc_horizontal_m`) that set the
/// grid resolution, so dropping even a distant cell can change the route. See
/// `crate::mivnav::corridor_scope_extent`.
#[pyclass(module = "chartcore", frozen)]
struct MivnavRoute {
    inner: crate::routing::ArtifactRoute,
    topo: TopologyDiagnostics,
    /// `Some` only when `mivnav_beam_m > 0` demoted at least one portal on
    /// this route and [`crate::mivnav::refine_demoted_route`] kept at least
    /// one splice. The route-shape getters (`waypoints`/`distance_m`/
    /// `approximate_legs`/`check_manually_legs`) then return the refined
    /// route, otherwise the fine search's own.
    refined: Option<MivnavRefined>,
}

/// The fine route after local vector refinement of every demoted crossing that
/// survived the length and draft-aware re-verification gates — see
/// [`crate::mivnav::refine_demoted_route`].
struct MivnavRefined {
    waypoints: Vec<(f64, f64)>,
    distance_m: f64,
    approximate_legs: Vec<bool>,
    check_manually_legs: Vec<bool>,
    /// Ids of the demoted portals whose refinement splice was kept.
    refined_portals: Vec<u32>,
}

#[pymethods]
impl MivnavRoute {
    /// See [`ArtifactRoute::waypoints`]. The refined route's waypoints when a
    /// splice was kept (see [`MivnavRoute::refined`]).
    #[getter]
    fn waypoints(&self) -> Vec<(f64, f64)> {
        match &self.refined {
            Some(r) => r.waypoints.clone(),
            None => self.inner.waypoints.clone(),
        }
    }

    #[getter]
    fn distance_m(&self) -> f64 {
        match &self.refined {
            Some(r) => r.distance_m,
            None => self.inner.distance_m,
        }
    }

    #[getter]
    fn approximate_legs(&self) -> Vec<bool> {
        match &self.refined {
            Some(r) => r.approximate_legs.clone(),
            None => self.inner.approximate_legs.clone(),
        }
    }

    #[getter]
    fn check_manually_legs(&self) -> Vec<bool> {
        match &self.refined {
            Some(r) => r.check_manually_legs.clone(),
            None => self.inner.check_manually_legs.clone(),
        }
    }

    /// See `ArtifactRoute.crosses_depth_band`. From the fine search, so
    /// still set when the beam refinement reshaped the route.
    #[getter]
    fn crosses_depth_band(&self) -> bool {
        self.inner.depth_band_legs.iter().any(|&b| b)
    }

    #[getter]
    fn start_snap_m(&self) -> f64 {
        self.inner.start_snap_m
    }

    #[getter]
    fn end_snap_m(&self) -> f64 {
        self.inner.end_snap_m
    }

    #[getter]
    fn route_cost_mm(&self) -> i64 {
        self.inner.diagnostics.route_cost_mm
    }

    /// See [`ArtifactRoute::cell_size_m`]. The backend's snap warnings use it
    /// as their threshold.
    #[getter]
    fn cell_size_m(&self) -> f64 {
        self.inner.diagnostics.cell_size_m
    }

    // The remaining `ArtifactRoute` grid/ladder/CATZOC diagnostics, off the
    // same fine-search run. See each field's doc on [`ArtifactRoute`].

    #[getter]
    fn grid_dims(&self) -> (u32, u32) {
        (
            self.inner.diagnostics.grid_cols,
            self.inner.diagnostics.grid_rows,
        )
    }

    #[getter]
    fn ladder_cell_m(&self) -> f64 {
        self.inner.diagnostics.ladder_cell_m
    }

    #[getter]
    fn finest_allowed_cell_m(&self) -> f64 {
        self.inner.diagnostics.finest_allowed_cell_m
    }

    #[getter]
    fn catzoc_horizontal_m(&self) -> f64 {
        self.inner.diagnostics.catzoc_horizontal_m
    }

    #[getter]
    fn compilation_scale(&self) -> u32 {
        self.inner.diagnostics.compilation_scale
    }

    #[getter]
    fn blocked_cells(&self) -> u32 {
        self.inner.diagnostics.blocked_cells
    }

    #[getter]
    fn unknown_cells(&self) -> u32 {
        self.inner.diagnostics.unknown_cells
    }

    #[getter]
    fn nodes_expanded(&self) -> u32 {
        self.inner.diagnostics.nodes_expanded
    }

    #[getter]
    fn corridor_widen_attempts(&self) -> u32 {
        self.inner.diagnostics.corridor_widen_attempts
    }

    /// The depth band the topology layer searched at —
    /// [`crate::mivnav::select_band`]'s own conservative rounding of
    /// `required_depth_m` up to the nearest precomputed ladder rung.
    #[getter]
    fn topology_band_m(&self) -> f64 {
        self.topo.band_m
    }

    #[getter]
    fn topology_components(&self) -> u32 {
        self.topo.components
    }

    #[getter]
    fn topology_portals(&self) -> u32 {
        self.topo.portals
    }

    #[getter]
    fn topology_shortcuts(&self) -> u32 {
        self.topo.shortcuts
    }

    /// Whether the coarse topology layer found a portal path between the two
    /// (possibly graced) endpoint tiles. A cross-check against the fine
    /// search, not the reason this route exists.
    #[getter]
    fn topology_route_found(&self) -> bool {
        self.topo.route_found
    }

    #[getter]
    fn topology_hops(&self) -> u32 {
        self.topo.hops
    }

    #[getter]
    fn topology_cost_mm(&self) -> i64 {
        self.topo.cost_mm
    }

    /// `(west_lon, south_lat, east_lon, north_lat)`, or `None` when no
    /// topology route was found: the coarse box
    /// [`crate::mivnav::corridor_extent`] derived from it, unpadded. A
    /// diagnostic, not a cell-selection input (see this class's docs and
    /// [`crate::mivnav::corridor_scope_extent`]).
    #[getter]
    fn topology_corridor_bbox(&self) -> Option<(f64, f64, f64, f64)> {
        self.topo.corridor_bbox
    }

    /// `"artifact"` when the topology numbers above were loaded from a
    /// persisted `.mivnav`, `"rebuilt"` when this request rebuilt the region
    /// from its own candidate cells. Always present, because the numbers
    /// themselves do not tell the two apart.
    #[getter]
    fn topology_source(&self) -> &'static str {
        self.topo.source
    }

    /// Why the persisted artifact was not used, when one was asked for: the
    /// [`crate::mivnav::Staleness`] text, which names the stale component, or
    /// the open/decode error. `None` when the artifact was used or none was
    /// asked for; [`MivnavRoute::topology_source`] separates those.
    #[getter]
    fn topology_fallback_reason(&self) -> Option<String> {
        self.topo.fallback_reason.clone()
    }

    /// Width-demoted portals on the topology route: crossings whose measured
    /// `min_horizontal_width_dm` is below the request's `mivnav_beam_m`. Kept
    /// as full edges, each one a candidate for
    /// [`crate::mivnav::refine_demoted_route`]. Empty when `mivnav_beam_m` is
    /// `0` (the default).
    #[getter]
    fn topology_demoted_portals(&self) -> Vec<u32> {
        self.topo.demoted_portals.clone()
    }

    /// Directionally penalised portals on the topology route: crossings that
    /// paid a wrong-side lateral-mark penalty for their direction of travel,
    /// when `mivnav_directional_rules` was set. The route was already priced
    /// with the penalty. Forbidden (against-flow) crossings never appear here,
    /// because a forbidden edge does not exist.
    #[getter]
    fn topology_directional_penalized_portals(&self) -> Vec<u32> {
        self.topo.directional_penalized_portals.clone()
    }

    /// The subset of [`MivnavRoute::topology_demoted_portals`] whose
    /// refinement splice was kept: a clear detour no longer than the stretch
    /// it replaced, re-verified clear of the request's draft-aware
    /// hard-constraint union.
    #[getter]
    fn mivnav_refined_portals(&self) -> Vec<u32> {
        match &self.refined {
            Some(r) => r.refined_portals.clone(),
            None => Vec::new(),
        }
    }

    /// Best known lower bound on the optimal fine route cost between these
    /// endpoints, millimetre fixed-point: the great-circle distance at this
    /// request's effective multiplier floor. The denominator of
    /// [`MivnavRoute::optimality_gap`].
    #[getter]
    fn best_known_lower_bound_mm(&self) -> i64 {
        self.topo.best_known_lower_bound_mm
    }

    /// ALT landmark lower bound on the topology route cost
    /// ([`MivnavRoute::topology_cost_mm`]), off the persisted artifact's own
    /// landmark tables. `0` when the route rebuilt the region (no tables) or
    /// when an endpoint is not a topology-graph node. Not comparable to
    /// `route_cost_mm`: the fine search can beat the tile-centre cost by
    /// cutting corners.
    #[getter]
    fn topology_lower_bound_mm(&self) -> i64 {
        self.topo.topology_lower_bound_mm
    }

    /// Optimality gap: `(route_cost_mm − best_known_lower_bound_mm) /
    /// best_known_lower_bound_mm`, clamped at `0.0` and `0.0` when the bound
    /// is `0`. An upper bound on the true gap: "0.02" means the route is
    /// within 2 % of optimal or closer. Computed from the fine search's
    /// `route_cost_mm`, also when a `mivnav_beam_m` splice was kept.
    #[getter]
    fn optimality_gap(&self) -> f64 {
        let lb = self.topo.best_known_lower_bound_mm.max(0);
        let cost = self.inner.diagnostics.route_cost_mm;
        if lb > 0 {
            ((cost - lb) as f64 / lb as f64).max(0.0)
        } else {
            0.0
        }
    }

    /// `"verified"` when the exact verifier confirmed every leg clear of the
    /// hard-constraint union, `"approximate_legs"` when at least one leg could
    /// not be confirmed.
    #[getter]
    fn verification_status(&self) -> &'static str {
        let status = if self.inner.approximate_legs.iter().any(|&x| x) {
            crate::mivnav::VerificationStatus::ApproximateLegs
        } else {
            crate::mivnav::VerificationStatus::Verified
        };
        status.as_str()
    }

    fn __repr__(&self) -> String {
        let n = self
            .refined
            .as_ref()
            .map_or(self.inner.waypoints.len(), |r| r.waypoints.len());
        let d = self
            .refined
            .as_ref()
            .map_or(self.inner.distance_m, |r| r.distance_m);
        format!(
            "<MivnavRoute {} waypoints, {:.0}m, topology ({}): {} band={:.1}m components={} portals={} shortcuts={}{}>",
            n,
            d,
            self.topo.source,
            if self.topo.route_found { "found" } else { "not found" },
            self.topo.band_m,
            self.topo.components,
            self.topo.portals,
            self.topo.shortcuts,
            match &self.refined {
                Some(r) => format!(", refined {} crossing(s)", r.refined_portals.len()),
                None => String::new(),
            },
        )
    }
}

/// The fine search plus the `.mivnav` topology cross-check, see
/// [`MivnavRoute`]. Parameters and defaults are [`artifact_route`]'s own;
/// `endpoint_grace_radius_m` is also the topology layer's grace radius
/// (applied per tile there). `None` exactly when [`artifact_route`] returns
/// `None`.
///
/// # Reading a persisted `.mivnav` (`artifact_path`)
///
/// `artifact_path` + `chart_set_id` + `chart_set_sequence` load the region a
/// build already published instead of rebuilding it from this request's cells.
/// `chart_set_sequence` must be the backend's own `cs.sequence`, which also
/// invalidates the tile cache ([`crate::mivnav::ChartSetIdentity`]).
///
/// A missing, unreadable or stale artifact falls back to a rebuild, because
/// the topology layer does not decide the route.
/// [`MivnavRoute::topology_source`] always says which one ran, and
/// [`MivnavRoute::topology_fallback_reason`] why. `artifact_path` without
/// `chart_set_id` falls back too: there is nothing to check staleness against.
///
/// # Local vector refinement (`mivnav_beam_m`)
///
/// `mivnav_beam_m` is the vessel's beam in metres; `0` (the default) turns
/// this off. A portal on the topology route whose measured
/// `min_horizontal_width_dm` is below it (`0`, not measurable, included) is
/// kept but recorded in [`crate::mivnav::TopologyRoute::demoted_portals`], and
/// [`crate::mivnav::refine_demoted_route`] tries to route each such crossing
/// against the chart's hazard rings instead of the grid. A splice is kept only
/// when it is no longer than the stretch it replaces and its legs verify clear
/// of the request's draft-aware hard-constraint union: the stored rings are
/// for draft 0, so without that check a splice could cut across a shoal.
///
/// When a splice is kept, `waypoints`/`distance_m`/`approximate_legs`/
/// `check_manually_legs` describe the refined route and
/// [`MivnavRoute::mivnav_refined_portals`] is non-empty.
///
/// Releases the GIL: a search is pure CPU over owned data.
#[pyfunction]
#[pyo3(signature = (
    from_lon, from_lat, to_lon, to_lat, cells,
    required_depth_m,
    required_air_draft_m=0.0,
    lateral_margin_m=0.0,
    endpoint_grace_radius_m=150.0,
    catzoc_allowance_mode="full",
    allow_restricted_entry=false,
    tss_avoidance_weight=0.0,
    fairway_preference_weight=0.0,
    cable_avoidance_weight=0.0,
    caution_area_avoidance_weight=0.0,
    low_confidence_survey_avoidance_weight=0.0,
    turn_cost_weight=0.0,
    avoid_depth_m=0.0,
    soft_prefer_depth_m=0.0,
    avoid_depth_weight=0.0,
    prefer_depth_weight=0.0,
    shallow_avoidance_radius_m=0.0,
    shallow_avoidance_weight=0.0,
    buoyage_avoidance_radius_m=0.0,
    buoyage_avoidance_weight=0.0,
    iala_region=None,
    artifact_path=None,
    chart_set_id=None,
    chart_set_sequence=0,
    artifact_key=None,
    mivnav_beam_m=0.0,
    mivnav_directional_rules=false,
    route_time_unix=None,
))]
#[allow(clippy::too_many_arguments)]
fn mivnav_route(
    py: Python<'_>,
    from_lon: f64,
    from_lat: f64,
    to_lon: f64,
    to_lat: f64,
    cells: Vec<PyRef<'_, Cell>>,
    required_depth_m: f64,
    required_air_draft_m: f64,
    lateral_margin_m: f64,
    endpoint_grace_radius_m: f64,
    catzoc_allowance_mode: &str,
    allow_restricted_entry: bool,
    tss_avoidance_weight: f64,
    fairway_preference_weight: f64,
    cable_avoidance_weight: f64,
    caution_area_avoidance_weight: f64,
    low_confidence_survey_avoidance_weight: f64,
    turn_cost_weight: f64,
    avoid_depth_m: f64,
    soft_prefer_depth_m: f64,
    avoid_depth_weight: f64,
    prefer_depth_weight: f64,
    shallow_avoidance_radius_m: f64,
    shallow_avoidance_weight: f64,
    buoyage_avoidance_radius_m: f64,
    buoyage_avoidance_weight: f64,
    iala_region: Option<&str>,
    artifact_path: Option<PathBuf>,
    chart_set_id: Option<String>,
    chart_set_sequence: u64,
    artifact_key: Option<Vec<u8>>,
    mivnav_beam_m: f64,
    mivnav_directional_rules: bool,
    route_time_unix: Option<f64>,
) -> Option<MivnavRoute> {
    // Reserved for scheduled gates (lock / opening-bridge waiting times);
    // nothing consumes it yet, see `crate::mivnav::directional`.
    let _ = route_time_unix;
    let params = crate::routing::ArtifactParams {
        required_depth_m,
        avoid_depth_m,
        soft_prefer_depth_m,
        required_air_draft_m,
        lateral_margin_m,
        endpoint_grace_radius_m,
        catzoc_mode: crate::routing::CatzocMode::parse(catzoc_allowance_mode),
        allow_restricted_entry,
        // Never on for a served route — the finest-everywhere brute force
        // is a test oracle only (`crate::mivnav::reference_route`).
        force_finest_resolution: false,
    };
    let weights = crate::routing::ArtifactWeights {
        tss_avoidance_weight,
        fairway_preference_weight,
        cable_avoidance_weight,
        caution_area_avoidance_weight,
        low_confidence_survey_avoidance_weight,
        turn_cost_weight,
        avoid_depth_weight,
        prefer_depth_weight,
        shallow_avoidance_radius_m,
        shallow_avoidance_weight,
        buoyage_avoidance_radius_m,
        buoyage_avoidance_weight,
        iala_region: iala_region.map(parse_iala_region),
    };
    // Borrow the decoded models before detaching, as in `artifact_route`: no
    // `Cell` clone.
    let models: Vec<&crate::model::Cell> = cells.iter().map(|c| c.tiler.cell()).collect();
    let source = cached_parts(&cells);
    let topology_weights = crate::mivnav::TopologyWeights {
        tss_avoidance_weight: weights.tss_avoidance_weight,
        fairway_preference_weight: weights.fairway_preference_weight,
    };
    // Beam (metres) -> decimetres, the unit `Portal::min_horizontal_width_dm`
    // is stored in. A non-finite or non-positive beam means "no beam
    // constraint" -> `0`, which turns the demote/refine path off.
    let min_beam_dm: u16 = if mivnav_beam_m.is_finite() && mivnav_beam_m > 0.0 {
        (mivnav_beam_m * 10.0)
            .round()
            .clamp(1.0, f64::from(u16::MAX)) as u16
    } else {
        0
    };

    py.detach(|| {
        // The fine search runs first, over the caller's whole candidate slice,
        // and its `?` skips the topology pipeline when there is no route. The
        // topology result must not narrow the cells it gets, see
        // `crate::mivnav::corridor_scope_extent`.
        let fine = crate::routing::artifact::artifact_route_lonlat_with(
            from_lon, from_lat, to_lon, to_lat, &models, &params, &weights, &source,
        )?;
        // The persisted artifact first; only its failure pays for the rebuild
        // below.
        let artifact_key = match artifact_key
            .as_deref()
            .map(<[u8; 32]>::try_from)
            .transpose()
        {
            Ok(k) => Ok(k),
            Err(_) => Err(
                "artifact_key is not 32 bytes, so the sealed .mivnav could not be opened"
                    .to_string(),
            ),
        };
        let from_artifact = match (artifact_path.as_deref(), chart_set_id.as_deref()) {
            (None, _) => None,
            (Some(_), _) if artifact_key.is_err() => Some(Err(artifact_key.clone().unwrap_err())),
            (Some(_), None) => Some(Err(
                "artifact_path was given without a chart_set_id, so the file's \
                 identity could not be checked"
                    .to_string(),
            )),
            (Some(path), Some(id)) => Some(topology_from_artifact(
                path,
                crate::mivnav::ChartSetIdentity::new(id, chart_set_sequence),
                from_lon,
                from_lat,
                to_lon,
                to_lat,
                required_depth_m,
                endpoint_grace_radius_m,
                topology_weights,
                min_beam_dm,
                mivnav_directional_rules,
                artifact_key.as_ref().ok().and_then(Option::as_ref),
            )),
        };
        // Both topology paths converge here, because the refinement needs the
        // same `RefineInputs` from either.
        let (from_artifact_ok, fallback_reason) = match from_artifact {
            Some(Ok(pair)) => (Some(pair), None),
            Some(Err(reason)) => (None, Some(reason)),
            None => (None, None),
        };
        let (mut topo, refine_inputs) = match from_artifact_ok {
            Some(pair) => pair,
            None => {
                // `build_region` (inside `topology_diagnostics`) needs
                // `&[Cell]`. Cloned here, off the GIL, and only when the
                // artifact could not be used.
                let owned: Vec<crate::model::Cell> = models.iter().map(|c| (*c).clone()).collect();
                topology_diagnostics(
                    &owned,
                    from_lon,
                    from_lat,
                    to_lon,
                    to_lat,
                    required_depth_m,
                    endpoint_grace_radius_m,
                    params.catzoc_mode,
                    topology_weights,
                    min_beam_dm,
                    mivnav_directional_rules,
                )
            }
        };
        topo.fallback_reason = fallback_reason;

        let refined = refine_fine_route(
            &fine,
            refine_inputs,
            min_beam_dm,
            &models,
            &source,
            &weights,
            params.catzoc_mode,
            required_depth_m,
            required_air_draft_m,
            lateral_margin_m,
            allow_restricted_entry,
        );
        Some(MivnavRoute {
            inner: fine,
            topo,
            refined,
        })
    })
}

/// The coarse portal-graph polyline for a request the [`mivnav_route`] fine
/// search could not answer. Handed out by [`mivnav_coarse_route`], consumed by
/// the backend's `_stitch_mivnav_coarse_route`, which runs the fine search leg
/// by leg between its points.
///
/// Not a route on its own: only the per-leg fine search and its verification
/// decide that. It gets round the fine search's ±50 km corridor cap for a
/// detour round an island or a peninsula. See [`crate::mivnav::coarse`].
#[pyclass(module = "chartcore", frozen)]
struct MivnavCoarseRoute {
    /// `(lon, lat)`, in order, always at least `[from, to]`: the corridor
    /// straightened by [`crate::mivnav::straighten_polyline`] — only the
    /// corners land or a hazard forces.
    waypoints: Vec<(f64, f64)>,
    /// The unstraightened corridor, every portal crossing (consecutive
    /// points at least [`crate::mivnav::MIN_COARSE_LEG_M`] apart) — the
    /// fallback when a straightened leg cannot be followed.
    raw_waypoints: Vec<(f64, f64)>,
    /// Portal crossings on the underlying [`crate::mivnav::TopologyRoute`]
    /// — `waypoints.len()` is not this plus two, since near-duplicate
    /// crossings are merged and the endpoints are the caller's own.
    hops: u32,
    /// The topology route's own coarse tile-centre cost, millimetre
    /// fixed-point — diagnostics only, not the fine route's distance.
    cost_mm: i64,
    /// The band's connected-component count / portal count — the same two
    /// numbers [`MivnavRoute`]'s topology diagnostics report, for spotting
    /// an over-fragmented graph.
    components: u32,
    portals: u32,
    /// The [`crate::mivnav::BAND_LADDER_M`] rung this route was searched
    /// at (metres) — the conservative band for `required_depth_m`.
    band_m: f64,
}

#[pymethods]
impl MivnavCoarseRoute {
    #[getter]
    fn waypoints(&self) -> Vec<(f64, f64)> {
        self.waypoints.clone()
    }

    #[getter]
    fn raw_waypoints(&self) -> Vec<(f64, f64)> {
        self.raw_waypoints.clone()
    }

    #[getter]
    fn hops(&self) -> u32 {
        self.hops
    }

    #[getter]
    fn cost_mm(&self) -> i64 {
        self.cost_mm
    }

    #[getter]
    fn components(&self) -> u32 {
        self.components
    }

    #[getter]
    fn portals(&self) -> u32 {
        self.portals
    }

    #[getter]
    fn band_m(&self) -> f64 {
        self.band_m
    }

    fn __repr__(&self) -> String {
        format!(
            "<MivnavCoarseRoute {} waypoints, {} hops, band={:.1}m, {} components, {} portals, cost={}mm>",
            self.waypoints.len(),
            self.hops,
            self.band_m,
            self.components,
            self.portals,
            self.cost_mm,
        )
    }
}

/// Diagnostic: what the fine search's constraint build does at one point, i.e.
/// which chart's feature still blocks there and why the finer charts did not
/// clip it away. Runs the same whole-cell authority filter and per-ring clip
/// as a query (`routing::artifact`), at `required_depth_m` and the given
/// CATZOC mode, no lateral margin.
///
/// Returns `(dropped, rows)`: `dropped` names cells the whole-cell filter
/// removed; each row is `(name, scale, covers, before, after, sources)` in
/// clip order (finest first). `covers`: whether the cell's own coverage region
/// holds the point (None: no positive coverage). `before`/`after`: the
/// constraint classes of that cell reaching the point before and after the
/// clip. `sources`: the `(acronym, class)` of each of the cell's own features
/// that reaches the point (each built alone, so slow on a big cell).
#[pyfunction]
#[pyo3(signature = (cells, lon, lat, required_depth_m, catzoc_allowance_mode="off"))]
#[allow(clippy::type_complexity)]
fn ring_clip_probe(
    py: Python<'_>,
    cells: Vec<PyRef<'_, Cell>>,
    lon: f64,
    lat: f64,
    required_depth_m: f64,
    catzoc_allowance_mode: &str,
) -> (
    Vec<String>,
    Vec<(
        String,
        u32,
        Option<bool>,
        Vec<String>,
        Vec<String>,
        Vec<(String, String)>,
    )>,
) {
    let models: Vec<&crate::model::Cell> = cells.iter().map(|c| c.tiler.cell()).collect();
    let params = crate::routing::artifact::ConstraintParams {
        required_depth_m,
        avoid_depth_m: 0.0,
        soft_prefer_depth_m: 0.0,
        required_air_draft_m: 0.0,
        lateral_margin_m: 0.0,
        catzoc_mode: crate::routing::CatzocMode::parse(catzoc_allowance_mode),
        allow_restricted_entry: false,
        build_charted_depth: false,
        split_depth_band: true,
    };
    py.detach(|| {
        let kept = crate::routing::artifact::authority_filtered(&models);
        let dropped = models
            .iter()
            .filter(|c| !kept.iter().any(|k| std::ptr::eq(*k, **c)))
            .map(|c| c.meta.name.clone())
            .collect();
        let point = crate::coords::lat_lon_to_world(lat, lon);
        let rows = crate::routing::artifact::constraints::probe_ring_clip(&kept, &params, point)
            .into_iter()
            .map(|r| {
                let names = |v: Vec<&str>| v.into_iter().map(String::from).collect();
                let sources = r
                    .sources
                    .into_iter()
                    .map(|(a, c)| (a, c.to_string()))
                    .collect();
                (
                    r.name,
                    r.scale,
                    r.covers,
                    names(r.before),
                    names(r.after),
                    sources,
                )
            })
            .collect();
        (dropped, rows)
    })
}

/// The coarse portal-graph route for `from`->`to` over a persisted
/// `.mivnav`, for the backend to drive a leg-by-leg fine search along
/// when the ordinary [`mivnav_route`] fine search returns no path.
///
/// `Ok(None)` when the portal graph has no connection between the two points
/// at `required_depth_m`. That can miss a route for a draft between two rungs
/// of the band ladder (see [`crate::mivnav::query::select_band`]). `Err` (a
/// `ValueError`) when the artifact is missing, unreadable, or stale.
///
/// `tss_avoidance_weight` / `fairway_preference_weight` /
/// `mivnav_directional_rules` mean what they do on [`mivnav_route`]. They
/// matter here because the per-leg fine search is confined to this corridor
/// and cannot undo a corridor that runs down a traffic lane.
///
/// No fine search, no cell decode: the cached, staleness-checked region plus
/// one band's portal graph ([`crate::mivnav::artifact_cache`]) and an A* over
/// it ([`crate::mivnav::topology_route_graced_demoting`]). Releases the GIL
/// like [`mivnav_route`].
#[pyfunction]
#[pyo3(signature = (
    from_lon, from_lat, to_lon, to_lat,
    artifact_path, chart_set_id, chart_set_sequence,
    required_depth_m,
    endpoint_grace_radius_m=150.0,
    tss_avoidance_weight=0.0,
    fairway_preference_weight=0.0,
    mivnav_directional_rules=false,
    artifact_key=None,
))]
#[allow(clippy::too_many_arguments)]
fn mivnav_coarse_route(
    py: Python<'_>,
    from_lon: f64,
    from_lat: f64,
    to_lon: f64,
    to_lat: f64,
    artifact_path: PathBuf,
    chart_set_id: String,
    chart_set_sequence: u64,
    required_depth_m: f64,
    endpoint_grace_radius_m: f64,
    tss_avoidance_weight: f64,
    fairway_preference_weight: f64,
    mivnav_directional_rules: bool,
    artifact_key: Option<Vec<u8>>,
) -> PyResult<Option<MivnavCoarseRoute>> {
    let artifact_key = artifact_key_arg(artifact_key)?;
    use crate::coords::{lat_lon_to_world, worldx_to_lon, worldy_to_lat};
    use crate::mivnav::{
        artifact_cache, band_to_dm, select_band, select_band_index, topology_route_graced_demoting,
        ChartSetIdentity, TopologyWeights,
    };

    let topology_weights = TopologyWeights {
        tss_avoidance_weight,
        fairway_preference_weight,
    };

    py.detach(|| {
        let art = artifact_cache::get(
            &artifact_path,
            ChartSetIdentity::new(&chart_set_id, chart_set_sequence),
            artifact_key.as_ref(),
        )
        .map_err(PyValueError::new_err)?;
        let built = art.region();
        let band = art
            .band(select_band_index(required_depth_m))
            .map_err(PyValueError::new_err)?;
        // Directional / buoyage rules, opt-in per request, read off the
        // artifact's own section, as in `topology_from_artifact`.
        let semantics = mivnav_directional_rules.then(|| art.semantics());

        let from = lat_lon_to_world(from_lat, from_lon);
        let to = lat_lon_to_world(to_lat, to_lon);

        // `min_beam_dm = 0`: width demotion never changes the route, and the
        // coarse guide has no use for the list. Everything else matches
        // `topology_from_artifact`'s own call.
        let Some((topo, _start, _goal)) = topology_route_graced_demoting(
            built,
            &band.portals,
            from,
            to,
            band_to_dm(required_depth_m),
            endpoint_grace_radius_m,
            0,
            semantics.as_deref(),
            topology_weights,
        ) else {
            return Ok(None);
        };

        let depth_min_at = |g: usize| art.depth_min_at(g);
        let raw = crate::mivnav::coarse_polyline_with_endpoints_deep(
            built,
            &band.portals,
            &topo,
            from,
            to,
            &depth_min_at,
        );
        let band_dm = band_to_dm(required_depth_m);
        let nav = |g: usize| art.surely_navigable_cell(g, band_dm);
        let straight = crate::mivnav::straighten_polyline(built, &nav, &raw);
        let lonlat = |pts: &[crate::coords::WorldXy]| -> Vec<(f64, f64)> {
            pts.iter()
                .map(|p| (worldx_to_lon(p.x), worldy_to_lat(p.y)))
                .collect()
        };

        Ok(Some(MivnavCoarseRoute {
            waypoints: lonlat(&straight),
            raw_waypoints: lonlat(&raw),
            hops: topo.hops.len() as u32,
            cost_mm: topo.cost_mm,
            components: band.components.count,
            portals: band.portals.len() as u32,
            band_m: select_band(required_depth_m),
        }))
    })
}

/// Refine the fine route's bracket around each demoted crossing and keep the
/// splice only if it survives the length and draft-aware re-verification gates
/// (see [`crate::mivnav::refine_demoted_route`]). `None` keeps the fine route
/// unchanged: the beam is off, no portal was demoted, or no splice survived.
///
/// # What a splice is verified against
///
/// [`crate::mivnav::refine_segment`] looks for the shortest path and knows no
/// soft costs. So `verify_rings` is `hard` plus `atba` and the weighted `tss`
/// / `caution` / `cable` zones, and a replacement leg that crosses any of them
/// is rejected. The soft depth tiers are not in it: on a shallow harbour chart
/// they cover so much water that no splice would ever pass.
///
/// Not covered: the no-coverage rule (water outside `coverage` blocks) and the
/// fine search's own grace flags. `check_manually_legs` is re-derived from
/// `check_manually` (openable bridges + UNSARE), so a leg graced through a
/// no-coverage gap loses that flag. Do not use `mivnav_beam_m` where charts
/// have only partial `M_COVR` coverage.
///
/// # Cost
///
/// Builds the constraint set a second time, after the fine search's own. Paid
/// only when a beam is set and the route crosses a demoted portal.
#[allow(clippy::too_many_arguments)]
fn refine_fine_route(
    fine: &crate::routing::ArtifactRoute,
    inputs: Option<RefineInputs>,
    min_beam_dm: u16,
    models: &[&crate::model::Cell],
    source: &dyn crate::routing::artifact::constraints::CellPartsSource,
    weights: &crate::routing::ArtifactWeights,
    catzoc_mode: crate::routing::CatzocMode,
    required_depth_m: f64,
    required_air_draft_m: f64,
    lateral_margin_m: f64,
    allow_restricted_entry: bool,
) -> Option<MivnavRefined> {
    if min_beam_dm == 0 {
        return None;
    }
    let inputs = inputs?;
    if inputs.demoted.is_empty() || fine.waypoints.len() < 2 {
        return None;
    }

    let cparams = crate::routing::artifact::ConstraintParams {
        required_depth_m,
        // The soft depth tiers do not apply to a pass/fail check (see this
        // function's docs).
        avoid_depth_m: 0.0,
        soft_prefer_depth_m: 0.0,
        required_air_draft_m,
        lateral_margin_m,
        catzoc_mode,
        allow_restricted_entry,
        // Geometry splice re-verification, not a `build_field` search —
        // `charted_depth` (coverage-complement grace only) is not read here.
        build_charted_depth: false,
        split_depth_band: false,
    };
    // Every splice stays within `RefineParams::window_pad_m` (400 m) of
    // the fine route's own waypoints, so the route's bbox plus the fine
    // search's crop margin bounds what the rings are read for.
    let crop = {
        let mut e = crate::coords::Extent::invalid();
        for &(lon, lat) in &fine.waypoints {
            let p = crate::coords::lat_lon_to_world(lat, lon);
            e.extend(&crate::coords::Extent::new(p.x, p.x, p.y, p.y));
        }
        let centre = crate::coords::WorldXy::new(
            ((e.xmin as i64 + e.xmax as i64) / 2) as i32,
            ((e.ymin as i64 + e.ymax as i64) / 2) as i32,
        );
        let pad = crate::routing::hazards::radius_world_units(
            centre,
            crate::routing::artifact::SEARCH_CROP_MARGIN_M,
        )
        .ceil() as i32;
        crate::coords::Extent::new(
            e.xmin.saturating_sub(pad),
            e.xmax.saturating_add(pad),
            e.ymin.saturating_sub(pad),
            e.ymax.saturating_add(pad),
        )
    };
    let vc =
        crate::routing::artifact::build_query_constraints(models, &cparams, Some(&crop), source);
    // Depth-blind rings for the geometry solve; an artifact without the
    // `HazardRings` section, or a set with no hard hazard, leaves this empty.
    // Then use the draft-aware set, which is valid if stricter.
    let refine_rings: &[Vec<crate::coords::WorldXy>] = if inputs.hazard_rings.is_empty() {
        &vc.hard
    } else {
        &inputs.hazard_rings
    };

    // The re-verification set: `hard`, plus the sets the `unit_cost` solve is
    // blind to (see this function's docs).
    let mut verify_rings: Vec<Vec<crate::coords::WorldXy>> = vc.hard.clone();
    verify_rings.extend(vc.atba.iter().cloned());
    if weights.tss_avoidance_weight > 0.0 {
        verify_rings.extend(vc.tss.iter().cloned());
    }
    if weights.caution_area_avoidance_weight > 0.0 {
        verify_rings.extend(vc.caution.iter().cloned());
    }
    if weights.cable_avoidance_weight > 0.0 {
        verify_rings.extend(vc.cable.iter().cloned());
    }

    let fine_world: Vec<crate::coords::WorldXy> = fine
        .waypoints
        .iter()
        .map(|&(lon, lat)| crate::coords::lat_lon_to_world(lat, lon))
        .collect();
    let refined = crate::mivnav::refine_demoted_route(
        &fine_world,
        &inputs.built,
        &inputs.portals,
        &inputs.demoted,
        refine_rings,
        &verify_rings,
        &crate::mivnav::unit_cost,
        crate::mivnav::RefineParams::DEFAULT,
    )?;

    let lonlat: Vec<(f64, f64)> = refined
        .waypoints
        .iter()
        .map(|&p| {
            (
                crate::coords::worldx_to_lon(p.x),
                crate::coords::worldy_to_lat(p.y),
            )
        })
        .collect();

    // Re-derive the per-leg flags for the whole refined polyline: the splice
    // changed the leg set. `check_manually_legs` is the crossing test only
    // (openable bridges + UNSARE), without the grace flag.
    let approximate_legs = crate::routing::corridor::verify_route_legs(&lonlat, &vc.hard);
    let check_manually_legs =
        crate::routing::corridor::verify_route_legs(&lonlat, &vc.check_manually);

    Some(MivnavRefined {
        waypoints: lonlat,
        distance_m: refined.distance_m,
        approximate_legs,
        check_manually_legs,
        refined_portals: refined.refined_portals,
    })
}

/// Bridges [`crate::mivnav::BuildProgress`] to a Python callable
/// `progress(phase: str, done: int, total: int, note: str | None)`.
///
/// `report` re-acquires the GIL (the build runs inside `py.detach`), a few
/// dozen times per national build, never per tile. A raising callback is
/// printed, never propagated: progress reporting must not fail a build.
struct PyProgress {
    cb: Py<PyAny>,
}

impl crate::mivnav::BuildProgress for PyProgress {
    fn report(&self, phase: &str, done: u64, total: u64, note: Option<&str>) {
        Python::attach(|py| {
            if let Err(e) = self.cb.call1(py, (phase, done, total, note)) {
                e.print(py);
            }
        });
    }
}

/// Build a `.mivnav` artifact for a whole chart set and publish it at `path`
/// ([`crate::mivnav::build_and_publish_region_bounded`]). The grid is spilled
/// to sealed scratch files beside `path` and each depth band is labelled per
/// tile, so resident memory is bounded by `memory_budget_bytes` plus the
/// decoded cells, not by the region's cell count (see
/// [`crate::mivnav::bounded`]). [`mivnav_build_estimate`] projects a build's
/// peak memory and scratch disk beforehand.
///
/// `cells` is the whole chart set decoded. The build knows no vessel's draft,
/// so it computes every rung of the band ladder over the whole region. Never
/// call this from a request.
///
/// `catzoc_allowance_mode` is a policy for the whole artifact
/// ([`crate::mivnav::build_region`]). It is not recorded in the file, so keep
/// different modes in separate files, as the backend's `artifact_path_for`
/// does.
///
/// Returns a [`MivnavBuildReport`]. Raises `ValueError` for an
/// empty/degenerate `cells`, and `OSError` for a publish that could not be
/// written.
///
/// `memory_budget_bytes` is the build's working-set budget
/// ([`crate::mivnav::BuildBudget`]; default 512 MiB, floor 64 MiB).
///
/// Releases the GIL: this runs for minutes on a large region. `progress`, when
/// given, is called back (GIL re-acquired) at each refine pass, as each of the
/// ten depth bands is built and streamed out, and around the final file flush
/// — see [`PyProgress`].
#[pyfunction]
#[pyo3(signature = (
    path, chart_set_id, chart_set_sequence, cells, catzoc_allowance_mode="full", progress=None,
    key=None, memory_budget_bytes=None,
))]
#[allow(clippy::too_many_arguments)]
fn mivnav_build_artifact(
    py: Python<'_>,
    path: PathBuf,
    chart_set_id: &str,
    chart_set_sequence: u64,
    cells: Vec<PyRef<'_, Cell>>,
    catzoc_allowance_mode: &str,
    progress: Option<Py<PyAny>>,
    key: Option<Vec<u8>>,
    memory_budget_bytes: Option<u64>,
) -> PyResult<MivnavBuildReport> {
    use crate::coords::Extent;

    let key = artifact_key_arg(key)?;
    let budget = memory_budget_bytes
        .map(crate::mivnav::BuildBudget::new)
        .unwrap_or_default();

    let models: Vec<&crate::model::Cell> = cells.iter().map(|c| c.tiler.cell()).collect();
    let mut region_extent = Extent::invalid();
    for c in &models {
        region_extent.extend(&c.extent);
    }
    if !region_extent.valid {
        return Err(PyValueError::new_err(
            "no usable chart cell to build a .mivnav from (empty cell list, or every \
             cell's own extent is degenerate)",
        ));
    }
    let identity = crate::mivnav::ChartSetIdentity::new(chart_set_id, chart_set_sequence);
    let catzoc_mode = crate::routing::CatzocMode::parse(catzoc_allowance_mode);
    let cell_count = models.len() as u32;

    let sink = progress.map(|cb| PyProgress { cb });
    let summary = py.detach(|| {
        let prog = sink
            .as_ref()
            .map(|p| p as &(dyn crate::mivnav::BuildProgress + '_));
        // The bounded publish: no whole-region column is ever resident, and
        // the cells are borrowed, not cloned. `Cell` is a frozen pyclass, so
        // reading it with the GIL released is safe. The bytes are identical to
        // `build_and_publish_region_reporting`'s.
        crate::mivnav::build_and_publish_region_bounded(
            &path,
            identity,
            &models,
            region_extent,
            catzoc_mode,
            prog,
            key.as_ref(),
            budget,
        )
    })?;

    let bytes = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
    let report = summary.report;
    Ok(MivnavBuildReport {
        path: path.to_string_lossy().into_owned(),
        bytes,
        cell_count,
        tile_count: report.tile_count,
        vector_required_tiles: report.vector_required_tiles,
        total_cells: report.total_cells,
        blocked_cells: report.blocked_cells,
        no_coverage_cells: report.no_coverage_cells,
        charted_depth_cells: report.charted_depth_cells,
        tiles_per_rung: report.tiles_per_rung.to_vec(),
        resolution_ladder_m: crate::routing::artifact::ladder::RESOLUTION_LADDER_M.to_vec(),
        bands: summary.bands,
        portals: summary.portals,
        shortcuts: summary.shortcuts,
    })
}

/// Project a [`mivnav_build_artifact`] run before starting it, so a caller can
/// refuse (or plan) a build the machine cannot hold.
///
/// `grid_cells` is the region's raster cell count: a previous build's
/// `total_cells`, or the artifact's size / 5 (≈ 5 bytes per cell).
/// `fixed_bytes` is what the caller holds for the whole build anyway: the
/// decoded chart cells and their constraint geometry. `memory_budget_bytes` as
/// for [`mivnav_build_artifact`].
///
/// Returns a dict: `peak_bytes` (projected peak resident set, including
/// `fixed_bytes`), `spill_bytes` (scratch disk needed beside the artifact at
/// the high-water mark), `artifact_bytes` (≈ the plaintext artifact),
/// `working_bytes` (the budget actually applied, after its floor), and
/// `in_memory_peak_bytes` (what a build with the whole grid in memory would
/// need: ≈ 9 bytes per cell plus `fixed_bytes`), for comparison.
#[pyfunction]
#[pyo3(signature = (grid_cells, memory_budget_bytes=None, fixed_bytes=0))]
fn mivnav_build_estimate<'py>(
    py: Python<'py>,
    grid_cells: u64,
    memory_budget_bytes: Option<u64>,
    fixed_bytes: u64,
) -> PyResult<Bound<'py, PyDict>> {
    let budget = memory_budget_bytes
        .map(crate::mivnav::BuildBudget::new)
        .unwrap_or_default();
    let d = PyDict::new(py);
    d.set_item(
        "peak_bytes",
        crate::mivnav::estimate_peak_bytes(grid_cells, budget, fixed_bytes),
    )?;
    d.set_item(
        "spill_bytes",
        crate::mivnav::estimate_spill_bytes(grid_cells),
    )?;
    d.set_item("artifact_bytes", grid_cells.saturating_mul(5))?;
    d.set_item("working_bytes", budget.working_bytes)?;
    d.set_item(
        "in_memory_peak_bytes",
        grid_cells.saturating_mul(9).saturating_add(fixed_bytes),
    )?;
    Ok(d)
}

/// The record of one [`mivnav_build_artifact`] call, to tell whether the build
/// saw the charts it should have. Surface it when the build ends:
/// [`crate::mivnav::BuildReport`] is not persisted, and `charted_depth_cells`
/// cannot be recomputed from the file.
#[pyclass(module = "chartcore", frozen, get_all)]
struct MivnavBuildReport {
    /// Where the artifact was published.
    path: String,
    /// Its size on disk.
    bytes: u64,
    /// How many decoded chart cells went in. Near zero for a large chart set
    /// means the build saw nothing.
    cell_count: u32,
    tile_count: u32,
    vector_required_tiles: u32,
    total_cells: u64,
    blocked_cells: u64,
    no_coverage_cells: u64,
    charted_depth_cells: u64,
    /// Tiles at each rung of `resolution_ladder_m`, same index.
    tiles_per_rung: Vec<u32>,
    /// The rung sizes in metres, so a caller need not hardcode the
    /// ladder to label `tiles_per_rung`.
    resolution_ladder_m: Vec<f64>,
    /// Bands written — every rung of `BAND_LADDER_M`.
    bands: u32,
    /// Portals summed over every band.
    portals: u64,
    /// Chain-contracted shortcuts summed over every band.
    shortcuts: u64,
}

#[pymethods]
impl MivnavBuildReport {
    fn __repr__(&self) -> String {
        format!(
            "<MivnavBuildReport {} tiles, {} cells, {} bands, {} portals, {} bytes>",
            self.tile_count, self.total_cells, self.bands, self.portals, self.bytes
        )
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
/// and if not, why: [`crate::mivnav::ArtifactReader::staleness`] plus the
/// states that stop the file being opened at all (absent, unreadable, sealed).
///
/// `key` is the machine key a sealed artifact opens with
/// ([`crate::mivnav::sealed`]); given, the file must be sealed, absent, it
/// must be plaintext — the same rule the route path applies.
///
/// Returns a dict:
///
/// - `present` — the path exists and opened as a `.mivnav`.
/// - `usable` — present and current for `(chart_set_id, chart_set_sequence)`
///   at this build's [`crate::mivnav::ArtifactVersions::CURRENT`].
/// - `reason` — human text when not usable, `None` when it is.
/// - `kind` — machine-readable: `"missing"`, `"unreadable"`, `"locked"`
///   (sealed, no key given), `"foreign"` (sealed under another key),
///   `"unsealed"` (plaintext, but a key was given), `"chart_set"`,
///   `"sequence"`, `"versions"`, or `None` when usable.
/// - `sealed` — `True`/`False` from the file's magic, `None` when absent.
/// - `bytes`, `built_sequence`, `current_sequence`.
///
/// Reads only the header and section table (sealed: plus the first and last
/// blocks), so it is cheap on a multi-GB file. Never raises: a missing file is
/// a normal answer.
#[pyfunction]
#[pyo3(signature = (path, chart_set_id, chart_set_sequence, key=None))]
fn mivnav_artifact_status<'py>(
    py: Python<'py>,
    path: PathBuf,
    chart_set_id: &str,
    chart_set_sequence: u64,
    key: Option<Vec<u8>>,
) -> PyResult<Bound<'py, PyDict>> {
    let identity = crate::mivnav::ChartSetIdentity::new(chart_set_id, chart_set_sequence);
    let versions = &crate::mivnav::ArtifactVersions::CURRENT;
    artifact_status_dict(py, path, identity, key, versions)
}

/// [`mivnav_artifact_status`] for any file in the `.mivnav` container,
/// against the versions its reader expects.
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

/// Drop the process-global opened-`.mivnav` cache, and the mesh router's —
/// after the file it holds was deleted or sealed, so the old inode is let
/// go of.
#[pyfunction]
fn mivnav_artifact_cache_clear() {
    crate::mivnav::artifact_cache::clear();
    crate::routing::mesh::store::clear_cache(true);
}

/// `(hits, misses)` for the process-global opened-`.mivnav` cache
/// ([`crate::mivnav::artifact_cache`]) since the process started. A miss read
/// and decoded an artifact, or failed its staleness check. For diagnostics and
/// tests only.
#[pyfunction]
fn mivnav_artifact_cache_stats() -> (u64, u64) {
    crate::mivnav::artifact_cache::cache_stats()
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
    m.add_class::<ArtifactRoute>()?;
    m.add_class::<MivnavRoute>()?;
    m.add_class::<MivnavCoarseRoute>()?;
    m.add_class::<MivnavBuildReport>()?;
    m.add_class::<ChartIndex>()?;
    m.add_function(wrap_pyfunction!(charted_tiles, m)?)?;
    m.add_function(wrap_pyfunction!(verify_route, m)?)?;
    m.add_function(wrap_pyfunction!(routing_corridor_bbox, m)?)?;
    m.add_function(wrap_pyfunction!(artifact_route, m)?)?;
    m.add_function(wrap_pyfunction!(artifact_route_debug, m)?)?;
    m.add_function(wrap_pyfunction!(ring_clip_probe, m)?)?;
    m.add_function(wrap_pyfunction!(mivnav_route, m)?)?;
    m.add_function(wrap_pyfunction!(mivnav_coarse_route, m)?)?;
    mesh::register(m)?;
    m.add_function(wrap_pyfunction!(mivnav_build_artifact, m)?)?;
    m.add_function(wrap_pyfunction!(mivnav_build_estimate, m)?)?;
    m.add_function(wrap_pyfunction!(mivnav_artifact_status, m)?)?;
    m.add_function(wrap_pyfunction!(mivnav_seal_artifact, m)?)?;
    m.add_function(wrap_pyfunction!(mivnav_artifact_cache_clear, m)?)?;
    m.add_function(wrap_pyfunction!(mivnav_artifact_cache_stats, m)?)?;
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
