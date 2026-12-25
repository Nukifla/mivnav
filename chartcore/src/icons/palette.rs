// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! The S-57 `COLOUR` and `COLPAT` lists (IHO S-57 Appendix A) with the day
//! colour each is drawn in. See docs/architecture/s52-palette-tables.md.

/// `COLOUR` id, name, day hex.
pub const OBJECT_COLOURS: &[(u32, &str, &str)] = &[
    (1, "white", "#ffffff"),
    (2, "black", "#000000"),
    (3, "red", "#ed1c24"),
    (4, "green", "#00a650"),
    (5, "blue", "#10508c"),
    (6, "yellow", "#fab20b"),
    (7, "grey", "#808080"),
    (8, "brown", "#A52A2A"),
    (9, "amber", "#FFBF00"),
    (10, "violet", "#EE82EE"),
    (11, "orange", "#F7A837"),
    (12, "magenta", "#ec008c"),
    (13, "pink", "#FFC0CB"),
];

/// Light colours, by word. A white light is drawn yellow, as on paper charts.
pub const LIGHT_COLOURS: &[(&str, &str)] = &[
    ("generic", "#800080"),
    ("white", "#fab20b"),
    ("red", "#ed1c24"),
    ("green", "#00a650"),
    ("blue", "#10508c"),
    ("yellow", "#fab20b"),
    ("orange", "#fa870b"),
    ("amber", "#FFBF00"),
];

/// Symbols whose colour word is a light's.
pub const LIGHTS: &[&str] = &["light", "floodlight"];

/// The chart magenta of the fixed symbols, and the one colour a `,RRGGBB`
/// suffix replaces — see docs/architecture/s52-palette-tables.md.
pub const WARNING_MAGENTA: &str = "#ec008c";

/// A `COLPAT` value the drawings have splits for.
pub struct Pattern {
    pub id: u32,
    pub name: &'static str,
}

/// 3 (diagonal) and 5 (stripes, direction unknown) have no drawing and fall
/// back to a single colour.
pub const PATTERNS: &[Pattern] = &[
    Pattern {
        id: 1,
        name: "horizontal",
    },
    Pattern {
        id: 2,
        name: "vertical",
    },
    Pattern {
        id: 4,
        name: "squared",
    },
    Pattern {
        id: 6,
        name: "border",
    },
];

pub fn pattern_name_for_id(id: u32) -> Option<&'static str> {
    PATTERNS.iter().find(|p| p.id == id).map(|p| p.name)
}

pub fn pattern_id_for_name(name: &str) -> Option<u32> {
    PATTERNS.iter().find(|p| p.name == name).map(|p| p.id)
}

pub fn colour_name_for_id(id: u32) -> Option<&'static str> {
    OBJECT_COLOURS.iter().find(|c| c.0 == id).map(|c| c.1)
}

pub fn colour_hex(name: &str) -> Option<&'static str> {
    OBJECT_COLOURS.iter().find(|c| c.1 == name).map(|c| c.2)
}

pub fn light_colour_hex(name: &str) -> Option<&'static str> {
    LIGHT_COLOURS.iter().find(|c| c.0 == name).map(|c| c.1)
}
