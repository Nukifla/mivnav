// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! The S-57 `COLOUR` and `COLPAT` lists (IHO S-57 Appendix A) with the day
//! colour each is drawn in. The hexes are mivnav's own or CSS named colours.

/// `COLOUR` id, name, day hex.
pub const OBJECT_COLOURS: &[(u32, &str, &str)] = &[
    (1, "white", "#ffffff"),
    (2, "black", "#000000"),
    (3, "red", "#d92b2b"),
    (4, "green", "#128a45"),
    (5, "blue", "#1f5fa8"),
    (6, "yellow", "#f2c21a"),
    (7, "grey", "#808080"),
    (8, "brown", "#A52A2A"),
    (9, "amber", "#FFBF00"),
    (10, "violet", "#EE82EE"),
    (11, "orange", "#ef8a24"),
    (12, "magenta", "#cf2a8f"),
    (13, "pink", "#FFC0CB"),
];

/// Light colours, by word. A white light is drawn yellow, as on paper charts.
pub const LIGHT_COLOURS: &[(&str, &str)] = &[
    ("generic", "#800080"),
    ("white", "#f2c21a"),
    ("red", "#d92b2b"),
    ("green", "#128a45"),
    ("blue", "#1f5fa8"),
    ("yellow", "#f2c21a"),
    ("orange", "#ef8a24"),
    ("amber", "#FFBF00"),
];

/// Symbols whose colour word is a light's.
pub const LIGHTS: &[&str] = &["light", "floodlight"];

/// The chart magenta of the fixed symbols, and the one colour a `,RRGGBB`
/// suffix replaces.
pub const WARNING_MAGENTA: &str = "#cf2a8f";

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
