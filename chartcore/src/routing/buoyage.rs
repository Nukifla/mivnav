// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! Lateral and cardinal marks: which side of each one a boat belongs.
//!
//! `CATLAM` gives the hand of a lateral mark (1/2; preferred-channel marks,
//! 3/4, have none). Without it the hand comes from `COLOUR` and the IALA
//! region: red (3) is port in region A, green (4) in region B. The region
//! comes from the cell's own `M_NSYS`, else from the caller's default.

use crate::coords::WorldXy;
use crate::model::{AttrValue, Cell, Feature, Geometry};

/// The classes this module looks at: lateral marks, floating or rigid, plus
/// the lowercase inland-ENC variants.
const LATERAL_CLASSES: [&str; 4] = ["BOYLAT", "BCNLAT", "boylat", "bcnlat"];

/// IALA buoyage region — which colour means which hand when a mark's own
/// `CATLAM` is absent. See the module docs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IalaRegion {
    A,
    B,
}

/// Which hand a pure lateral mark marks.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LateralSide {
    Port,
    Starboard,
}

/// The IALA region this cell's `M_NSYS` meta-object declares (`MARSYS`: 1 = A,
/// 2 = B, anything else `None`). Most cells chart no `M_NSYS`; the caller then
/// falls back to a configured default.
pub fn resolve_region(cell: &Cell) -> Option<IalaRegion> {
    cell.features_of("M_NSYS")
        .find_map(|f| match f.attr("MARSYS").and_then(AttrValue::as_int) {
            Some(1) => Some(IalaRegion::A),
            Some(2) => Some(IalaRegion::B),
            _ => None,
        })
}

/// Which hand `f` marks, or `None` when it cannot be classified (no usable
/// `CATLAM`/`COLOUR`, or a `CATLAM` other than 1/2).
fn resolve_lateral_side(f: &Feature, region: IalaRegion) -> Option<LateralSide> {
    match f.attr("CATLAM").and_then(AttrValue::as_int) {
        Some(1) => return Some(LateralSide::Port),
        Some(2) => return Some(LateralSide::Starboard),
        _ => {}
    }
    let colour = f
        .attr("COLOUR")
        .and_then(AttrValue::as_int_list)
        .and_then(|l| l.into_iter().next())?;
    match (colour, region) {
        (3, IalaRegion::A) | (4, IalaRegion::B) => Some(LateralSide::Port),
        (4, IalaRegion::A) | (3, IalaRegion::B) => Some(LateralSide::Starboard),
        _ => None,
    }
}

/// Cardinal marks, floating or rigid (plus the inland-ENC lowercase
/// variants, same as [`LATERAL_CLASSES`]).
const CARDINAL_CLASSES: [&str; 4] = ["BOYCAR", "BCNCAR", "boycar", "bcncar"];

/// What one buoy/beacon asks of a passing route. A lateral mark charted only by
/// colour in a cell with no `M_NSYS` stays unresolved (`Red`/`Green`)
/// until query time supplies the configured region.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MarkKind {
    Lateral(LateralSide),
    Red,
    Green,
    /// The quadrant the safe water lies in: `CATCAM` 1..4 = N, E, S, W.
    Cardinal(CardinalQuadrant),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CardinalQuadrant {
    North,
    East,
    South,
    West,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct BuoyMark {
    pub at: WorldXy,
    pub kind: MarkKind,
}

impl BuoyMark {
    /// The mark's lateral side, if it is one, resolving a colour-only
    /// mark with `fallback` (`None` leaves it unresolved, so ignored).
    pub fn lateral_side(&self, fallback: Option<IalaRegion>) -> Option<LateralSide> {
        match (self.kind, fallback) {
            (MarkKind::Lateral(s), _) => Some(s),
            (MarkKind::Red, Some(IalaRegion::A)) | (MarkKind::Green, Some(IalaRegion::B)) => {
                Some(LateralSide::Port)
            }
            (MarkKind::Green, Some(IalaRegion::A)) | (MarkKind::Red, Some(IalaRegion::B)) => {
                Some(LateralSide::Starboard)
            }
            _ => None,
        }
    }
}

/// Every point-charted lateral and cardinal mark in `cell`. Lateral side
/// comes from `CATLAM`, else from `COLOUR` under the cell's own `M_NSYS`
/// region, else is left colour-only for the caller's fallback region.
pub fn buoy_marks(cell: &Cell) -> Vec<BuoyMark> {
    let region = resolve_region(cell);
    let mut out = Vec::new();
    for f in &cell.features {
        let a = f.acronym.as_str();
        let lateral = LATERAL_CLASSES.contains(&a);
        if !lateral && !CARDINAL_CLASSES.contains(&a) {
            continue;
        }
        let Some(Geometry::Point(p)) = &f.geometry else {
            continue;
        };
        let kind = if lateral {
            let resolved = match region {
                Some(r) => resolve_lateral_side(f, r),
                None => match f.attr("CATLAM").and_then(AttrValue::as_int) {
                    Some(1) => Some(LateralSide::Port),
                    Some(2) => Some(LateralSide::Starboard),
                    _ => None,
                },
            };
            match resolved {
                Some(s) => MarkKind::Lateral(s),
                None => match f
                    .attr("COLOUR")
                    .and_then(AttrValue::as_int_list)
                    .and_then(|l| l.into_iter().next())
                {
                    Some(3) => MarkKind::Red,
                    Some(4) => MarkKind::Green,
                    _ => continue,
                },
            }
        } else {
            match f.attr("CATCAM").and_then(AttrValue::as_int) {
                Some(1) => MarkKind::Cardinal(CardinalQuadrant::North),
                Some(2) => MarkKind::Cardinal(CardinalQuadrant::East),
                Some(3) => MarkKind::Cardinal(CardinalQuadrant::South),
                Some(4) => MarkKind::Cardinal(CardinalQuadrant::West),
                _ => continue,
            }
        };
        out.push(BuoyMark { at: *p, kind });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::coords::Extent;
    use crate::model::{Cell, CellMeta};

    fn feature(acronym: &str, x: i32, y: i32, attrs: &[(&str, AttrValue)]) -> Feature {
        let attributes = attrs
            .iter()
            .map(|(k, v)| ((*k).to_string(), v.clone()))
            .collect();
        Feature::new(
            0,
            acronym.to_string(),
            attributes,
            Some(Geometry::Point(WorldXy::new(x, y))),
        )
    }

    fn cell_with(features: Vec<Feature>) -> Cell {
        Cell {
            meta: CellMeta::default(),
            features,
            extent: Extent::invalid(),
        }
    }

    fn kinds(attrs: &[(&str, AttrValue)]) -> Vec<MarkKind> {
        let cell = cell_with(vec![feature("BOYLAT", 1000, 50, attrs)]);
        buoy_marks(&cell).iter().map(|m| m.kind).collect()
    }

    #[test]
    fn catlam_gives_the_hand() {
        for (code, side) in [(1, LateralSide::Port), (2, LateralSide::Starboard)] {
            let found = kinds(&[("CATLAM", AttrValue::Int(code))]);
            assert_eq!(found, [MarkKind::Lateral(side)]);
        }
    }

    #[test]
    fn colour_gives_the_hand_by_region_when_catlam_is_absent() {
        let red = ("COLOUR", AttrValue::StrList(vec!["3".into()]));
        assert_eq!(kinds(std::slice::from_ref(&red)), [MarkKind::Red]);
        let mark = BuoyMark {
            at: WorldXy::new(0, 0),
            kind: MarkKind::Red,
        };
        let side = |r| mark.lateral_side(r);
        assert_eq!(side(Some(IalaRegion::A)), Some(LateralSide::Port));
        assert_eq!(side(Some(IalaRegion::B)), Some(LateralSide::Starboard));
        assert_eq!(side(None), None);

        // The chart's own region settles it.
        let system = feature("M_NSYS", 0, 0, &[("MARSYS", AttrValue::Int(2))]);
        let cell = cell_with(vec![system, feature("BOYLAT", 0, 0, &[red])]);
        let found = buoy_marks(&cell);
        assert_eq!(found[0].kind, MarkKind::Lateral(LateralSide::Starboard));
    }

    #[test]
    fn a_mark_that_says_no_side_is_skipped() {
        assert!(kinds(&[]).is_empty());
        // A preferred-channel mark: either side is allowed.
        assert!(kinds(&[("CATLAM", AttrValue::Int(3))]).is_empty());
    }

    #[test]
    fn resolve_region_reads_marsys() {
        let cell_a = cell_with(vec![feature(
            "M_NSYS",
            0,
            0,
            &[("MARSYS", AttrValue::Int(1))],
        )]);
        assert_eq!(resolve_region(&cell_a), Some(IalaRegion::A));

        let cell_b = cell_with(vec![feature(
            "M_NSYS",
            0,
            0,
            &[("MARSYS", AttrValue::Int(2))],
        )]);
        assert_eq!(resolve_region(&cell_b), Some(IalaRegion::B));

        let cell_none = cell_with(vec![]);
        assert_eq!(resolve_region(&cell_none), None);
    }
}
