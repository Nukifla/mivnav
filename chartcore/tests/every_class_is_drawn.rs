// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! No chart object may go missing without a word: every class of the S-57
//! catalogue, in every shape it can have, is drawn by `derive::objects`,
//! drawn by another module, or left out here by name with a reason. The
//! other half, that the map really has a layer for each of these, is
//! `frontend/src/core/style/everyClassIsDrawn.test.ts`.

use std::collections::BTreeMap;

use chartcore::coords::{Extent, WorldXy};
use chartcore::derive;
use chartcore::model::{AttrValue, Cell, CellMeta, Feature, Geometry, Polygon};

const CATALOGUE: &str = include_str!("../src/osenc/s57objectclasses.csv");

/// Drawn by their own layer, not by `derive::objects`.
const OWN_LAYER: &str = include_str!("fixtures/classes-with-own-layer.txt");

/// Not drawn, on purpose.
const LEFT_OUT: &[(&str, &str)] = &[
    (
        "LNDRGN",
        "a name for a stretch of land; the basemap names it",
    ),
    ("LG_SDM", "inland rule text, no drawing in the reference"),
    ("LG_VSP", "inland rule text, no drawing in the reference"),
    ("RTPLPT", "a node for route planning software"),
    (
        "WTWARE",
        "an inland waterway's whole surface, already drawn as water",
    ),
    ("WTWPRF", "an inland cross-section, not a place"),
];

fn own_layer() -> Vec<&'static str> {
    OWN_LAYER
        .lines()
        .filter(|l| !l.starts_with('#') && !l.is_empty())
        .collect()
}

fn feature(class: &str, shape: &str, attrs: &[(&str, AttrValue)]) -> Feature {
    let ring: Vec<WorldXy> = [(0, 0), (900, 0), (900, 900), (0, 900), (0, 0)]
        .iter()
        .map(|&(x, y)| WorldXy::new(x, y))
        .collect();
    let geometry = match shape {
        "Point" => Geometry::Point(WorldXy::new(0, 0)),
        "Line" => Geometry::Lines(vec![vec![WorldXy::new(0, 0), WorldXy::new(900, 0)]]),
        "Area" => Geometry::Areas(vec![Polygon {
            outer: ring,
            holes: vec![],
        }]),
        other => panic!("unknown shape {other}"),
    };
    let attrs: BTreeMap<String, AttrValue> = attrs
        .iter()
        .map(|(k, v)| (k.to_string(), v.clone()))
        .collect();
    Feature::new(0, class.into(), attrs, Some(geometry))
}

fn derived(f: Feature) -> Feature {
    let mut cell = Cell {
        meta: CellMeta::default(),
        extent: Extent::invalid(),
        features: vec![f],
    };
    derive::apply(&mut cell);
    cell.features.remove(0)
}

fn text(f: &Feature, key: &str) -> Option<String> {
    f.attr(key).and_then(AttrValue::as_str).map(str::to_string)
}

/// (class, shapes) of every real object; `M_`/`C_`/`$` are about the data.
fn catalogue() -> Vec<(String, Vec<String>)> {
    CATALOGUE
        .lines()
        .filter_map(|l| {
            let code: u32 = l.split(',').next()?.parse().ok()?;
            let class = l.split("\",").nth(1)?.split(',').next()?.to_string();
            let shapes: Vec<String> = l
                .rsplit(',')
                .next()?
                .split(';')
                .filter(|s| ["Point", "Line", "Area"].contains(s))
                .map(str::to_string)
                .collect();
            let about_data = class.to_uppercase().starts_with("M_")
                || class.starts_with(['C', '$']) && class[1..].starts_with('_');
            (code < 18_100 && !about_data && !shapes.is_empty()).then_some((class, shapes))
        })
        .collect()
}

/// Every class in every shape, with no attribute at all, as the tiles carry
/// it: `class shape layer key=value…`. The map's test reads this file.
#[test]
fn every_class_is_drawn_or_left_out_by_name() {
    let own = own_layer();
    let all = catalogue();
    assert!(all.len() > 150, "read only {} classes", all.len());
    let mut missing = Vec::new();
    let mut bare = String::new();
    for (class, shapes) in &all {
        let name = class.to_uppercase();
        if name != *class && all.iter().any(|(c, _)| *c == name) {
            continue; // an inland copy, see below
        }
        if LEFT_OUT.iter().any(|(c, _)| *c == name) {
            continue;
        }
        for shape in shapes {
            let f = derived(feature(class, shape, &[]));
            let shared = f.attr("cls").is_some();
            if !shared && !own.contains(&name.as_str()) {
                missing.push(format!("{class} {shape}"));
            }
            let layer = if shared {
                derive::objects::LAYER
            } else {
                &name
            };
            let facts: Vec<String> = f
                .attributes
                .iter()
                .map(|(k, v)| match v {
                    AttrValue::Str(v) => format!("{k}={v:?}"),
                    AttrValue::Int(v) => format!("{k}={v}"),
                    AttrValue::Float(v) => format!("{k}={v}"),
                    AttrValue::Bool(v) => format!("{k}={v}"),
                    other => panic!("{class}: {k} is a list: {other:?}"),
                })
                .collect();
            bare += &format!("{name}\t{shape}\t{layer}\t{}\n", facts.join("\t"));
        }
    }
    assert!(missing.is_empty(), "never drawn: {missing:?}");
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/tests/fixtures/bare-objects.tsv"
    );
    if std::env::var_os("UPDATE_FIXTURES").is_some() {
        std::fs::write(path, &bare).unwrap();
    }
    assert!(
        std::fs::read_to_string(path).unwrap_or_default() == bare,
        "the rules changed: run this test with UPDATE_FIXTURES=1, then `just test-frontend`"
    );
}

#[test]
fn nothing_is_left_out_in_vain() {
    let classes: Vec<String> = catalogue()
        .into_iter()
        .map(|(c, _)| c.to_uppercase())
        .collect();
    for (class, _) in LEFT_OUT {
        assert!(
            classes.iter().any(|c| c == class),
            "{class} is no chart class"
        );
    }
}

#[test]
fn labels_say_what_a_sailor_needs() {
    let s = |v: &str| AttrValue::Str(v.into());
    for (class, shape, attrs, label) in [
        (
            "RTPBCN",
            "Point",
            vec![("CATRTB", AttrValue::Int(2)), ("SIGGRP", s("(K)"))],
            "Racon (K)",
        ),
        (
            "NAVLNE",
            "Line",
            vec![("ORIENT", AttrValue::Float(7.0))],
            "007°",
        ),
        (
            "RECTRC",
            "Line",
            vec![
                ("ORIENT", AttrValue::Float(212.5)),
                ("DRVAL1", AttrValue::Float(4.5)),
            ],
            "213° 4.5 m",
        ),
        (
            "DWRTPT",
            "Area",
            vec![("DRVAL1", AttrValue::Float(22.0))],
            "DW 22 m",
        ),
        (
            "CURENT",
            "Point",
            vec![
                ("ORIENT", AttrValue::Float(90.0)),
                ("CURVEL", AttrValue::Float(1.5)),
            ],
            "1.5 kn",
        ),
        (
            "MAGVAR",
            "Point",
            vec![("VALMAG", AttrValue::Float(-2.5))],
            "2.5°W",
        ),
        (
            "SWPARE",
            "Area",
            vec![("DRVAL1", AttrValue::Float(12.0))],
            "12 m",
        ),
    ] {
        assert_eq!(
            text(&derived(feature(class, shape, &attrs)), "txt").as_deref(),
            Some(label),
            "{class}"
        );
    }
}

#[test]
fn a_short_berth_number_goes_in_the_ring_and_a_name_beside_it() {
    let berth = |name: &str| {
        derived(feature(
            "BERTHS",
            "Point",
            &[("OBJNAM", AttrValue::Str(name.into()))],
        ))
    };
    assert_eq!(text(&berth("12A"), "txt_in").as_deref(), Some("12A"));
    assert_eq!(
        text(&berth("North quay"), "txt").as_deref(),
        Some("North quay")
    );
}

/// The test line runs east. Its arrow must point where `ORIENT` says, not
/// where the surveyor started drawing.
#[test]
fn a_track_arrow_follows_the_charted_direction() {
    let flipped = |orient: f64| {
        let attrs = [
            ("ORIENT", AttrValue::Float(orient)),
            ("TRAFIC", AttrValue::Int(3)),
        ];
        derived(feature("RECTRC", "Line", &attrs))
            .attr("flip")
            .is_some()
    };
    assert!(!flipped(80.0));
    assert!(flipped(260.0));
}

#[test]
fn a_virtual_mark_carries_its_topmark() {
    let f = derived(feature(
        "NEWOBJ",
        "Point",
        &[(
            "CLSNAM",
            AttrValue::Str("Virtual AtoN, North Cardinal".into()),
        )],
    ));
    assert_eq!(text(&f, "sym").as_deref(), Some("virtual-aton"));
    let top = text(&f, "sym_top").unwrap();
    assert_eq!(top, "2_cones_up/black");
    for kind in [
        "east",
        "south",
        "west",
        "isolated danger",
        "safe water",
        "special",
        "wreck",
        "port",
        "starboard",
    ] {
        let class = AttrValue::Str(format!("Virtual AtoN, {kind}"));
        let f = derived(feature("NEWOBJ", "Point", &[("CLSNAM", class)]));
        let key = text(&f, "sym_top").unwrap_or_else(|| panic!("{kind}"));
        chartcore::icons::resolve(&key).unwrap_or_else(|e| panic!("{key}: {e}"));
    }
}

/// An inland chart's `boylat` is a `BOYLAT`.
#[test]
fn inland_copies_are_drawn_like_the_sea_classes() {
    let f = derived(feature("boylat", "Point", &[("BOYSHP", AttrValue::Int(1))]));
    assert_eq!(f.acronym, "BOYLAT");
    assert!(f.attr("sym_s").is_some());
}

/// Cut where the sheet ends: three sides on the limit, one a real border.
#[test]
fn an_area_draws_no_border_along_the_sheets_own_edge() {
    let area = |class: &str, x1: i32, attrs: &[(&str, AttrValue)]| {
        let ring = [(0, 0), (x1, 0), (x1, 90_000), (0, 90_000), (0, 0)];
        let mut f = feature(class, "Area", attrs);
        let outer = ring.iter().map(|&(x, y)| WorldXy::new(x, y)).collect();
        f.geometry = Some(Geometry::Areas(vec![Polygon {
            outer,
            holes: vec![],
        }]));
        f.extent = f.geometry.as_ref().unwrap().extent();
        f
    };
    let mut cell = Cell {
        meta: CellMeta::default(),
        extent: Extent::invalid(),
        features: vec![
            area("M_COVR", 90_000, &[("CATCOV", AttrValue::Int(1))]),
            area("ADMARE", 40_000, &[]),
        ],
    };
    derive::apply(&mut cell);
    assert!(cell.features[1].attr("bcol").is_none());
    let outline = &cell.features[2];
    assert_eq!(text(outline, "cls").as_deref(), Some("ADMARE"));
    assert_eq!(outline.acronym, "CHTOBJ", "no second object for routing");
    let Some(Geometry::Lines(lines)) = &outline.geometry else {
        panic!("no outline");
    };
    let side = vec![WorldXy::new(40_000, 0), WorldXy::new(40_000, 90_000)];
    assert_eq!(lines, &vec![side]);
}

/// A light with a fog signal still shows where it stands.
#[test]
fn equipment_does_not_hide_a_lights_star() {
    let mut cell = Cell {
        meta: CellMeta::default(),
        extent: Extent::invalid(),
        features: vec![
            feature("FOGSIG", "Point", &[]),
            feature("LIGHTS", "Point", &[]),
        ],
    };
    derive::apply(&mut cell);
    assert!(cell.features[1].attr("sym_star").is_some());
}
