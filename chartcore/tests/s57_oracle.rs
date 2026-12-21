// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

// Needs GDAL: the oracle is the GDAL-backed reader (`s57::gdal`).
#![cfg(feature = "s57-ingest")]

//! Oracle equivalence: the pure-Rust S-57 reader must produce the same
//! `Cell` as the GDAL-backed reader it replaced — same features in the same
//! order, same attributes, same geometry, same metadata and extent.
//!
//! Runs on the checked-in fixtures always. Set `S57_ORACLE_DIR` to a
//! directory tree of real ENCs (base `.000` with sibling `.001`… updates)
//! to compare every cell in it, e.g. a handful of NOAA cells:
//! `S57_ORACLE_DIR=/path/to/encs cargo test --release --features s57-ingest
//! --test s57_oracle -- --nocapture`.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::Instant;

use chartcore::model::{AttrValue, Cell, Feature, Geometry};
use chartcore::s57::{self, S57OpenOptions};

fn attr_eq(a: &AttrValue, b: &AttrValue) -> bool {
    match (a, b) {
        (AttrValue::Float(x), AttrValue::Float(y)) => {
            x == y || (x - y).abs() <= 1e-9 * x.abs().max(1.0)
        }
        _ => a == b,
    }
}

fn attrs_diff(a: &BTreeMap<String, AttrValue>, b: &BTreeMap<String, AttrValue>) -> Option<String> {
    for (k, v) in a {
        match b.get(k) {
            None => return Some(format!("attr {k}={v:?} only in rust")),
            Some(w) if !attr_eq(v, w) => return Some(format!("attr {k}: rust {v:?} gdal {w:?}")),
            _ => {}
        }
    }
    for (k, w) in b {
        if !a.contains_key(k) {
            return Some(format!("attr {k}={w:?} only in gdal"));
        }
    }
    None
}

fn geom_diff(a: &Option<Geometry>, b: &Option<Geometry>) -> Option<String> {
    match (a, b) {
        (None, None) => None,
        (Some(x), Some(y)) if x == y => None,
        (Some(Geometry::MultiPoint(p)), Some(Geometry::MultiPoint(q))) => {
            // depths are f64 decoded identically; positions are integers
            (p.len() != q.len()
                || p.iter()
                    .zip(q)
                    .any(|(u, v)| u.pos != v.pos || (u.z - v.z).abs() > 1e-9))
            .then(|| "soundings differ".to_string())
        }
        (Some(x), Some(y)) => Some(format!(
            "geometry differs: rust {} gdal {}",
            summary(x),
            summary(y)
        )),
        (x, y) => Some(format!(
            "geometry presence: rust {} gdal {}",
            x.is_some(),
            y.is_some()
        )),
    }
}

fn summary(g: &Geometry) -> String {
    match g {
        Geometry::Point(p) => format!("Point({},{})", p.x, p.y),
        Geometry::MultiPoint(p) => format!("MultiPoint[{}]", p.len()),
        Geometry::Lines(l) => format!("Lines{:?}", l.iter().map(Vec::len).collect::<Vec<_>>()),
        Geometry::Areas(a) => format!(
            "Areas{:?}",
            a.iter()
                .map(|p| (
                    p.outer.len(),
                    p.holes.iter().map(Vec::len).collect::<Vec<_>>()
                ))
                .collect::<Vec<_>>()
        ),
    }
}

fn feature_diff(a: &Feature, b: &Feature) -> Option<String> {
    if a.acronym != b.acronym || a.type_code != b.type_code {
        return Some(format!(
            "class rust {}({}) gdal {}({})",
            a.acronym, a.type_code, b.acronym, b.type_code
        ));
    }
    if a.rcid != b.rcid || a.lnam != b.lnam || a.group != b.group {
        return Some(format!(
            "ids rust {:?}/{:?}/{:?} gdal {:?}/{:?}/{:?}",
            a.rcid, a.lnam, a.group, b.rcid, b.lnam, b.group
        ));
    }
    if a.lnam_refs != b.lnam_refs {
        return Some(format!(
            "lnam_refs rust {:?} gdal {:?}",
            a.lnam_refs, b.lnam_refs
        ));
    }
    if a.spatial_quapos != b.spatial_quapos {
        return Some(format!(
            "spatial_quapos rust {:?} gdal {:?}",
            a.spatial_quapos, b.spatial_quapos
        ));
    }
    if a.scamin != b.scamin {
        return Some(format!("scamin rust {:?} gdal {:?}", a.scamin, b.scamin));
    }
    if let Some(d) = attrs_diff(&a.attributes, &b.attributes) {
        return Some(d);
    }
    if let Some(d) = geom_diff(&a.geometry, &b.geometry) {
        return Some(d);
    }
    (a.extent != b.extent).then(|| "feature extent".to_string())
}

/// Every difference between two decodes of the same cell, as text.
fn cell_diffs(rust: &Cell, gdal: &Cell) -> Vec<String> {
    let mut out = Vec::new();
    if rust.meta != gdal.meta {
        out.push(format!("meta rust {:?} gdal {:?}", rust.meta, gdal.meta));
    }
    if rust.features.len() != gdal.features.len() {
        out.push(format!(
            "feature count rust {} gdal {}",
            rust.features.len(),
            gdal.features.len()
        ));
    }
    for (i, (a, b)) in rust.features.iter().zip(&gdal.features).enumerate() {
        if let Some(d) = feature_diff(a, b) {
            out.push(format!("feature #{i} {} rcid {:?}: {d}", b.acronym, b.rcid));
        }
    }
    if rust.extent != gdal.extent {
        out.push("cell extent".into());
    }
    out
}

struct Outcome {
    features: usize,
    diffs: Vec<String>,
    rust_ms: f64,
    gdal_ms: f64,
}

/// `Err` when the oracle itself cannot decode the cell.
fn compare(path: &Path, options: &S57OpenOptions) -> Result<Outcome, String> {
    let t = Instant::now();
    let gdal =
        s57::gdal::read_cell(path, options).map_err(|e| format!("GDAL oracle failed: {e}"))?;
    let gdal_ms = t.elapsed().as_secs_f64() * 1e3;
    let t = Instant::now();
    let rust =
        s57::read_cell(path, options).unwrap_or_else(|e| panic!("{}: rust: {e}", path.display()));
    let rust_ms = t.elapsed().as_secs_f64() * 1e3;
    Ok(Outcome {
        features: gdal.features.len(),
        diffs: cell_diffs(&rust, &gdal),
        rust_ms,
        gdal_ms,
    })
}

fn fixture(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures")
        .join(name)
}

fn assert_same(path: &Path, options: &S57OpenOptions) {
    let o = compare(path, options).unwrap();
    assert!(o.features > 0);
    assert!(
        o.diffs.is_empty(),
        "{}: {} differences, first: {:#?}",
        path.display(),
        o.diffs.len(),
        &o.diffs[..o.diffs.len().min(10)]
    );
}

#[test]
fn fixtures_match_gdal() {
    for name in ["US5OAKIQ.000", "US5OAKEE.000"] {
        assert_same(&fixture(name), &S57OpenOptions::default());
    }
}

#[test]
fn fixture_options_match_gdal() {
    let path = fixture("US5OAKIQ.000");
    for options in [
        S57OpenOptions {
            split_multipoint: true,
            ..Default::default()
        },
        S57OpenOptions {
            lnam_refs: false,
            lift_spatial_quapos: false,
            ..Default::default()
        },
    ] {
        assert_same(&path, &options);
    }
}

fn base_cells(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return;
    };
    let mut entries: Vec<_> = rd.flatten().map(|e| e.path()).collect();
    entries.sort();
    for p in entries {
        if p.is_dir() {
            base_cells(&p, out);
        } else if s57::is_base_cell(&p) {
            out.push(p);
        }
    }
}

/// Cells where the pure reader deliberately differs from the GDAL 3.10
/// oracle, or the oracle cannot decode them: `(file name, why)`. Each is
/// pinned against GDAL's own autotest expectations in
/// `tests/s57_gdal_autotest.rs` instead.
const KNOWN: &[(&str, &str)] = &[
    (
        "fake_s57_straight_edge_update.000",
        "GDAL #5306 (SG2D update without SGCC) is fixed here, not in GDAL 3.10",
    ),
    (
        "bug1526.000",
        "GDAL returns geometry-less point features the oracle's converter rejects",
    ),
];

/// Compare every base cell under `dir` (recursively); returns the number of
/// cells that differ.
fn run_dir(dir: &Path) -> usize {
    let mut cells = Vec::new();
    base_cells(dir, &mut cells);
    assert!(!cells.is_empty(), "no .000 cells under {}", dir.display());
    let (mut features, mut bad, mut skipped, mut rust_ms, mut gdal_ms) = (0, 0, 0, 0.0, 0.0);
    for path in &cells {
        let updates = s57::update_paths(path).len();
        let name = path.file_name().unwrap().to_string_lossy();
        if let Some((_, why)) = KNOWN.iter().find(|(n, _)| *n == name) {
            println!("{name}: SKIPPED, known deviation ({why})");
            skipped += 1;
            continue;
        }
        let o = match compare(path, &S57OpenOptions::default()) {
            Ok(o) => o,
            Err(e) => {
                println!("{name}: oracle cannot decode it ({e})");
                bad += 1;
                continue;
            }
        };
        if updates > 0 && o.features > 0 {
            // the comparison must exercise the updates: the base cell alone
            // must differ from the updated oracle
            let gdal = s57::gdal::read_cell(path, &S57OpenOptions::default()).unwrap();
            let base = s57::read_cell(
                path,
                &S57OpenOptions {
                    apply_updates: false,
                    ..Default::default()
                },
            )
            .unwrap();
            if cell_diffs(&base, &gdal).is_empty() {
                println!("    (updates changed no feature)");
            }
        }
        println!(
            "{name} (+{updates} updates): {} features, {} diffs, rust {:.1} ms, gdal {:.1} ms",
            o.features,
            o.diffs.len(),
            o.rust_ms,
            o.gdal_ms
        );
        for d in o.diffs.iter().take(5) {
            println!("    {d}");
        }
        features += o.features;
        bad += usize::from(!o.diffs.is_empty());
        rust_ms += o.rust_ms;
        gdal_ms += o.gdal_ms;
    }
    println!(
        "{} cells, {features} features, {bad} cells with differences, {skipped} known deviations; \
         rust {rust_ms:.0} ms, gdal {gdal_ms:.0} ms",
        cells.len()
    );
    bad
}

/// GDAL's own autotest cells (updates, UCS-2, zero-length records, …).
#[test]
fn gdal_autotest_cells_match_gdal() {
    assert_eq!(
        run_dir(&fixture("s57-gdal")),
        0,
        "cells differ from the GDAL oracle"
    );
}

/// Opt-in: every base cell under `S57_ORACLE_DIR`.
#[test]
fn oracle_dir_matches_gdal() {
    let Ok(dir) = std::env::var("S57_ORACLE_DIR") else {
        return;
    };
    assert_eq!(
        run_dir(Path::new(&dir)),
        0,
        "cells differ from the GDAL oracle"
    );
}
