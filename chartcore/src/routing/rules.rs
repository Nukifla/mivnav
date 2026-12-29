// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! What stops one boat on one chart cell: the rules mesh routes are checked
//! by ([`crate::routing::mesh::RouteCheck`]), and the class lists and clipping
//! the mesh itself is made with.
//!
//! On top of what `routing::hazards` blocks:
//!
//! | Class | Rule |
//! |---|---|
//! | `PONTON` `FLODOC` `HULKES` `DAMCON` `DYKCON` `CAUSWY` `PILPNT` `MORFAC` `GATCON` | blocks |
//! | `LOKBSN` | does not: a lock basin is water |
//! | `UNSARE` | `check_manually`; the charted depth under it decides |
//! | `SOUNDG` | each sounding shallower than required is a point hazard |
//! | `PIPOHD` `CONVYR` | air draft, same rule as `BRIDGE`/`CBLOHD` |
//! | `RESARE` `RESTRN=8` | blocks unless `allow_restricted_entry` |
//! | `MARCUL` `FSHFAC` | points/lines block unless `allow_restricted_entry`; areas do not |
//!
//! - A missing attribute is no evidence of safety: a `WRECKS`/`OBSTRN`/
//!   `UWTROC` without `VALSOU`, or a `BRIDGE`/`CBLOHD`/`PIPOHD`/`CONVYR`
//!   without `VERCLR`, blocks.
//! - `CATBRG` and `RESTRN` are list attributes: read them with `as_int_list`,
//!   because an OSENC encodes even one value as a string.
//! - `SLCONS` is filtered by `CATSLC`, see [`NON_BLOCKING_CATSLC`].
//! - Water charted exactly as deep as a limit is deep enough: see
//!   `hazards::too_shallow`.

use geo::{BooleanOps, BoundingRect, Buffer, Intersects};

use crate::coords::WorldXy;
use crate::coverage::{signed_area2_world, Coverage};
use crate::model::{AttrValue, Cell, Feature, Geometry, Polygon};
use crate::routing::hazards::{
    geo_ring, is_openable_bridge, push_areas, radius_world_units, too_shallow,
};

/// Structures that block at any depth or draft, minus `SLCONS` (filtered, see
/// [`NON_BLOCKING_CATSLC`]) and `LOKBSN` (navigable). `LNDMRK` is mostly on
/// land, where it changes nothing; at sea it is how wind turbines are charted.
pub(crate) const STRUCTURE_BLOCK_CLASSES: [&str; 12] = [
    "PONTON", "FLODOC", "HULKES", "DAMCON", "DYKCON", "CAUSWY", "CAUSWAY", "PILPNT", "MORFAC",
    "GATCON", "OFSPLF", "LNDMRK",
];

/// `CATSLC` values that do not block navigable water. Per the IHO S-57
/// Appendix A domain: `11`=landing steps, `12`=ramp, `13`=slipway, `17`=log
/// ramp. Everything else (breakwater, mole, pier, quay, …) blocks, and so does
/// an absent or unknown value.
const NON_BLOCKING_CATSLC: [i64; 4] = [11, 12, 13, 17];

/// Depth-gated area classes, by `DRVAL1` (the shallow edge).
pub(crate) const DEPTH_AREA_CLASSES: [&str; 2] = ["DEPARE", "DRGARE"];

/// Depth-gated point/line/area hazards. Unlike `routing::hazards`, a missing
/// `VALSOU` blocks here.
pub(crate) const DEPTH_HAZARD_CLASSES: [&str; 3] = ["WRECKS", "OBSTRN", "UWTROC"];

/// Vertical-clearance obstructions: `routing::hazards::AIR_DRAFT_CLASSES` plus
/// overhead pipes and conveyors.
pub(crate) const AIR_DRAFT_CLASSES: [&str; 4] = ["BRIDGE", "CBLOHD", "PIPOHD", "CONVYR"];

/// Points and lines of these are hard-blocked by default, released by
/// `allow_restricted_entry`.
pub(crate) const RESTRICTED_ENTRY_CLASSES: [&str; 2] = ["MARCUL", "FSHFAC"];

/// The two classes that carry `RESTRN` as an entry rule.
pub(crate) const ENTRY_RESTRICTABLE_CLASSES: [&str; 2] = ["RESARE", "MIPARE"];

/// Traffic separation, which a route may cross at a cost. Not `ISTZNE`
/// (inshore traffic zone): COLREG Rule 10(d) lets small craft and sailing
/// vessels use it instead of the lanes.
pub(crate) const TSS_AVOID_CLASSES: [&str; 5] = ["TSSLPT", "TSEZNE", "TSSRON", "TSSCRS", "PRCARE"];
/// Better kept out of, at a cost.
pub(crate) const CAUTION_AVOID_CLASSES: [&str; 3] = ["ACHARE", "CTNARE", "OSPARE"];

/// S-57 `RESTRN` codes read here. `7` = entry prohibited (always hard, no
/// override); `8` = entry restricted (hard by default, overridable); `14` =
/// area to be avoided (heavy soft cost, never hard).
pub(crate) const RESTRN_ENTRY_PROHIBITED: i64 = 7;
pub(crate) const RESTRN_ENTRY_RESTRICTED: i64 = 8;
pub(crate) const RESTRN_AREA_TO_BE_AVOIDED: i64 = 14;

/// `CATOBS` values that block regardless of depth: `6` = foul area, `7` = foul
/// ground.
const FOUL_CATOBS: [i64; 2] = [6, 7];

/// Footprint of a `SOUNDG` point, so it exists in a ring union at all. A real
/// distance, not `routing::hazards::MIN_HAZARD_RADIUS_WORLD`'s one world unit,
/// because a sounding's own position is uncertain.
const SOUNDING_HAZARD_RADIUS_M: f64 = 7.5;

/// Point/line geometry gets at least this many world units of buffer so
/// it exists in the union as an area at all — mirrors
/// `routing::hazards::MIN_HAZARD_RADIUS_WORLD`.
const MIN_HAZARD_RADIUS_WORLD: f64 = 1.0;

/// The lowest `CATZOC` that counts as a poor survey. The S-57 values: `1`=A1,
/// `2`=A2, `3`=B, `4`=C, `5`=D, `6`=U (unassessed). The IHO definitions step
/// between B and C: up to B positions are within 50 m, C allows 500 m and
/// large depth anomalies.
pub(crate) const CATZOC_LOW_CONFIDENCE_MIN: i64 = 4;

/// The boat, as [`build_one_cell`] needs it.
#[derive(Debug, Clone, Copy)]
pub struct ConstraintParams {
    /// `draft + under_keel_margin`, already combined by the caller.
    pub required_depth_m: f64,
    /// Mast height above the waterline. `0.0` = off: nothing overhead is
    /// looked at.
    pub required_air_draft_m: f64,
    /// Everything that blocks is grown by this much.
    pub lateral_margin_m: f64,
    /// Releases `RESARE` `RESTRN=8`, `MARCUL` and `FSHFAC` together.
    pub allow_restricted_entry: bool,
}

/// What one cell puts in a boat's way, not yet unioned.
#[derive(Debug, Clone, Default)]
pub struct CellConstraints {
    /// Never to be crossed.
    pub hard: Vec<geo::Polygon<f64>>,
    /// `DEPARE` whose shallow edge (`DRVAL1`) is too shallow and whose deep
    /// edge (`DRVAL2`) is not: may be deep enough.
    pub depth_band: Vec<geo::Polygon<f64>>,
    /// Needs a human's judgement: an opening bridge, unsurveyed water.
    pub check_manually: Vec<geo::Polygon<f64>>,
}

fn rect_contains_rect(outer: &geo::Rect<f64>, inner: &geo::Rect<f64>) -> bool {
    inner.min().x >= outer.min().x
        && inner.min().y >= outer.min().y
        && inner.max().x <= outer.max().x
        && inner.max().y <= outer.max().y
}

/// `poly ∩ crop`, ring by ring (Sutherland–Hodgman). Clipping each ring
/// independently can leave zero-width spurs along the crop edge; they
/// carry no area.
pub(crate) fn crop_polygon(
    poly: &geo::Polygon<f64>,
    crop: &geo::Rect<f64>,
) -> Option<geo::Polygon<f64>> {
    let pbox = poly.bounding_rect()?;
    if !pbox.intersects(crop) {
        return None;
    }
    if rect_contains_rect(crop, &pbox) {
        return Some(poly.clone());
    }
    let exterior = clip_ring_to_rect(poly.exterior(), crop)?;
    let holes = poly
        .interiors()
        .iter()
        .filter_map(|h| {
            let hbox = h.bounding_rect()?;
            if !hbox.intersects(crop) {
                None
            } else if rect_contains_rect(crop, &hbox) {
                Some(h.clone())
            } else {
                clip_ring_to_rect(h, crop)
            }
        })
        .collect();
    Some(geo::Polygon::new(exterior, holes))
}

/// One closed ring clipped to `r`, or `None` when nothing with area is
/// left.
fn clip_ring_to_rect(
    ring: &geo::LineString<f64>,
    r: &geo::Rect<f64>,
) -> Option<geo::LineString<f64>> {
    use geo::Coord;
    let mut pts: Vec<Coord<f64>> = ring.0.clone();
    if pts.len() > 1 && pts.first() == pts.last() {
        pts.pop();
    }
    let (lo, hi) = (r.min(), r.max());
    // (inside test, intersection with the boundary) per rect side.
    type Side = (
        fn(Coord<f64>, f64) -> bool,
        fn(Coord<f64>, Coord<f64>, f64) -> Coord<f64>,
        f64,
    );
    fn at_x(p: Coord<f64>, q: Coord<f64>, x: f64) -> Coord<f64> {
        let t = (x - p.x) / (q.x - p.x);
        Coord {
            x,
            y: p.y + t * (q.y - p.y),
        }
    }
    fn at_y(p: Coord<f64>, q: Coord<f64>, y: f64) -> Coord<f64> {
        let t = (y - p.y) / (q.y - p.y);
        Coord {
            x: p.x + t * (q.x - p.x),
            y,
        }
    }
    let sides: [Side; 4] = [
        (|p, v| p.x >= v, at_x, lo.x),
        (|p, v| p.x <= v, at_x, hi.x),
        (|p, v| p.y >= v, at_y, lo.y),
        (|p, v| p.y <= v, at_y, hi.y),
    ];
    for (inside, cut, v) in sides {
        if pts.is_empty() {
            return None;
        }
        let mut out = Vec::with_capacity(pts.len() + 4);
        let mut prev = *pts.last().unwrap();
        for &cur in &pts {
            match (inside(cur, v), inside(prev, v)) {
                (true, true) => out.push(cur),
                (true, false) => {
                    out.push(cut(prev, cur, v));
                    out.push(cur);
                }
                (false, true) => out.push(cut(prev, cur, v)),
                (false, false) => {}
            }
            prev = cur;
        }
        pts = out;
    }
    if pts.len() < 3 {
        return None;
    }
    pts.push(pts[0]);
    let ls = geo::LineString::new(pts);
    use geo::Area;
    (geo::Polygon::new(ls.clone(), vec![]).unsigned_area() > 0.0).then_some(ls)
}

/// `polys`, minus every ring in `finer_regions`, folded one region at a time:
/// `(A − B) − C == A − (B ∪ C)`. The overlay engine is not reliable on one big
/// subtrahend, see `routing::hazards::clip_to_authority`.
///
/// Gated by bounding box: a polygon that touches no region is kept as it is.
pub(crate) fn clip_polys(
    polys: &mut Vec<geo::Polygon<f64>>,
    finer_regions: &[&geo::MultiPolygon<f64>],
) {
    if polys.is_empty() || finer_regions.is_empty() {
        return;
    }
    let region_boxes: Vec<Option<geo::Rect<f64>>> =
        finer_regions.iter().map(|r| r.bounding_rect()).collect();
    let mut out: Vec<geo::Polygon<f64>> = Vec::with_capacity(polys.len());
    for poly in std::mem::take(polys) {
        let Some(pbox) = poly.bounding_rect() else {
            continue;
        };
        let mut acc: Option<geo::MultiPolygon<f64>> = None;
        for (region, rbox) in finer_regions.iter().zip(&region_boxes) {
            let Some(rbox) = rbox else { continue };
            if !pbox.intersects(rbox) {
                continue;
            }
            let cur = acc.get_or_insert_with(|| geo::MultiPolygon::new(vec![poly.clone()]));
            if cur.0.is_empty() {
                break;
            }
            *cur = cur.difference(*region);
        }
        match acc {
            None => out.push(poly),
            Some(mp) => out.extend(mp.0.into_iter().filter(|p| !is_clip_sliver(p))),
        }
    }
    *polys = out;
}

/// Mean width (`2·area / perimeter`, world units) below which a piece the
/// difference produced is a seam artifact, not ground. Two finer cells that
/// share an edge with different vertices along it leave a strip of the coarser
/// cell between them, up to one unit wide, and stamping its boundary would
/// wall off the channel. Every real hazard is at least `2 ×
/// MIN_HAZARD_RADIUS_WORLD` wide, so this never drops one.
const CLIP_SLIVER_WIDTH_WORLD: f64 = 1.5;

fn is_clip_sliver(p: &geo::Polygon<f64>) -> bool {
    use geo::{Area, Euclidean, Length};
    let perimeter: f64 = std::iter::once(p.exterior())
        .chain(p.interiors())
        .map(|r| Euclidean.length(r))
        .sum();
    perimeter <= 0.0 || 2.0 * p.unsigned_area() / perimeter < CLIP_SLIVER_WIDTH_WORLD
}

/// One cell's own charted region: `Coverage`'s nonzero-winding rule (positive
/// rings add, negative rings subtract) resolved into a plain
/// `geo::MultiPolygon`, for [`clip_polys`] to clip coarser cells against.
///
/// `None` when the cell declares no positive coverage: nothing to clip
/// against, so the caller keeps the coarser cell's geometry.
pub(crate) fn coverage_region(cov: &Coverage) -> Option<geo::MultiPolygon<f64>> {
    let mut adds: Vec<geo::Polygon<f64>> = Vec::new();
    let mut subs: Vec<&Vec<WorldXy>> = Vec::new();
    for ring in &cov.rings {
        match signed_area2_world(ring) {
            a if a > 0 => adds.push(geo::Polygon::new(geo_ring(ring), vec![])),
            a if a < 0 => subs.push(ring),
            _ => {}
        }
    }
    if adds.is_empty() {
        return None;
    }
    let mut region = geo::unary_union(&adds);
    for neg in subs {
        if region.0.is_empty() {
            return None;
        }
        region = region.difference(&geo::MultiPolygon::new(vec![geo::Polygon::new(
            geo_ring(neg),
            vec![],
        )]));
    }
    (!region.0.is_empty()).then_some(region)
}

/// What `cell` alone puts in the way of the boat of `params`.
pub fn build_one_cell(cell: &Cell, params: &ConstraintParams) -> CellConstraints {
    let mut out = CellConstraints::default();
    let margin_m = params.lateral_margin_m;
    let CellConstraints {
        hard,
        depth_band,
        check_manually,
    } = &mut out;
    for f in &cell.features {
        let acronym = f.acronym.as_str();
        match acronym {
            // ── Land and construction ─────────────────────────────────
            "LNDARE" => push_geometry(f, margin_m, hard),
            "SLCONS" => {
                if slcons_blocks(f) {
                    push_geometry(f, margin_m, hard);
                }
            }
            _ if STRUCTURE_BLOCK_CLASSES.contains(&acronym) => push_geometry(f, margin_m, hard),
            // Navigable water: listed to show it is left out on purpose.
            "LOKBSN" => {}

            "UNSARE" => push_areas(f, 0.0, check_manually),

            // ── Depth ─────────────────────────────────────────────────
            _ if DEPTH_AREA_CLASSES.contains(&acronym) => {
                // Absent DRVAL1 is common across whole charted areas and says
                // nothing about danger, unlike a missing VALSOU or VERCLR.
                let Some(drval1) = f.attr("drval1").and_then(AttrValue::as_float) else {
                    continue;
                };
                if !too_shallow(drval1, params.required_depth_m) {
                    continue;
                }
                // DEPARE only: a DRGARE's DRVAL1 is the maintained depth, not
                // one edge of a range.
                let drval2 = f.attr("drval2").and_then(AttrValue::as_float);
                let may_be_deep =
                    acronym == "DEPARE" && drval2.is_some_and(|d2| d2 > params.required_depth_m);
                push_geometry(f, margin_m, if may_be_deep { depth_band } else { hard });
            }
            "SOUNDG" => push_shallow_soundings(f, params.required_depth_m, margin_m, hard),

            // ── Charted hazards ───────────────────────────────────────
            _ if DEPTH_HAZARD_CLASSES.contains(&acronym) => {
                let valsou = f.attr("VALSOU").and_then(AttrValue::as_float);
                // Absence is not evidence of safety.
                if valsou.is_none_or(|v| too_shallow(v, params.required_depth_m))
                    || (acronym == "OBSTRN" && is_foul_obstruction(f))
                {
                    push_geometry(f, margin_m, hard);
                }
            }

            // ── Overhead ──────────────────────────────────────────────
            _ if AIR_DRAFT_CLASSES.contains(&acronym) => {
                if params.required_air_draft_m <= 0.0 {
                    continue;
                }
                let verclr = f.attr("VERCLR").and_then(AttrValue::as_float);
                if verclr.is_some_and(|clr| params.required_air_draft_m < clr) {
                    continue;
                }
                if acronym == "BRIDGE" && is_openable_bridge(f) {
                    // Whether an opening is available is unknown here.
                    // Unbuffered, because it is a flag on the structure.
                    push_geometry(f, 0.0, check_manually);
                } else {
                    push_geometry(f, margin_m, hard);
                }
            }

            // ── Regulatory ────────────────────────────────────────────
            _ if ENTRY_RESTRICTABLE_CLASSES.contains(&acronym) => {
                let codes = f
                    .attr("RESTRN")
                    .and_then(AttrValue::as_int_list)
                    .unwrap_or_default();
                if codes.contains(&RESTRN_ENTRY_PROHIBITED)
                    || (codes.contains(&RESTRN_ENTRY_RESTRICTED) && !params.allow_restricted_entry)
                {
                    push_geometry(f, margin_m, hard);
                }
            }
            _ if RESTRICTED_ENTRY_CLASSES.contains(&acronym) => {
                // Areas do not block: some charts lay a kilometres-wide
                // `FSHFAC` belt of pound nets along the coast, across
                // fairways. Nets charted as points/lines do.
                let is_area = matches!(f.geometry, Some(Geometry::Areas(_)));
                if !params.allow_restricted_entry && !is_area {
                    push_geometry(f, margin_m, hard);
                }
            }
            _ => {}
        }
    }
    out
}

pub(crate) fn feature_centre(f: &Feature) -> WorldXy {
    WorldXy::new(
        ((f.extent.xmin as i64 + f.extent.xmax as i64) / 2) as i32,
        ((f.extent.ymin as i64 + f.extent.ymax as i64) / 2) as i32,
    )
}

/// Does this `SLCONS` block? See [`NON_BLOCKING_CATSLC`]. `CATSLC` absent
/// or unrecognised ⇒ blocks.
pub(crate) fn slcons_blocks(f: &Feature) -> bool {
    match f.attr("CATSLC").and_then(AttrValue::as_int_list) {
        Some(codes) if !codes.is_empty() => !codes.iter().all(|c| NON_BLOCKING_CATSLC.contains(c)),
        // Single-valued encodings and absence alike.
        _ => match f.attr("CATSLC").and_then(AttrValue::as_int) {
            Some(c) => !NON_BLOCKING_CATSLC.contains(&c),
            None => true,
        },
    }
}

/// Is `f` (assumed `OBSTRN`) a foul area/ground, blocked regardless of depth?
/// `CATOBS` is catalogued single-valued, but a producer may encode it as a
/// one-element list, so both accessors are tried.
pub(crate) fn is_foul_obstruction(f: &Feature) -> bool {
    let Some(v) = f.attr("CATOBS") else {
        return false;
    };
    if let Some(c) = v.as_int() {
        return FOUL_CATOBS.contains(&c);
    }
    v.as_int_list()
        .is_some_and(|codes| codes.iter().any(|c| FOUL_CATOBS.contains(c)))
}

/// Every sounding of `f` (a `SOUNDG` 3D multipoint) too shallow for
/// `required_depth_m`, as its own point hazard, buffered by
/// [`SOUNDING_HAZARD_RADIUS_M`] plus the margin.
fn push_shallow_soundings(
    f: &Feature,
    required_depth_m: f64,
    margin_m: f64,
    out: &mut Vec<geo::Polygon<f64>>,
) {
    let Some(Geometry::MultiPoint(points)) = &f.geometry else {
        return;
    };
    let r = radius_world_units(feature_centre(f), margin_m + SOUNDING_HAZARD_RADIUS_M)
        .max(MIN_HAZARD_RADIUS_WORLD);
    for pz in points {
        if too_shallow(pz.z, required_depth_m) {
            out.extend(
                geo::Point::new(pz.pos.x as f64, pz.pos.y as f64)
                    .buffer(r)
                    .0,
            );
        }
    }
}

/// Push `f`'s geometry (point, line, multipoint or area) buffered outward by
/// `buffer_m` ground metres at its own latitude.
///
/// Like `routing::hazards::push_hazard_geometry`, but with a `MultiPoint` arm. Points and lines get at least
/// [`MIN_HAZARD_RADIUS_WORLD`], or they would vanish from the union.
pub(crate) fn push_geometry(f: &Feature, buffer_m: f64, out: &mut Vec<geo::Polygon<f64>>) {
    let centre = feature_centre(f);
    let r = radius_world_units(centre, buffer_m);
    match &f.geometry {
        Some(Geometry::Point(p)) => out.extend(
            geo::Point::new(p.x as f64, p.y as f64)
                .buffer(r.max(MIN_HAZARD_RADIUS_WORLD))
                .0,
        ),
        Some(Geometry::MultiPoint(points)) => {
            for pz in points {
                out.extend(
                    geo::Point::new(pz.pos.x as f64, pz.pos.y as f64)
                        .buffer(r.max(MIN_HAZARD_RADIUS_WORLD))
                        .0,
                );
            }
        }
        Some(Geometry::Lines(lines)) => {
            for line in lines {
                if line.len() < 2 {
                    continue;
                }
                out.extend(geo_ring(line).buffer(r.max(MIN_HAZARD_RADIUS_WORLD)).0);
            }
        }
        Some(Geometry::Areas(polys)) => {
            for poly in polys {
                let gp = geo_polygon(poly);
                if r > 0.0 {
                    out.extend(gp.buffer(r).0);
                } else {
                    out.push(gp);
                }
            }
        }
        None => {}
    }
}

fn geo_polygon(poly: &Polygon) -> geo::Polygon<f64> {
    geo::Polygon::new(
        geo_ring(&poly.outer),
        poly.holes.iter().map(|h| geo_ring(h)).collect(),
    )
}

/// Test-only feature builders, shared with the mesh router's own tests.
#[cfg(test)]
pub(crate) mod fixtures {
    use super::*;
    use crate::coords::{lat_lon_to_world, Extent};
    use crate::model::{CellMeta, PointZ};
    use std::collections::BTreeMap;

    pub(crate) fn cell_of(features: Vec<Feature>, scale: u32) -> Cell {
        let mut extent = Extent::invalid();
        for f in &features {
            extent.extend(&f.extent);
        }
        Cell {
            meta: CellMeta {
                compilation_scale: scale,
                ..CellMeta::default()
            },
            features,
            extent,
        }
    }

    /// A square ring `half_side_m` from centre to edge, not repeat-closed.
    pub(crate) fn square(lat: f64, lon: f64, half_side_m: f64) -> Vec<WorldXy> {
        let dlat = half_side_m / 111_320.0;
        let dlon = half_side_m / (111_320.0 * lat.to_radians().cos());
        vec![
            lat_lon_to_world(lat - dlat, lon - dlon),
            lat_lon_to_world(lat - dlat, lon + dlon),
            lat_lon_to_world(lat + dlat, lon + dlon),
            lat_lon_to_world(lat + dlat, lon - dlon),
        ]
    }

    pub(crate) fn area(class: &str, lat: f64, lon: f64, half_side_m: f64) -> Feature {
        attributed_area(class, lat, lon, half_side_m, &[])
    }

    pub(crate) fn attributed_area(
        class: &str,
        lat: f64,
        lon: f64,
        half_side_m: f64,
        attrs: &[(&str, AttrValue)],
    ) -> Feature {
        let mut map = BTreeMap::new();
        for (k, v) in attrs {
            map.insert((*k).to_string(), v.clone());
        }
        Feature::new(
            1,
            class.into(),
            map,
            Some(Geometry::Areas(vec![Polygon {
                outer: square(lat, lon, half_side_m),
                holes: vec![],
            }])),
        )
    }

    pub(crate) fn point(class: &str, lat: f64, lon: f64, attrs: &[(&str, AttrValue)]) -> Feature {
        let mut map = BTreeMap::new();
        for (k, v) in attrs {
            map.insert((*k).to_string(), v.clone());
        }
        Feature::new(
            1,
            class.into(),
            map,
            Some(Geometry::Point(lat_lon_to_world(lat, lon))),
        )
    }

    pub(crate) fn line(class: &str, lat: f64, lon: f64, attrs: &[(&str, AttrValue)]) -> Feature {
        let mut map = BTreeMap::new();
        for (k, v) in attrs {
            map.insert((*k).to_string(), v.clone());
        }
        Feature::new(
            1,
            class.into(),
            map,
            Some(Geometry::Lines(vec![vec![
                lat_lon_to_world(lat, lon - 0.002),
                lat_lon_to_world(lat, lon + 0.002),
            ]])),
        )
    }

    pub(crate) fn soundg(lat: f64, lon: f64, depths: &[f64]) -> Feature {
        Feature::new(
            129,
            "SOUNDG".into(),
            BTreeMap::new(),
            Some(Geometry::MultiPoint(
                depths
                    .iter()
                    .enumerate()
                    .map(|(i, &z)| PointZ {
                        pos: lat_lon_to_world(lat + i as f64 * 0.0005, lon),
                        z,
                    })
                    .collect(),
            )),
        )
    }

    pub(crate) fn params(required_depth_m: f64) -> ConstraintParams {
        ConstraintParams {
            required_depth_m,
            required_air_draft_m: 0.0,
            lateral_margin_m: 0.0,
            allow_restricted_entry: false,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::fixtures::*;
    use super::*;
    use crate::coords::lat_lon_to_world;
    use geo::Contains;

    const LAT: f64 = 55.0;
    const LON: f64 = 12.0;

    fn built(features: Vec<Feature>, p: ConstraintParams) -> CellConstraints {
        build_one_cell(&cell_of(features, 10_000), &p)
    }

    fn rect(x0: f64, y0: f64, x1: f64, y1: f64) -> geo::Polygon<f64> {
        geo::Rect::new((x0, y0), (x1, y1)).to_polygon()
    }

    fn holds(polys: &[geo::Polygon<f64>], at: WorldXy) -> bool {
        let at = geo::Point::new(at.x as f64, at.y as f64);
        polys.iter().any(|p| p.contains(&at))
    }

    fn hard_at(c: &CellConstraints, lat: f64, lon: f64) -> bool {
        holds(&c.hard, lat_lon_to_world(lat, lon))
    }

    fn depths(class: &str, shallow: f64, deep: f64) -> Feature {
        let range = [
            ("drval1", AttrValue::Float(shallow)),
            ("drval2", AttrValue::Float(deep)),
        ];
        attributed_area(class, LAT, LON, 200.0, &range)
    }

    /// Blocks, may be deep enough, or neither.
    fn verdict(f: Feature, required_depth_m: f64) -> (bool, bool) {
        let c = built(vec![f], params(required_depth_m));
        let at = lat_lon_to_world(LAT, LON);
        (holds(&c.hard, at), holds(&c.depth_band, at))
    }

    #[test]
    fn a_limit_is_about_shallower_water_only() {
        assert_eq!(verdict(depths("DEPARE", 1.0, 2.0), 2.0), (true, false));
        assert_eq!(verdict(depths("DEPARE", 1.9, 5.0), 2.0), (false, true));
        assert_eq!(verdict(depths("DEPARE", 2.0, 5.0), 2.0), (false, false));
    }

    #[test]
    fn a_dredged_area_has_one_depth_not_a_range() {
        assert_eq!(verdict(depths("DRGARE", 1.9, 5.0), 2.0), (true, false));
    }

    #[test]
    fn a_depth_area_without_a_shallow_edge_says_nothing() {
        let deep = [("drval2", AttrValue::Float(1.0))];
        let f = attributed_area("DEPARE", LAT, LON, 200.0, &deep);
        assert_eq!(verdict(f, 2.0), (false, false));
    }

    #[test]
    fn the_margin_grows_what_blocks() {
        let near = lat_lon_to_world(LAT + 230.0 / 111_320.0, LON);
        for (margin, is) in [(0.0, false), (60.0, true)] {
            let p = ConstraintParams {
                lateral_margin_m: margin,
                ..params(2.0)
            };
            let c = built(vec![area("LNDARE", LAT, LON, 200.0)], p);
            assert_eq!(holds(&c.hard, near), is, "{margin} m");
        }
    }

    #[test]
    fn clipping_drops_the_seam_strip_two_abutting_finer_regions_leave() {
        // Two finer cells that meet on one latitude: the overview's land,
        // clipped by each in turn, leaves a strip along the seam that must not
        // become a wall across the channel.
        let mut polys = vec![rect(0.0, 0.0, 1000.0, 1000.0)];
        let below = geo::MultiPolygon::new(vec![rect(-10.0, -10.0, 1010.0, 500.0)]);
        let above = geo::MultiPolygon::new(vec![rect(-10.0, 500.5, 1010.0, 1010.0)]);
        clip_polys(&mut polys, &[&below, &above]);
        assert!(
            polys.is_empty(),
            "a 0.5-unit seam strip must not survive: {polys:?}"
        );
    }

    #[test]
    fn clipping_keeps_a_thin_real_hazard() {
        // A zero-margin line hazard is 2 × MIN_HAZARD_RADIUS_WORLD wide;
        // clipping part of it away must not drop the rest.
        let mut polys = vec![rect(0.0, 0.0, 1000.0, 2.0)];
        let region = geo::MultiPolygon::new(vec![rect(500.0, -10.0, 1010.0, 10.0)]);
        clip_polys(&mut polys, &[&region]);
        assert_eq!(polys.len(), 1);
        assert!(geo::Area::unsigned_area(&polys[0]) > 900.0);
    }

    #[test]
    fn every_construction_class_blocks() {
        for class in STRUCTURE_BLOCK_CLASSES {
            let c = built(vec![area(class, LAT, LON, 200.0)], params(2.0));
            assert!(hard_at(&c, LAT, LON), "{class} must hard-block");
        }
    }

    #[test]
    fn a_construction_feature_blocks_at_any_draft() {
        // Same shape as `routing::hazards`' own "even an absurdly
        // permissive safety depth must not let it through".
        let c = built(vec![area("PONTON", LAT, LON, 200.0)], params(-100.0));
        assert!(hard_at(&c, LAT, LON));
    }

    #[test]
    fn a_lock_basin_is_navigable_water_not_a_block() {
        let c = built(vec![area("LOKBSN", LAT, LON, 200.0)], params(2.0));
        assert!(
            c.hard.is_empty(),
            "LOKBSN is not blocking: {:?}",
            c.hard.len()
        );
    }

    #[test]
    fn slcons_blocks_unless_catslc_says_ramp_slipway_or_landing_steps() {
        for blocking in [1i64, 2, 3, 4, 6, 7, 10, 15] {
            let c = built(
                vec![line(
                    "SLCONS",
                    LAT,
                    LON,
                    &[("CATSLC", AttrValue::StrList(vec![blocking.to_string()]))],
                )],
                params(2.0),
            );
            assert!(!c.hard.is_empty(), "CATSLC={blocking} must block");
        }
        for passable in NON_BLOCKING_CATSLC {
            let c = built(
                vec![line(
                    "SLCONS",
                    LAT,
                    LON,
                    &[("CATSLC", AttrValue::StrList(vec![passable.to_string()]))],
                )],
                params(2.0),
            );
            assert!(c.hard.is_empty(), "CATSLC={passable} must not block");
        }
        // Absent CATSLC blocks: absence is not evidence of a ramp.
        let c = built(vec![line("SLCONS", LAT, LON, &[])], params(2.0));
        assert!(!c.hard.is_empty(), "a CATSLC-less SLCONS must block");
    }

    #[test]
    fn a_shallow_sounding_becomes_its_own_point_hazard() {
        let c = built(vec![soundg(LAT, LON, &[1.2])], params(2.0));
        assert!(
            hard_at(&c, LAT, LON),
            "a 1.2m sounding must block a 2.0m-draft boat"
        );
        let c = built(vec![soundg(LAT, LON, &[18.0])], params(2.0));
        assert!(c.hard.is_empty(), "a deep sounding must not block");
    }

    #[test]
    fn only_the_shallow_soundings_of_a_multipoint_contribute() {
        // One SOUNDG feature carries many points; the shallow ones must
        // not drag the deep ones into the union with them.
        let c = built(vec![soundg(LAT, LON, &[20.0, 20.0, 0.5])], params(2.0));
        assert!(!c.hard.is_empty());
        assert!(
            !hard_at(&c, LAT, LON),
            "the first (deep) sounding's own position must stay clear"
        );
        assert!(
            hard_at(&c, LAT + 0.0010, LON),
            "the third (0.5m) sounding must block"
        );
    }

    #[test]
    fn a_hazard_with_no_valsou_blocks() {
        for class in DEPTH_HAZARD_CLASSES {
            let c = built(vec![point(class, LAT, LON, &[])], params(2.0));
            assert!(
                hard_at(&c, LAT, LON),
                "{class} with no VALSOU must block — absence is not evidence of safety"
            );
        }
    }

    #[test]
    fn a_deep_hazard_with_a_real_valsou_does_not_block() {
        for class in DEPTH_HAZARD_CLASSES {
            let c = built(
                vec![point(
                    class,
                    LAT,
                    LON,
                    &[("VALSOU", AttrValue::Float(40.0))],
                )],
                params(2.0),
            );
            assert!(c.hard.is_empty(), "{class} at 40m must not block a 2m boat");
        }
    }

    #[test]
    fn a_foul_obstruction_blocks_regardless_of_depth() {
        for catobs in FOUL_CATOBS {
            for encoded in [
                AttrValue::Int(catobs),
                AttrValue::StrList(vec![catobs.to_string()]),
            ] {
                let c = built(
                    vec![point(
                        "OBSTRN",
                        LAT,
                        LON,
                        &[("VALSOU", AttrValue::Float(80.0)), ("CATOBS", encoded)],
                    )],
                    params(2.0),
                );
                assert!(
                    hard_at(&c, LAT, LON),
                    "CATOBS={catobs} foul ground blocks even at 80m"
                );
            }
        }
    }

    #[test]
    fn every_overhead_class_is_air_draft_gated() {
        for class in AIR_DRAFT_CLASSES {
            let mut p = params(2.0);
            p.required_air_draft_m = 18.0;
            let low = built(
                vec![line(class, LAT, LON, &[("VERCLR", AttrValue::Float(10.0))])],
                p,
            );
            assert!(
                !low.hard.is_empty(),
                "{class} at 10m must block an 18m mast"
            );
            let high = built(
                vec![line(class, LAT, LON, &[("VERCLR", AttrValue::Float(40.0))])],
                p,
            );
            assert!(high.hard.is_empty(), "{class} at 40m must not");
        }
    }

    #[test]
    fn air_draft_zero_skips_the_whole_overhead_scan() {
        let c = built(
            vec![line("CBLOHD", LAT, LON, &[])], // no VERCLR: would block if consulted
            params(2.0),
        );
        assert!(c.hard.is_empty());
    }

    #[test]
    fn a_missing_verclr_blocks() {
        let mut p = params(2.0);
        p.required_air_draft_m = 18.0;
        let c = built(vec![line("PIPOHD", LAT, LON, &[])], p);
        assert!(!c.hard.is_empty());
    }

    #[test]
    fn an_openable_bridge_is_check_manually_not_a_hard_block() {
        let mut p = params(2.0);
        p.required_air_draft_m = 18.0;
        // `StrList` is how a chart encodes it, even for a single value.
        let c = built(
            vec![point(
                "BRIDGE",
                LAT,
                LON,
                &[
                    ("VERCLR", AttrValue::Float(4.0)),
                    ("CATBRG", AttrValue::StrList(vec!["2".into()])),
                ],
            )],
            p,
        );
        assert!(c.hard.is_empty(), "an openable span must not hard-block");
        assert!(
            holds(&c.check_manually, lat_lon_to_world(LAT, LON)),
            "it must be flagged for a human instead"
        );
    }

    #[test]
    fn a_fixed_bridge_still_hard_blocks_even_with_catbrg_present() {
        let mut p = params(2.0);
        p.required_air_draft_m = 18.0;
        let c = built(
            vec![point(
                "BRIDGE",
                LAT,
                LON,
                &[
                    ("VERCLR", AttrValue::Float(4.0)),
                    ("CATBRG", AttrValue::StrList(vec!["1".into()])),
                ],
            )],
            p,
        );
        assert!(!c.hard.is_empty());
        assert!(c.check_manually.is_empty());
    }

    #[test]
    fn restrn_7_blocks_and_no_override_releases_it() {
        let f = || {
            attributed_area(
                "RESARE",
                LAT,
                LON,
                200.0,
                &[("RESTRN", AttrValue::IntList(vec![7]))],
            )
        };
        assert!(hard_at(&built(vec![f()], params(2.0)), LAT, LON));
        let mut p = params(2.0);
        p.allow_restricted_entry = true;
        assert!(
            hard_at(&built(vec![f()], p), LAT, LON),
            "entry prohibited has no override"
        );
    }

    #[test]
    fn restrn_8_blocks_by_default_and_is_released_by_the_override() {
        let f = || {
            attributed_area(
                "RESARE",
                LAT,
                LON,
                200.0,
                &[("RESTRN", AttrValue::IntList(vec![8]))],
            )
        };
        assert!(
            hard_at(&built(vec![f()], params(2.0)), LAT, LON),
            "RESTRN=8 must block by default"
        );
        let mut p = params(2.0);
        p.allow_restricted_entry = true;
        let c = built(vec![f()], p);
        assert!(c.hard.is_empty());
    }

    #[test]
    fn an_area_to_be_avoided_does_not_block() {
        let codes = [("RESTRN", AttrValue::IntList(vec![14]))];
        let f = attributed_area("RESARE", LAT, LON, 200.0, &codes);
        assert!(built(vec![f], params(2.0)).hard.is_empty());
    }

    #[test]
    fn an_area_to_be_avoided_can_still_be_prohibited() {
        // RESTRN carrying both 7 and 14: the hard code wins.
        let c = built(
            vec![attributed_area(
                "RESARE",
                LAT,
                LON,
                200.0,
                &[("RESTRN", AttrValue::IntList(vec![14, 7]))],
            )],
            params(2.0),
        );
        assert!(hard_at(&c, LAT, LON));
    }

    #[test]
    fn a_firing_area_blocks_only_if_it_bars_entry() {
        let free = built(vec![area("MIPARE", LAT, LON, 200.0)], params(2.0));
        assert!(free.hard.is_empty());
        let barred = built(
            vec![attributed_area(
                "MIPARE",
                LAT,
                LON,
                200.0,
                &[("RESTRN", AttrValue::IntList(vec![7]))],
            )],
            params(2.0),
        );
        assert!(hard_at(&barred, LAT, LON));
    }

    #[test]
    fn marine_farm_and_fishing_facility_areas_do_not_block() {
        for class in RESTRICTED_ENTRY_CLASSES {
            let c = built(vec![area(class, LAT, LON, 200.0)], params(2.0));
            assert!(c.hard.is_empty(), "{class} area is not a hard block");
        }
    }

    #[test]
    fn marine_farm_and_fishing_facility_points_block_unless_overridden() {
        for class in RESTRICTED_ENTRY_CLASSES {
            let c = built(vec![point(class, LAT, LON, &[])], params(2.0));
            assert!(hard_at(&c, LAT, LON), "{class} point blocks by default");
            let mut p = params(2.0);
            p.allow_restricted_entry = true;
            let c = built(vec![point(class, LAT, LON, &[])], p);
            assert!(c.hard.is_empty(), "{class} point released by the override");
        }
    }

    #[test]
    fn unsurveyed_water_is_flagged_and_does_not_block() {
        let c = built(vec![area("UNSARE", LAT, LON, 200.0)], params(2.0));
        assert!(c.hard.is_empty());
        assert!(holds(&c.check_manually, lat_lon_to_world(LAT, LON)));
    }
}
