// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! Paints the coloured shapes: buoys, beacons, topmarks, lights.
//!
//! Such a drawing (`scripts/draw_icons.py`) has no colours of its own, only
//! classes: what a path is (`area`, `stripe`, `edge`, `stem`, `waterline`)
//! and which section it belongs to (`uniform`, or `horizontal-0-2` for the
//! first of two horizontal bands). [`recolor_variant_with`] writes one
//! stylesheet for the wanted colours and lets `usvg` bake it in. See
//! docs/architecture/s52-icon-recolor.md.

use std::collections::BTreeSet;
use std::fmt;
use std::fmt::Write as _;

use super::{palette, roles, ColourMode};

/// The section every coloured shape has: all of it, one colour.
const WHOLE: &str = "uniform";

#[derive(Debug)]
pub enum RecolorError {
    /// Fixed art: it has no section to paint (see [`super::catalog::is_parametric`]).
    NotParametric,
    /// The drawing has no such split of this pattern.
    UnknownVariant {
        pattern: Option<String>,
        sections: usize,
    },
    Xml(String),
    Svg(String),
}

impl fmt::Display for RecolorError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            RecolorError::NotParametric => write!(f, "this symbol has fixed colours"),
            RecolorError::UnknownVariant { pattern, sections } => write!(
                f,
                "this symbol has no {} split into {sections}",
                pattern.as_deref().unwrap_or(WHOLE)
            ),
            RecolorError::Xml(m) => write!(f, "SVG XML parse error: {m}"),
            RecolorError::Svg(m) => write!(f, "usvg parse error: {m}"),
        }
    }
}

impl std::error::Error for RecolorError {}

/// Every section named in the drawing, as `(pattern, how many sections)`;
/// `(None, 1)` stands for [`WHOLE`].
fn sections(svg: &str) -> Result<BTreeSet<(Option<&'static str>, usize)>, RecolorError> {
    let doc = roxmltree::Document::parse(svg).map_err(|e| RecolorError::Xml(e.to_string()))?;
    let words = doc
        .descendants()
        .filter_map(|n| n.attribute("class"))
        .flat_map(str::split_whitespace);
    Ok(words
        .filter_map(|word| {
            if word == WHOLE {
                return Some((None, 1));
            }
            let mut parts = word.split('-');
            let name = parts.next()?;
            let pattern = palette::PATTERNS.iter().find(|p| p.name == name)?.name;
            let count = parts.nth(1)?.parse().ok()?;
            Some((Some(pattern), count))
        })
        .collect())
}

/// Can this drawing be painted at all?
pub fn is_paintable(svg: &str) -> bool {
    sections(svg).is_ok_and(|s| s.contains(&(None, 1)))
}

/// The pattern splits this drawing has, for [`super::pack`]'s enumeration.
pub fn splits(svg: &str) -> Result<Vec<(Option<&'static str>, usize)>, RecolorError> {
    Ok(sections(svg)?.into_iter().collect())
}

/// The look of every part before any section is coloured.
fn base_sheet(ink: &str, paper: &str) -> String {
    format!(
        ".area{{fill:none;stroke:none}}\
         .stripe{{fill:none;stroke:{ink};stroke-width:0.45}}\
         .edge{{fill:none;stroke:{ink};stroke-width:0.4;stroke-linejoin:round}}\
         .stem{{fill:none;stroke:{ink};stroke-width:0.55}}\
         .waterline{{fill:{paper};stroke:{ink};stroke-width:0.55}}"
    )
}

/// The hex to paint `word` with, or its role sentinel. An S-57 object colour
/// wins over a light colour of the same name (docs/architecture/icon-role-sentinels.md).
fn paint(word: &str, mode: ColourMode) -> Option<&'static str> {
    let object = palette::colour_hex(word);
    match mode {
        ColourMode::Day => object.or_else(|| palette::light_colour_hex(word)),
        ColourMode::Roles if object.is_some() => roles::object_colour(word),
        ColourMode::Roles => {
            palette::light_colour_hex(word).and_then(|_| roles::light_colour(word))
        }
    }
}

/// [`recolor_variant_with`] in the day colours.
pub fn recolor_variant(
    svg: &str,
    pattern: Option<&str>,
    colours: &[Option<&str>],
) -> Result<String, RecolorError> {
    recolor_variant_with(svg, pattern, colours, ColourMode::Day)
}

/// Paint a coloured shape: one colour per section of `pattern` (`None` = the
/// whole shape), `None` for a section that stays see-through. In
/// [`ColourMode::Roles`] every colour is written as its [`roles`] sentinel.
pub fn recolor_variant_with(
    svg: &str,
    pattern: Option<&str>,
    colours: &[Option<&str>],
    mode: ColourMode,
) -> Result<String, RecolorError> {
    let available = sections(svg)?;
    if !available.contains(&(None, 1)) {
        return Err(RecolorError::NotParametric);
    }
    let count = colours.len();
    let known = available
        .iter()
        .any(|(p, n)| p.as_deref() == pattern && *n == count);
    if !known {
        return Err(RecolorError::UnknownVariant {
            pattern: pattern.map(str::to_string),
            sections: count,
        });
    }

    let (ink, paper) = match mode {
        ColourMode::Day => (roles::DAY_INK, roles::DAY_PAPER),
        ColourMode::Roles => (roles::INK, roles::PAPER),
    };
    let mut sheet = base_sheet(ink, paper);
    for (i, word) in colours.iter().enumerate() {
        let Some(hex) = word.and_then(|w| paint(w, mode)) else {
            continue;
        };
        let section = match pattern {
            Some(p) => format!("{p}-{i}-{count}"),
            None => WHOLE.to_string(),
        };
        let _ = write!(
            sheet,
            ".area.{section}{{fill:{hex}}}.stripe.{section}{{stroke:{hex};stroke-width:1.1}}"
        );
    }
    bake(svg, sheet)
}

fn bake(svg: &str, sheet: String) -> Result<String, RecolorError> {
    let opt = usvg::Options {
        style_sheet: Some(sheet),
        ..usvg::Options::default()
    };
    let tree = usvg::Tree::from_str(svg, &opt).map_err(|e| RecolorError::Svg(e.to_string()))?;
    Ok(tree.to_string(&usvg::WriteOptions::default()))
}

/// A drawing parsed with its uncoloured look, for measuring.
pub fn parse(svg: &str) -> Result<usvg::Tree, RecolorError> {
    let opt = usvg::Options {
        style_sheet: Some(base_sheet(roles::DAY_INK, roles::DAY_PAPER)),
        ..usvg::Options::default()
    };
    usvg::Tree::from_str(svg, &opt).map_err(|e| RecolorError::Svg(e.to_string()))
}

/// Fixed art, and anything already painted, as a plain self-contained SVG.
pub fn normalize(svg: &str) -> Result<String, RecolorError> {
    bake(svg, base_sheet(roles::DAY_INK, roles::DAY_PAPER))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::icons::catalog;

    fn load(name: &str) -> String {
        catalog::load_icon(name).unwrap()
    }

    /// Every shape `derive::aton` and `derive::lights` address by colour.
    const COLOURED: &[&str] = &[
        "2_cones_base_together",
        "2_cones_down",
        "2_cones_point_together",
        "2_cones_up",
        "2_spheres",
        "barrel",
        "cairn",
        "can",
        "circle",
        "cone_point_down",
        "cone_point_up",
        "conical",
        "cross",
        "cylinder",
        "flag",
        "floodlight",
        "lattice",
        "light",
        "light_float",
        "pile",
        "pillar",
        "rhombus",
        "spar",
        "sphere",
        "sphere_over_rhombus",
        "spherical",
        "square",
        "stake",
        "super-buoy",
        "tower",
        "triangle_point_down",
        "triangle_point_up",
        "x-shape",
    ];

    #[test]
    fn exactly_the_coloured_shapes_are_paintable() {
        let found: Vec<&str> = catalog::icon_names()
            .filter(|n| is_paintable(&load(n)))
            .collect();
        assert_eq!(found, COLOURED);
    }

    /// Every section of every split takes its colour: a drawing that names a
    /// split but misses a section would leave a hole in a real buoy.
    #[test]
    fn every_section_of_every_split_is_painted() {
        let words = ["red", "green", "yellow", "blue"];
        for name in COLOURED {
            let svg = load(name);
            for (pattern, count) in splits(&svg).unwrap() {
                let colours: Vec<_> = words[..count].iter().map(|w| Some(*w)).collect();
                let out = recolor_variant(&svg, pattern, &colours).unwrap();
                assert!(out.starts_with("<svg"), "{name}: {out}");
                for word in &words[..count] {
                    let hex = palette::colour_hex(word).unwrap();
                    assert!(
                        out.contains(hex),
                        "{name} {pattern:?}/{count}: {word} missing"
                    );
                }
            }
        }
    }

    /// The colour patterns IALA marks really use.
    #[test]
    fn the_shapes_have_the_splits_real_marks_need() {
        for (name, pattern, count) in [
            ("pillar", "horizontal", 2), // north/south cardinal
            ("pillar", "horizontal", 3), // east/west cardinal, isolated danger
            ("spar", "horizontal", 3),
            ("spherical", "vertical", 2), // safe water
            ("tower", "horizontal", 3),
            ("tower", "squared", 2),
            ("stake", "horizontal", 3),
            ("square", "border", 2),
        ] {
            assert!(
                splits(&load(name))
                    .unwrap()
                    .contains(&(Some(pattern), count)),
                "{name} has no {pattern}/{count}"
            );
        }
    }

    #[test]
    fn a_blank_colour_leaves_the_shape_see_through() {
        for name in ["sphere", "light_float"] {
            let out = recolor_variant(&load(name), None, &[None]).unwrap();
            for word in ["red", "green", "yellow"] {
                assert!(!out.contains(palette::colour_hex(word).unwrap()));
            }
            assert!(out.contains(roles::DAY_INK), "{name}: outline missing");
        }
    }

    #[test]
    fn a_split_the_drawing_lacks_is_reported() {
        let err = recolor_variant(&load("pillar"), Some("horizontal"), &[Some("red"); 5]);
        assert!(matches!(err, Err(RecolorError::UnknownVariant { .. })));
        let err = recolor_variant(&load("anchor"), None, &[Some("red")]);
        assert!(matches!(err, Err(RecolorError::NotParametric)));
    }
}
