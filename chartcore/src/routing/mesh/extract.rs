// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! Decoded chart cells → tagged polygons and marks: what the chart says,
//! with no boat in it.
//!
//! The rules follow `routing::artifact::constraints::build_one_cell`, which
//! answers "is this blocked" for one draft; here every feature instead
//! keeps the depth or clearance at which it would block. The final check
//! ([`super::check`]) uses that module itself, so a rule the two disagree on
//! costs a repair, not a wrong route. **Change one, look at the other, and
//! bump `store::MESH_VERSIONS`.** Not carried: the `CATZOC` allowance and the
//! lateral margin (both grow outlines per request).
//!
//! "Charted" ([`FLAG_CHARTED`]) means the chart says what is there: a depth,
//! land, a structure, or "unsurveyed". Lying inside a chart's coverage is not
//! enough — inland, charts cover ground they say nothing about, and a mesh
//! that took it for water once sailed across Jutland.
//!
//! Overlapping cells resolve as there: the finest chart wins, coarser ones
//! are clipped to what it does not cover.

use geo::buffer::{BufferStyle, LineCap, LineJoin};
use geo::{Buffer, Centroid, Intersects};
use rayon::prelude::*;

use super::index::Rings;
use super::squares::{self, Square};
use super::{
    Mark, DEPTH_ANY, DEPTH_NEVER, FLAG_ATBA, FLAG_CAUTION, FLAG_CHARTED, FLAG_OPENABLE,
    FLAG_RESTRICTED, FLAG_SURVEY, FLAG_TSS,
};
use crate::coords::WorldXy;
use crate::coverage::cell_coverage;
use crate::model::{AttrValue, Cell, Feature, Geometry};
use crate::routing::artifact::constraints::*;
use crate::routing::buoyage::{buoy_marks, CardinalQuadrant, LateralSide, MarkKind};
use crate::routing::hazards::{
    asks_for_caution, is_openable_bridge, radius_world_units, restricts_passage,
};
use crate::routing::preference::CATZOC_LOW_CONFIDENCE_MIN;

/// Soundings and dangers deeper than this block no sailing boat.
const DEEPEST_POINT_M: f64 = 15.0;
/// Half-width (metres) of the square a point hazard becomes, and of the
/// band a line becomes.
const POINT_HALF_M: f64 = 7.5;
const LINE_HALF_M: f64 = 1.0;

/// One polygon and what it does to a boat: blocks one needing `lo` metres or
/// more (`hi`: even the deep end is too shallow), or an air draft of `air`
/// or more; `flags` add up over everything covering a spot.
#[derive(Clone, Debug)]
pub struct Tagged<G> {
    pub shape: G,
    pub lo: f32,
    pub hi: f32,
    pub air: f32,
    pub flags: u16,
    /// Stands for a point (rock, sounding).
    pub point: bool,
}

/// A whole chart set, ready to be meshed. Independent of the decoded cells,
/// which can be dropped before [`super::build_mesh`].
#[derive(Default)]
pub struct MeshInput {
    pub(crate) polys: Vec<Tagged<Rings>>,
    pub(crate) marks: Vec<([i32; 2], Mark)>,
    /// Only this square of the world, to be [`squares::join`]ed to others.
    pub(crate) square: Option<Square>,
}

impl MeshInput {
    pub fn polygons(&self) -> usize {
        self.polys.len()
    }
}

/// Everything the mesh needs from `cells`.
pub fn extract(cells: &[&Cell]) -> MeshInput {
    extract_within(cells, None)
}

/// The same for one square of the world. `cells`: all that reach into it, in
/// an order that is the same for every square.
pub fn extract_square(cells: &[&Cell], square: Square) -> MeshInput {
    extract_within(cells, Some(square))
}

fn extract_within(cells: &[&Cell], square: Option<Square>) -> MeshInput {
    let within = square.map(squares::corners);
    let rank = |i: usize| {
        let s = cells[i].meta.compilation_scale;
        (if s == 0 { u32::MAX } else { s }, i)
    };
    let regions: Vec<Option<geo::MultiPolygon<f64>>> = cells
        .par_iter()
        .map(|c| cell_coverage(c).and_then(|cov| coverage_region(&cov)))
        .collect();
    let per_cell: Vec<(Vec<Tagged<Rings>>, Vec<([i32; 2], Mark)>)> = (0..cells.len())
        .into_par_iter()
        .map(|i| {
            let mut finer: Vec<usize> = (0..cells.len())
                .filter(|&j| {
                    rank(j) < rank(i)
                        && regions[j].is_some()
                        && cells[j].extent.intersects(&cells[i].extent)
                })
                .collect();
            finer.sort_by_key(|&j| rank(j));
            let finer: Vec<&geo::MultiPolygon<f64>> =
                finer.iter().filter_map(|&j| regions[j].as_ref()).collect();
            let hidden = |p: &geo::Point<f64>| finer.iter().any(|r| r.intersects(p));
            (cell_polygons(cells[i], &finer, &hidden, within), {
                buoy_marks(cells[i])
                    .iter()
                    .filter(|m| !hidden(&geo::Point::new(m.at.x as f64, m.at.y as f64)))
                    .map(|m| ([m.at.x, m.at.y], mark(m.kind)))
                    .filter(|(p, _)| square.is_none_or(|s| squares::square_of(*p) == s))
                    .collect()
            })
        })
        .collect();
    let mut out = MeshInput {
        square,
        ..MeshInput::default()
    };
    for (polys, marks) in per_cell {
        out.polys.extend(polys);
        out.marks.extend(marks);
    }
    out.marks.sort_unstable();
    out.marks.dedup();
    out
}

fn mark(kind: MarkKind) -> Mark {
    match kind {
        MarkKind::Lateral(LateralSide::Port) => Mark::Port,
        MarkKind::Lateral(LateralSide::Starboard) => Mark::Starboard,
        MarkKind::Red => Mark::Red,
        MarkKind::Green => Mark::Green,
        MarkKind::Cardinal(CardinalQuadrant::North) => Mark::North,
        MarkKind::Cardinal(CardinalQuadrant::East) => Mark::East,
        MarkKind::Cardinal(CardinalQuadrant::South) => Mark::South,
        MarkKind::Cardinal(CardinalQuadrant::West) => Mark::West,
    }
}

fn cell_polygons(
    cell: &Cell,
    finer: &[&geo::MultiPolygon<f64>],
    hidden: &dyn Fn(&geo::Point<f64>) -> bool,
    within: Option<[[i32; 2]; 2]>,
) -> Vec<Tagged<Rings>> {
    let mut out = Vec::new();
    for t in tagged_features(cell) {
        if t.point {
            // Whole or not at all: clipping thousands of tiny squares buys nothing.
            if t.shape.centroid().is_some_and(|c| !hidden(&c)) {
                let mut pieces = vec![t.shape.clone()];
                if let Some(square) = within {
                    squares::clip(&mut pieces, square);
                }
                for p in &pieces {
                    push_rings(&t, p, &mut out);
                }
            }
            continue;
        }
        let mut pieces = vec![t.shape.clone()];
        if let Some(square) = within {
            squares::clip(&mut pieces, square);
        }
        clip_polys(&mut pieces, finer);
        for p in &pieces {
            push_rings(&t, p, &mut out);
        }
    }
    out
}

/// Round to the integer chart grid, dropping what collapses.
fn push_rings(
    tag: &Tagged<geo::Polygon<f64>>,
    p: &geo::Polygon<f64>,
    out: &mut Vec<Tagged<Rings>>,
) {
    let ring = |r: &geo::LineString<f64>| {
        let mut v: Vec<[i32; 2]> =
            r.0.iter()
                .map(|c| [c.x.round() as i32, c.y.round() as i32])
                .collect();
        v.dedup();
        if v.len() > 1 && v[0] == v[v.len() - 1] {
            v.pop();
        }
        v
    };
    let shape: Rings = std::iter::once(p.exterior())
        .chain(p.interiors())
        .map(ring)
        .filter(|r| r.len() > 2)
        .collect();
    if !shape.is_empty() {
        out.push(Tagged {
            shape,
            lo: tag.lo,
            hi: tag.hi,
            air: tag.air,
            flags: tag.flags,
            point: tag.point,
        });
    }
}

fn square(p: WorldXy, r: f64) -> geo::Polygon<f64> {
    let (x, y) = (p.x as f64, p.y as f64);
    geo::Rect::new((x - r, y - r), (x + r, y + r)).to_polygon()
}

/// The feature's outline; `true` when it stands for points.
fn outline(f: &Feature, out: &mut Vec<geo::Polygon<f64>>) -> bool {
    let c = feature_centre(f);
    match &f.geometry {
        Some(Geometry::Areas(_)) => {
            push_geometry(f, 0.0, out);
            false
        }
        Some(Geometry::Point(p)) => {
            out.push(square(*p, radius_world_units(c, POINT_HALF_M)));
            true
        }
        Some(Geometry::MultiPoint(ps)) => {
            let r = radius_world_units(c, POINT_HALF_M);
            out.extend(ps.iter().map(|p| square(p.pos, r)));
            true
        }
        Some(Geometry::Lines(lines)) => {
            let style = BufferStyle::new(radius_world_units(c, LINE_HALF_M))
                .line_join(LineJoin::Bevel)
                .line_cap(LineCap::Square);
            for l in lines.iter().filter(|l| l.len() > 1) {
                let pts: Vec<(f64, f64)> = l.iter().map(|p| (p.x as f64, p.y as f64)).collect();
                out.extend(
                    geo::LineString::from(pts)
                        .buffer_with_style(style.clone())
                        .0,
                );
            }
            false
        }
        None => false,
    }
}

/// Does the mesh take anything from this cell?
pub(super) fn says_something(cell: &Cell) -> bool {
    !tagged_features(cell).is_empty()
}

fn tagged_features(cell: &Cell) -> Vec<Tagged<geo::Polygon<f64>>> {
    const NEVER: f32 = DEPTH_NEVER;
    const ANY: f32 = DEPTH_ANY;
    let out = std::cell::RefCell::new(Vec::new());
    let add = |f: &Feature, lo: f32, hi: f32, air: f32, flags: u16| {
        let mut shapes = Vec::new();
        let point = outline(f, &mut shapes);
        out.borrow_mut()
            .extend(shapes.into_iter().map(|shape| Tagged {
                shape,
                lo,
                hi,
                air,
                flags,
                point,
            }));
    };
    let num = |f: &Feature, k: &str| f.attr(k).and_then(AttrValue::as_float);
    for f in &cell.features {
        let class = f.acronym.as_str();
        let area = matches!(f.geometry, Some(Geometry::Areas(_)));
        match class {
            "LNDARE" => add(f, NEVER, NEVER, ANY, FLAG_CHARTED),
            "SLCONS" if slcons_blocks(f) => add(f, NEVER, NEVER, ANY, FLAG_CHARTED),
            _ if STRUCTURE_BLOCK_CLASSES.contains(&class) => {
                add(f, NEVER, NEVER, ANY, FLAG_CHARTED)
            }
            "UNSARE" if area => add(f, ANY, ANY, ANY, FLAG_CHARTED | FLAG_SURVEY),
            "M_QUAL" if area => {
                let zoc = f.attr("CATZOC").and_then(AttrValue::as_int);
                if zoc.is_none_or(|v| v >= CATZOC_LOW_CONFIDENCE_MIN) {
                    add(f, ANY, ANY, ANY, FLAG_SURVEY)
                }
            }
            _ if DEPTH_AREA_CLASSES.contains(&class) => match num(f, "drval1") {
                Some(d1) => {
                    // A dredged area's DRVAL1 is the maintained depth, not
                    // one edge of a range.
                    let d2 = num(f, "drval2").filter(|_| class == "DEPARE");
                    let hi = d2.map_or(d1, |d2| d2.max(d1));
                    add(f, d1 as f32, hi as f32, ANY, FLAG_CHARTED)
                }
                None => add(f, ANY, ANY, ANY, FLAG_CHARTED),
            },
            "SOUNDG" => {
                if let Some(Geometry::MultiPoint(ps)) = &f.geometry {
                    let r = radius_world_units(feature_centre(f), POINT_HALF_M);
                    for p in ps.iter().filter(|p| p.z < DEEPEST_POINT_M) {
                        out.borrow_mut().push(Tagged {
                            shape: square(p.pos, r),
                            lo: p.z as f32,
                            hi: p.z as f32,
                            air: ANY,
                            flags: 0,
                            point: true,
                        });
                    }
                }
            }
            _ if DEPTH_HAZARD_CLASSES.contains(&class) => {
                let foul = class == "OBSTRN" && is_foul_obstruction(f);
                // No sounding is not evidence of safety.
                let v = num(f, "VALSOU").filter(|_| !foul);
                match v {
                    None => add(f, NEVER, NEVER, ANY, 0),
                    Some(v) if v < DEEPEST_POINT_M => add(f, v as f32, v as f32, ANY, 0),
                    Some(_) => {}
                }
            }
            _ if AIR_DRAFT_CLASSES.contains(&class) => {
                if class == "BRIDGE" && is_openable_bridge(f) {
                    add(f, ANY, ANY, ANY, FLAG_OPENABLE)
                } else {
                    let clear = num(f, "VERCLR").unwrap_or(0.0);
                    add(f, ANY, ANY, clear as f32, 0)
                }
            }
            _ if ENTRY_RESTRICTABLE_CLASSES.contains(&class) => {
                let codes = f
                    .attr("RESTRN")
                    .and_then(AttrValue::as_int_list)
                    .unwrap_or_default();
                if codes.contains(&RESTRN_ENTRY_PROHIBITED) {
                    add(f, NEVER, NEVER, ANY, 0)
                } else if codes.contains(&RESTRN_ENTRY_RESTRICTED) {
                    add(f, ANY, ANY, ANY, FLAG_RESTRICTED)
                } else if area && codes.contains(&RESTRN_AREA_TO_BE_AVOIDED) {
                    add(f, ANY, ANY, ANY, FLAG_ATBA)
                } else if area && class != "MIPARE" && restricts_passage(f) {
                    add(f, ANY, ANY, ANY, FLAG_CAUTION)
                }
            }
            _ if RESTRICTED_ENTRY_CLASSES.contains(&class) => {
                let flag = if area { FLAG_CAUTION } else { FLAG_RESTRICTED };
                add(f, ANY, ANY, ANY, flag)
            }
            _ if area && CAUTION_AVOID_CLASSES.contains(&class) && asks_for_caution(f) => {
                add(f, ANY, ANY, ANY, FLAG_CAUTION)
            }
            _ if area && TSS_AVOID_CLASSES.contains(&class) => add(f, ANY, ANY, ANY, FLAG_TSS),
            _ => {}
        }
    }
    out.into_inner()
}
