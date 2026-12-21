// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! S-57 ENC cell reader, pure Rust: ISO 8211 container ([`iso8211`]),
//! record ingest and the S-57 update mechanism (`.001`, `.002`… applied in
//! sequence), and feature assembly into the normalized [`crate::model`].
//!
//! A port of GDAL's S-57 driver (MIT) with the open options mivnav uses, so
//! the [`Cell`] matches the GDAL-backed reader it replaces — that reader
//! survives as [`gdal`] (feature `s57-ingest`) purely as a test oracle
//! (`tests/s57_oracle.rs`). No C library is linked: this is in the default
//! build and the Pi wheel.

mod catalog;
#[cfg(feature = "s57-ingest")]
pub mod gdal;
pub mod iso8211;
mod polygon;
mod reader;

use std::fmt;
use std::io;
use std::path::{Path, PathBuf};

use crate::coords::{worldx_to_lon_no_clip, worldy_to_lat, LLBox};
use crate::coverage::{cell_coverage, Coverage};
use crate::model::{Cell, CellMeta};
use reader::Dataset;

#[derive(Debug)]
pub enum S57Error {
    Io(io::Error),
    /// Malformed ISO 8211 container.
    Iso8211(iso8211::Iso8211Error),
    /// An ISO 8211 file without a DSID field definition.
    NotS57,
    /// Structurally invalid S-57 content.
    Format(String),
    /// The cell has neither a DSID nor a DSPM record.
    MissingDsid,
}

impl fmt::Display for S57Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            S57Error::Io(e) => write!(f, "I/O error: {e}"),
            S57Error::Iso8211(e) => write!(f, "{e}"),
            S57Error::NotS57 => write!(f, "ISO 8211 file, but not an S-57 data file"),
            S57Error::Format(m) => write!(f, "invalid S-57 cell: {m}"),
            S57Error::MissingDsid => write!(f, "S-57 cell has no DSID record"),
        }
    }
}

impl std::error::Error for S57Error {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            S57Error::Io(e) => Some(e),
            S57Error::Iso8211(e) => Some(e),
            _ => None,
        }
    }
}

impl From<io::Error> for S57Error {
    fn from(e: io::Error) -> Self {
        S57Error::Io(e)
    }
}

impl From<iso8211::Iso8211Error> for S57Error {
    fn from(e: iso8211::Iso8211Error) -> Self {
        S57Error::Iso8211(e)
    }
}

/// Reader options; the defaults are what the tiling pipeline uses. Named
/// after the OGR S57 driver open options they mirror.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct S57OpenOptions {
    /// Apply sibling update files (`.001`, `.002`, …) — `UPDATES=APPLY`.
    pub apply_updates: bool,
    /// Split SOUNDG multipoints into one point feature each, with a DEPTH
    /// attribute — `SPLIT_MULTIPOINT=ON` + `ADD_SOUNDG_DEPTH=ON`.
    /// Off by default: the model keeps soundings as one multipoint.
    pub split_multipoint: bool,
    /// GDAL oracle only (`RETURN_PRIMITIVES=ON`): expose the VI/VC/VE/VF
    /// records as extra features. Debugging; the pure reader ignores it.
    pub return_primitives: bool,
    /// GDAL oracle only (`RETURN_LINKAGES=ON`); no effect on the model.
    pub return_linkages: bool,
    /// Fill [`Feature::lnam`](crate::model::Feature::lnam) and
    /// `lnam_refs` (FFPT) — `LNAM_REFS=ON`.
    pub lnam_refs: bool,
    /// Lift the QUAPOS of each feature's spatial records onto
    /// [`Feature::spatial_quapos`](crate::model::Feature::spatial_quapos).
    pub lift_spatial_quapos: bool,
}

impl Default for S57OpenOptions {
    fn default() -> Self {
        S57OpenOptions {
            apply_updates: true,
            split_multipoint: false,
            return_primitives: false,
            return_linkages: false,
            lnam_refs: true,
            lift_spatial_quapos: true,
        }
    }
}

/// Is this the path of an S-57 base cell (`*.000`)?
pub fn is_base_cell(path: &Path) -> bool {
    path.extension().and_then(|e| e.to_str()) == Some("000")
}

/// The update files of base cell `path` that GDAL would apply: the
/// siblings `.001`, `.002`, … in sequence, up to the first gap.
pub fn update_paths(path: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    if !is_base_cell(path) {
        return out;
    }
    for n in 1..1000 {
        let p = path.with_extension(format!("{n:03}"));
        if !p.is_file() {
            break;
        }
        out.push(p);
    }
    out
}

fn load(base: &[u8], updates: &[Vec<u8>], options: &S57OpenOptions) -> Result<Dataset, S57Error> {
    let mut ds = Dataset::ingest(iso8211::parse(base)?)?;
    if options.apply_updates {
        for u in updates {
            // GDAL stops at an update file it cannot open; one that does
            // not follow on (wrong edition / update number) fails GDAL's
            // whole open — here it just ends the sequence.
            let Ok(file) = iso8211::parse(u) else { break };
            if !ds.apply_update(file)? {
                break;
            }
        }
    }
    Ok(ds)
}

fn read_files(path: &Path, options: &S57OpenOptions) -> Result<(Vec<u8>, Vec<Vec<u8>>), S57Error> {
    let base = std::fs::read(path)?;
    let mut updates = Vec::new();
    if options.apply_updates {
        for p in update_paths(path) {
            updates.push(std::fs::read(p)?);
        }
    }
    Ok((base, updates))
}

/// Read an S-57 cell into the feature model, applying its sibling update
/// files when `options.apply_updates`.
pub fn read_cell(path: &Path, options: &S57OpenOptions) -> Result<Cell, S57Error> {
    let (base, updates) = read_files(path, options)?;
    read_cell_bytes(&base, &updates, options)
}

/// [`read_cell`] over in-memory files: the base cell and its updates in
/// order.
pub fn read_cell_bytes(
    base: &[u8],
    updates: &[Vec<u8>],
    options: &S57OpenOptions,
) -> Result<Cell, S57Error> {
    let ds = load(base, updates, options)?;
    let meta = ds.meta().ok_or(S57Error::MissingDsid)?;
    let features = ds.features(options, None);
    Ok(reader::cell_from(meta, features))
}

/// Cell identification for chart-set scans: metadata, extent and coverage
/// without assembling any feature but M_COVR.
#[derive(Debug, Clone, PartialEq)]
pub struct S57Header {
    pub meta: CellMeta,
    /// Bounds of the M_COVR coverage when present, else of every spatial
    /// record.
    pub extent: LLBox,
    /// True data coverage (M_COVR CATCOV 1 minus 2), as
    /// [`crate::coverage::cell_coverage`] computes it for a decoded cell.
    pub coverage: Option<Coverage>,
    /// Update files applied on top of the base cell.
    pub updates_applied: usize,
}

/// Read only what [`S57Header`] needs (updates applied).
pub fn read_header(path: &Path) -> Result<S57Header, S57Error> {
    let options = S57OpenOptions::default();
    let (base, updates) = read_files(path, &options)?;
    read_header_bytes(&base, &updates)
}

pub fn read_header_bytes(base: &[u8], updates: &[Vec<u8>]) -> Result<S57Header, S57Error> {
    let options = S57OpenOptions {
        lift_spatial_quapos: false,
        lnam_refs: false,
        ..Default::default()
    };
    let ds = load(base, updates, &options)?;
    let meta = ds.meta().ok_or(S57Error::MissingDsid)?;
    const M_COVR: i32 = 302;
    let covr = reader::cell_from(meta.clone(), ds.features(&options, Some(M_COVR)));
    let coverage = cell_coverage(&covr);
    let extent = match &coverage {
        Some(c) if c.extent.valid => {
            // y grows south: ymin is the north edge
            LLBox {
                e_lon: worldx_to_lon_no_clip(c.extent.xmax),
                w_lon: worldx_to_lon_no_clip(c.extent.xmin),
                n_lat: worldy_to_lat(c.extent.ymin),
                s_lat: worldy_to_lat(c.extent.ymax),
            }
        }
        _ => {
            let (w, s, e, n) = ds
                .vector_extent()
                .ok_or_else(|| S57Error::Format("cell has no coordinates".into()))?;
            LLBox {
                e_lon: e,
                w_lon: w,
                n_lat: n,
                s_lat: s,
            }
        }
    };
    Ok(S57Header {
        meta,
        extent,
        coverage,
        updates_applied: ds.applied_updates,
    })
}
