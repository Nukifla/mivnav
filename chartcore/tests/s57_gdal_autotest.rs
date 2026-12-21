// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! The pure-Rust S-57 reader against the expectations of GDAL's own
//! autotest suite (`autotest/ogr/ogr_s57.py`), on its small edge-case
//! cells (`tests/fixtures/s57-gdal/`, see `SOURCE.txt` there).

use std::path::{Path, PathBuf};

use chartcore::coords::{worldx_to_lon_no_clip, worldy_to_lat};
use chartcore::model::{AttrValue, Cell, Geometry};
use chartcore::s57::{self, read_cell, S57OpenOptions};

fn cell(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures/s57-gdal")
        .join(name)
}

fn read(path: &Path, apply_updates: bool) -> Cell {
    read_cell(
        path,
        &S57OpenOptions {
            apply_updates,
            ..Default::default()
        },
    )
    .unwrap_or_else(|e| panic!("{}: {e}", path.display()))
}

/// The single line of the first `acronym` feature, as (lon, lat).
fn line(cell: &Cell, acronym: &str) -> Vec<(f64, f64)> {
    let f = cell
        .features
        .iter()
        .find(|f| f.acronym == acronym)
        .expect("feature");
    let Some(Geometry::Lines(lines)) = &f.geometry else {
        panic!("{acronym}: not a line");
    };
    assert_eq!(lines.len(), 1);
    lines[0]
        .iter()
        .map(|p| (worldx_to_lon_no_clip(p.x), worldy_to_lat(p.y)))
        .collect()
}

fn assert_line(got: &[(f64, f64)], want: &[(f64, f64)]) {
    assert_eq!(got.len(), want.len(), "{got:?}");
    for (g, w) in got.iter().zip(want) {
        // world coordinates quantize to ~7e-7°
        assert!(
            (g.0 - w.0).abs() < 2e-6 && (g.1 - w.1).abs() < 2e-6,
            "{got:?} vs {want:?}"
        );
    }
}

const UPDATED_COALNE: [(f64, f64); 4] = [(1.0, 50.0), (1.03, 50.02), (1.07, 50.02), (1.1, 50.0)];

/// GDAL issue #5306: an update that rewrites an edge's coordinates with
/// SG2D but no SGCC must still replace them (fixed in GDAL after 3.10, so
/// the GDAL 3.10 oracle gets this one wrong).
#[test]
fn edge_update_without_sgcc() {
    let path = cell("fake_s57_straight_edge_update.000");
    assert_eq!(s57::update_paths(&path).len(), 1);
    assert_line(&line(&read(&path, true), "COALNE"), &UPDATED_COALNE);
    assert_line(
        &line(&read(&path, false), "COALNE"),
        &[(1.0, 50.0), (1.1, 50.0)],
    );
}

#[test]
fn edge_update_with_sgcc() {
    let path = cell("fake_s57_straight_edge_update_sgcc.000");
    assert_line(&line(&read(&path, true), "COALNE"), &UPDATED_COALNE);
}

/// GDAL #2498: the update file's DSID carries the edition/update number.
#[test]
fn update_dsid() {
    let c = read(&cell("fake_s57_update_dsid.000"), true);
    assert_eq!((c.meta.edition, c.meta.update), (0, 1));
    let base = read(&cell("fake_s57_update_dsid.000"), false);
    assert_eq!(base.meta.update, 0);
}

/// GDAL #1526: national attributes in UCS-2 (DSSI NALL = 2).
#[test]
fn national_attributes_ucs2() {
    let c = read(&cell("bug1526.000"), true);
    let f = c
        .features
        .iter()
        .find(|f| f.acronym == "FOGSIG")
        .expect("FOGSIG");
    assert_eq!(
        f.attributes.get("INFORM"),
        Some(&AttrValue::Str(
            "During South winds nautophone is not always heard in S direction from lighthouse"
                .into()
        ))
    );
    let Some(AttrValue::Str(ninfom)) = f.attributes.get("NINFOM") else {
        panic!("NINFOM: {:?}", f.attributes.get("NINFOM"));
    };
    assert!(ninfom.starts_with("Пiд час пiвденних вiтрiв"), "{ninfom}");
}

/// GDAL #2147: a line feature over disconnected edges is a multiline.
#[test]
fn multilinestring() {
    let c = read(&cell("bug2147_3R7D0889.000"), true);
    let f = c
        .features
        .iter()
        .find(|f| f.acronym == "ROADWY")
        .expect("ROADWY");
    let Some(Geometry::Lines(lines)) = &f.geometry else {
        panic!("not lines");
    };
    let lens: Vec<usize> = lines.iter().map(Vec::len).collect();
    assert_eq!(lens, [21, 3, 12, 6, 11, 5, 3, 4]);
    let first = (
        worldx_to_lon_no_clip(lines[0][0].x),
        worldy_to_lat(lines[0][0].y),
    );
    assert!((first.0 - 22.5659615).abs() < 2e-6 && (first.1 - 44.5541942).abs() < 2e-6);
}

/// ISO 8211 Annex C.1.5.1 zero-length records.
#[test]
fn zero_length_record_variant() {
    let c = read(&cell("fake_s57_variant_C151.000"), true);
    assert!(c.features.is_empty());
}
