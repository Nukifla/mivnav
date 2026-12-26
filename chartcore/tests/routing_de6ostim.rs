// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! The hazard union `/routing/verify` checks against, on a real chart cell:
//! decode → derive → `build_hazard_index`, against
//! `backend/data/fnc/DE6OSTIM.S57` (a small CC0 freenauticalchart.net cell, see
//! that directory's `SOURCE.txt`). Despite the extension it is plain OSENC and
//! needs no GDAL. The fine search's tests on this cell are in
//! `routing_artifact_de6ostim.rs`.

use std::path::PathBuf;
use std::sync::OnceLock;

use chartcore::model::Cell;
use chartcore::osenc;
use chartcore::routing::{build_hazard_index, hazard_contains};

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

#[test]
fn land_is_a_real_hazard_on_the_real_cell() {
    let idx = build_hazard_index(cell(), 0.0, 30.0, 0.0).expect("the cell charts real land");
    assert!(idx.extent.valid);
}

/// A charted breakwater blocks: the centre of the first of this cell's 9
/// `SLCONS` features is inside the union at a permissive safety depth (`SLCONS`
/// blocks at any depth, see `STRUCTURAL_HAZARD_CLASSES`).
#[test]
fn a_real_charted_breakwater_is_a_hazard_on_the_real_cell() {
    let slcons = cell()
        .features_of("SLCONS")
        .next()
        .expect("DE6OSTIM charts real SLCONS features");
    let centre = chartcore::coords::WorldXy::new(
        (slcons.extent.xmin + slcons.extent.xmax) / 2,
        (slcons.extent.ymin + slcons.extent.ymax) / 2,
    );
    let idx = build_hazard_index(cell(), -100.0, 30.0, 0.0).expect("real hazards on this cell");
    assert!(hazard_contains(&idx, centre));
}
