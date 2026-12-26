// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! The unsafe-water polygon: everything a boat of a given draft, at a given
//! safety margin, must not sail into. [`build_hazard_index`] unions, per cell:
//!
//! - `LNDARE` and `SLCONS` (breakwaters, piers, quays; mostly charted as
//!   lines): always, whatever the draft.
//! - `DEPARE`/`DRGARE` whose `drval1` is shallower than the safety depth, or
//!   not below datum at all ([`too_shallow`]). The shallow edge counts: a band
//!   only says its bottom lies somewhere between `drval1` and `drval2`.
//! - `WRECKS`/`OBSTRN`/`UWTROC` whose `depth_value` fails the same test.
//! - `RESARE`/`MIPARE` whose `RESTRN` contains `7` (entry prohibited).
//! - `BRIDGE`/`CBLOHD` the mast does not clear, when `air_draft_m` is set.
//!
//! Everything is buffered outward by `margin_m`. Points and lines always get
//! at least a nominal buffer, so they exist in the union at all.
//!
//! Water that is legal but better avoided (other restrictions, anchorages,
//! cables, unsurveyed areas) is not blocked here; it gets a cost in
//! `routing::preference`. `SOUNDG` is not read.
//!
//! # Air draft
//!
//! `air_draft_m` is the mast height above the waterline; `0.0` means off.
//! There is no safe default: too low a guess would read as "checked", too high
//! a one would block routes for no reason. A missing `VERCLR` blocks: the
//! attribute is mandatory for a fixed bridge over navigable water, so its
//! absence is suspicious, unlike a missing depth. `VERCCL`/`VERCOP` are not
//! read, because whether a bridge is open right now is unknown. A bridge that
//! can open ([`is_openable_bridge`]) goes to [`build_openable_bridge_union`]
//! instead of blocking.
//!
//! # Buffering across latitude
//!
//! World coordinates are WebMercator pixels, which stretch ground distance by
//! `secant(latitude)`. [`radius_world_units`] corrects for this per feature,
//! at the feature's own centre.

use crate::coords::{world_from_sm, worldy_to_lat, Extent, WorldXy};
use crate::coverage::signed_area2_world;
use crate::model::{AttrValue, Cell, Feature, Geometry};
use geo::{BooleanOps, Buffer};

const DEPTH_AREA_CLASSES: [&str; 2] = ["DEPARE", "DRGARE"];
const HAZARD_CLASSES: [&str; 3] = ["WRECKS", "OBSTRN", "UWTROC"];
/// Shoreline construction: blocks at any draft, like `LNDARE`.
const STRUCTURAL_HAZARD_CLASSES: [&str; 1] = ["SLCONS"];
/// Structures standing in the water at any depth: wind turbines are charted
/// as `LNDMRK`.
const SEA_STRUCTURE_CLASSES: [&str; 2] = ["OFSPLF", "LNDMRK"];
/// `pub(crate)`: `routing::preference::build_caution_union` scans the same
/// list for its soft half, which keeps the hard/soft split exclusive (see
/// [`entry_prohibited`]).
pub(crate) const ENTRY_RESTRICTABLE_CLASSES: [&str; 2] = ["RESARE", "MIPARE"];
/// Vertical-clearance obstructions: a bridge (point/line/area) and an overhead
/// cable (line only). See the module docs' "Air draft" section. `PIPOHD`
/// (overhead pipe) is not covered.
const AIR_DRAFT_CLASSES: [&str; 2] = ["BRIDGE", "CBLOHD"];
/// S-57 `CATBRG` values that mean the bridge can move to give clearance.
/// `1`=fixed, `2`=opening, `3`=swing, `4`=lifting, `5`=bascule, `6`=pontoon,
/// `7`=draw, `8`=transporter, `9`=footbridge, `10`=viaduct, `11`=aqueduct,
/// `12`=suspension. `9`-`12` are fixed too, so this is an allow-list, not `!=
/// 1`.
pub(crate) const OPENABLE_BRIDGE_CATBRG: [i64; 7] = [2, 3, 4, 5, 6, 7, 8];
/// S-57 `RESTRN` enumeration value for "entry prohibited".
const RESTRN_ENTRY_PROHIBITED: i64 = 7;
/// Point/line hazards get at least this many world units of buffer even
/// when `margin_m` is 0, so they exist in the union as an area at all
/// (see the module docs).
const MIN_HAZARD_RADIUS_WORLD: f64 = 1.0;

/// The unsafe-water polygon for one cell, at one safety depth and margin (see
/// the module docs). `rings` follows [`crate::coverage::Coverage`]'s
/// convention: closed rings in world coordinates; a ring whose signed area
/// (y-down) is positive adds unsafe area, a negative one is a hole.
/// Orientation is normalized here, whatever the source winding.
#[derive(Debug, Clone, PartialEq)]
pub struct HazardIndex {
    pub rings: Vec<Vec<WorldXy>>,
    pub extent: Extent,
}

/// Is water charted `depth_m` too shallow for a limit of `limit_m`? A limit
/// means shallower than it: 2 m closes 0-2 m, not 2-4 m. Any margin is the
/// skipper's to put into the limit. What dries is never water, not even for a
/// limit of 0 (the `.mivnav` build's).
pub(crate) fn too_shallow(depth_m: f64, limit_m: f64) -> bool {
    // A limit may be a sum: 1.1 + 2.2 is a little more than 3.3.
    depth_m <= limit_m.min(0.0) || depth_m < limit_m - 1e-6
}

/// Build the unsafe-water polygon for `cell`. `None` when nothing in the cell
/// is unsafe at this depth/margin/air-draft.
///
/// `air_draft_m` is the mast height above the waterline in metres; `0.0` means
/// off. When positive, a `BRIDGE`/`CBLOHD` blocks whenever `air_draft_m >=
/// VERCLR` (equal counts as unsafe, unlike a depth, see [`too_shallow`]) or
/// `VERCLR` is absent.
pub fn build_hazard_index(
    cell: &Cell,
    safety_depth_m: f64,
    margin_m: f64,
    air_draft_m: f64,
) -> Option<HazardIndex> {
    let mut polys: Vec<geo::Polygon<f64>> = Vec::new();

    push_unconditional_land(cell, margin_m, &mut polys);

    for f in &cell.features {
        if !DEPTH_AREA_CLASSES.contains(&f.acronym.as_str()) {
            continue;
        }
        // The shallow edge of the band: the bottom lies somewhere between
        // drval1 and drval2.
        let drval1 = f.attr("drval1").and_then(AttrValue::as_float);
        if drval1.is_some_and(|d| too_shallow(d, safety_depth_m)) {
            push_areas(f, margin_m, &mut polys);
        }
    }

    for f in &cell.features {
        if SEA_STRUCTURE_CLASSES.contains(&f.acronym.as_str()) {
            push_hazard_geometry(f, margin_m, &mut polys);
        }
        if !HAZARD_CLASSES.contains(&f.acronym.as_str()) {
            continue;
        }
        let depth = f.attr("depth_value").and_then(AttrValue::as_float);
        if depth.is_some_and(|d| too_shallow(d, safety_depth_m)) {
            push_hazard_geometry(f, margin_m, &mut polys);
        }
    }

    for f in &cell.features {
        if !ENTRY_RESTRICTABLE_CLASSES.contains(&f.acronym.as_str()) {
            continue;
        }
        if entry_prohibited(f) {
            push_areas(f, margin_m, &mut polys);
        }
    }

    // Off: skip the class scan entirely.
    if air_draft_m > 0.0 {
        for f in &cell.features {
            if !AIR_DRAFT_CLASSES.contains(&f.acronym.as_str()) {
                continue;
            }
            let verclr = f.attr("VERCLR").and_then(AttrValue::as_float);
            let blocked = match verclr {
                Some(clr) => air_draft_m >= clr,
                None => true,
            };
            // An openable bridge is not a hard block; it joins
            // `build_openable_bridge_union` instead.
            if blocked && !(f.acronym == "BRIDGE" && is_openable_bridge(f)) {
                push_hazard_geometry(f, margin_m, &mut polys);
            }
        }
    }

    finish_union(polys)
}

/// Push [`build_hazard_index`]'s two unconditional classes — `LNDARE`,
/// `SLCONS` — onto `out`.
fn push_unconditional_land(cell: &Cell, margin_m: f64, out: &mut Vec<geo::Polygon<f64>>) {
    for f in cell.features_of("LNDARE") {
        push_areas(f, margin_m, out);
    }
    for f in &cell.features {
        if !STRUCTURAL_HAZARD_CLASSES.contains(&f.acronym.as_str()) {
            continue;
        }
        push_hazard_geometry(f, margin_m, out);
    }
}

/// [`build_hazard_index`]'s two unconditional classes alone: `LNDARE`,
/// `SLCONS`. `hazard_indexes_for_bbox` (`mivnav.features.routing.hazards`)
/// adds it without [`clip_to_authority`]: a finer chart sometimes covers a
/// strip of coast without charting it as land, and clipping would then erase
/// the coarser chart's correct coastline. The depth-gated union is still
/// clipped as usual.
pub fn build_land_only_hazard_index(cell: &Cell, margin_m: f64) -> Option<HazardIndex> {
    let mut polys: Vec<geo::Polygon<f64>> = Vec::new();
    push_unconditional_land(cell, margin_m, &mut polys);
    finish_union(polys)
}

/// Every `BRIDGE` this boat cannot clear closed but whose `CATBRG` says it can
/// open ([`is_openable_bridge`]). Not a hard block but a "check this manually"
/// union: whether an opening is available is unknown here. A caller runs a
/// finished route's legs against it with `verify_route_legs`, and never folds
/// it into the hazard union.
///
/// `None` when `air_draft_m <= 0.0`. Unbuffered: it flags the charted
/// structure itself.
pub fn build_openable_bridge_union(cell: &Cell, air_draft_m: f64) -> Option<HazardIndex> {
    let mut polys: Vec<geo::Polygon<f64>> = Vec::new();
    if air_draft_m > 0.0 {
        for f in &cell.features {
            if f.acronym != "BRIDGE" || !is_openable_bridge(f) {
                continue;
            }
            let verclr = f.attr("VERCLR").and_then(AttrValue::as_float);
            let blocked = match verclr {
                Some(clr) => air_draft_m >= clr,
                None => true,
            };
            if blocked {
                push_hazard_geometry(f, 0.0, &mut polys);
            }
        }
    }
    finish_union(polys)
}

/// Clip `hazard` to remove any ground already charted by a more detailed chart
/// — `finer_coverage`, the union of other candidate cells'
/// [`crate::coverage::Coverage`] rings, at a strictly finer compilation scale
/// than the cell `hazard` came from.
///
/// `hazard_indexes_for_line` unions every overlapping chart's hazards whatever
/// their scale, so without this an overview chart's simplified coastline can
/// close a harbour entrance that the harbour chart shows open. `mvt::select`
/// applies the same rule to tiles.
///
/// `finer_coverage` and `hazard.rings` are both flat, nonzero-winding signed
/// ring sets, so each ring can be wrapped as its own hole-less polygon.
///
/// `None` when `finer_coverage` is empty (the unclipped `hazard` is then the
/// answer) or when the clip consumes the hazard whole.
pub fn clip_to_authority(
    hazard: &HazardIndex,
    finer_coverage: &[Vec<WorldXy>],
) -> Option<HazardIndex> {
    if finer_coverage.is_empty() {
        return Some(hazard.clone());
    }
    let hazard_polys: Vec<geo::Polygon<f64>> = hazard
        .rings
        .iter()
        .map(|r| geo::Polygon::new(geo_ring(r), vec![]))
        .collect();
    // Subtract one ring at a time instead of one big `MultiPolygon`: `(A - B)
    // - C == A - (B∪C)`. `i_overlay` is not reliable on a subtrahend of many
    // polygons that share edges: adding an unrelated coverage ring can bring
    // back ground that was already clipped away. `hazard.extent` stays a safe
    // filter while `acc` shrinks, and it skips most rings on a long route.
    let mut acc = geo::MultiPolygon::new(hazard_polys);
    for ring in finer_coverage {
        // Nothing left to clip away.
        if acc.0.is_empty() {
            break;
        }
        if !extent_overlaps_ring(&hazard.extent, ring) {
            continue;
        }
        let one = geo::MultiPolygon::new(vec![geo::Polygon::new(geo_ring(ring), vec![])]);
        acc = acc.difference(&one);
    }
    finish_union(acc.0)
}

/// Does `ring`'s bounding box overlap `extent` at all? A cheap, conservative
/// pre-filter for [`clip_to_authority`]'s per-ring fold.
fn extent_overlaps_ring(extent: &Extent, ring: &[WorldXy]) -> bool {
    if ring.is_empty() {
        return false;
    }
    let (mut xmin, mut xmax, mut ymin, mut ymax) = (i32::MAX, i32::MIN, i32::MAX, i32::MIN);
    for p in ring {
        xmin = xmin.min(p.x);
        xmax = xmax.max(p.x);
        ymin = ymin.min(p.y);
        ymax = ymax.max(p.y);
    }
    extent.intersects(&Extent::new(xmin, xmax, ymin, ymax))
}

/// Union, round-and-reunion, and flatten `polys` into a [`HazardIndex`]'s
/// `rings`/`extent` shape. Shared with `routing::preference`'s class unions.
/// `None` when `polys` is empty.
pub(crate) fn finish_union(polys: Vec<geo::Polygon<f64>>) -> Option<HazardIndex> {
    finish_union_framed(polys, None)
}

/// The float box `i_overlay` sizes its integer grid from. Its offset (the box
/// centre) and power-of-two scale both follow the input's bounds, so the same
/// geometry unioned with different company snaps differently. `[min_x, max_x,
/// min_y, max_y]`.
pub(crate) type UnionFrame = [f64; 4];

/// The frame [`union_polys_framed`] derives from `polys` on its own — the bbox
/// of every ring it keeps. `None` when it keeps none.
pub(crate) fn union_input_frame(polys: &[geo::Polygon<f64>]) -> Option<UnionFrame> {
    let mut f: Option<UnionFrame> = None;
    for poly in polys {
        for ring in std::iter::once(poly.exterior()).chain(poly.interiors()) {
            let mut n = ring.0.len();
            if n > 1 && ring.0.first() == ring.0.last() {
                n -= 1;
            }
            if n < 3 {
                continue;
            }
            for c in &ring.0[..n] {
                let g = f.get_or_insert([c.x, c.x, c.y, c.y]);
                g[0] = g[0].min(c.x);
                g[1] = g[1].max(c.x);
                g[2] = g[2].min(c.y);
                g[3] = g[3].max(c.y);
            }
        }
    }
    f
}

/// The smallest frame holding both.
pub(crate) fn merge_frames(a: Option<UnionFrame>, b: Option<UnionFrame>) -> Option<UnionFrame> {
    match (a, b) {
        (Some(a), Some(b)) => Some([
            a[0].min(b[0]),
            a[1].max(b[1]),
            a[2].min(b[2]),
            a[3].max(b[3]),
        ]),
        (a, None) => a,
        (None, b) => b,
    }
}

/// [`finish_union`] on the integer grid `frame` gives instead of the one
/// `polys`' own bounds give. Hand it the frame of a larger input that `polys`
/// was cropped from and, inside the crop, the union snaps the way that larger
/// input's union would have — query-time cropping
/// (`routing::artifact::constraints::CellConstraints::cropped`) relies on it.
/// Every vertex of `polys` must lie inside `frame`.
///
/// The second (post-rounding) union gets `frame` rounded out to whole units:
/// its uncropped twin sizes from integer bounds too, so both grids share a
/// centre on the half-unit lattice and, at the same power-of-two scale, the
/// same points.
pub(crate) fn finish_union_framed(
    polys: Vec<geo::Polygon<f64>>,
    frame: Option<UnionFrame>,
) -> Option<HazardIndex> {
    if polys.is_empty() {
        return None;
    }

    let unioned = union_polys_framed(&polys, frame);

    // Round every vertex to world-unit (≈7 cm) precision, then self-union
    // again. Rounding each vertex on its own can pinch a narrow feature shut
    // or make a ring touch itself; the second union cleans that up. Without
    // it, a larger margin can open a passage that a smaller one closes.
    let rounded: Vec<geo::Polygon<f64>> = unioned.0.iter().map(round_to_world_precision).collect();
    let cleaned = union_polys_framed(
        &rounded,
        frame.map(|f| [f[0].floor(), f[1].ceil(), f[2].floor(), f[3].ceil()]),
    );

    let mut rings = Vec::new();
    let mut extent = Extent::invalid();
    for poly in &cleaned.0 {
        push_ring(poly.exterior(), true, &mut rings, &mut extent);
        for hole in poly.interiors() {
            push_ring(hole, false, &mut rings, &mut extent);
        }
    }
    (!rings.is_empty()).then_some(HazardIndex { rings, extent })
}

/// `geo::unary_union`, but on `i_overlay` 9 directly: geo 0.33's bundled
/// `i_overlay` 4.5 loops forever on some real ring-clipped inputs.
///
/// Each polygon is oriented first (exterior CCW, holes CW) and unioned under
/// `NonZero`, so the result never depends on which ring comes first.
/// `geo::unary_union` picks `Positive`/`Negative` from the first ring alone
/// and drops any polygon wound the other way.
///
/// On `frame`'s grid (see [`finish_union_framed`]), or on the input's own
/// bounds when `None`.
fn union_polys_framed(
    polys: &[geo::Polygon<f64>],
    frame: Option<UnionFrame>,
) -> geo::MultiPolygon<f64> {
    use geo::orient::{Direction, Orient};
    use i_overlay::core::fill_rule::FillRule;
    use i_overlay::core::overlay_rule::OverlayRule;
    use i_overlay::float::overlay::{FloatOverlay, OverlayOptions};
    use i_overlay::i_float::adapter::FloatPointAdapter;
    use i_overlay::i_float::float::rect::FloatRect;

    fn open_ring(ls: &geo::LineString<f64>) -> Vec<[f64; 2]> {
        let mut v: Vec<[f64; 2]> = ls.coords().map(|c| [c.x, c.y]).collect();
        if v.len() > 1 && v.first() == v.last() {
            v.pop();
        }
        v
    }
    fn closed_ring(r: Vec<[f64; 2]>) -> geo::LineString<f64> {
        geo::LineString::new(r.into_iter().map(|[x, y]| geo::Coord { x, y }).collect())
    }

    let mut subj: Vec<Vec<[f64; 2]>> = Vec::new();
    for poly in polys {
        let poly = poly.orient(Direction::Default);
        subj.push(open_ring(poly.exterior()));
        subj.extend(poly.interiors().iter().map(open_ring));
    }
    subj.retain(|r| r.len() >= 3);
    if subj.is_empty() {
        return geo::MultiPolygon::new(vec![]);
    }
    let shapes = match frame {
        None => FloatOverlay::with_subj_custom(&subj, OverlayOptions::ogc(), Default::default())
            .overlay(OverlayRule::Subject, FillRule::NonZero),
        Some([x0, x1, y0, y1]) => {
            let rect = FloatRect::new(x0, x1, y0, y1).expect("finite union frame");
            let adapter = FloatPointAdapter::<[f64; 2], i32>::new_conservative(rect);
            let capacity = subj.iter().map(Vec::len).sum();
            FloatOverlay::new_custom(adapter, OverlayOptions::ogc(), Default::default(), capacity)
                .unsafe_add_source(&subj, i_overlay::core::overlay::ShapeType::Subject)
                .overlay(OverlayRule::Subject, FillRule::NonZero)
        }
    };
    geo::MultiPolygon::new(
        shapes
            .into_iter()
            .filter(|s| !s.is_empty())
            .map(|mut s| {
                let exterior = closed_ring(s.remove(0));
                geo::Polygon::new(exterior, s.into_iter().map(closed_ring).collect())
            })
            .collect(),
    )
}

/// Round every vertex of `poly` to the nearest whole world unit. The result
/// needs a self-union afterwards (see [`finish_union_framed`]).
fn round_to_world_precision(poly: &geo::Polygon<f64>) -> geo::Polygon<f64> {
    let round_ring = |ls: &geo::LineString<f64>| -> geo::LineString<f64> {
        geo::LineString::new(
            ls.coords()
                .map(|c| geo::Coord {
                    x: c.x.round(),
                    y: c.y.round(),
                })
                .collect(),
        )
    };
    geo::Polygon::new(
        round_ring(poly.exterior()),
        poly.interiors().iter().map(round_ring).collect(),
    )
}

/// Is `p` inside the unsafe-water union? Nonzero winding over
/// [`HazardIndex::rings`]: sum the sign of every ring that contains `p`; `p`
/// is covered iff the total is nonzero. Needs no hole-to-exterior grouping.
pub fn hazard_contains(idx: &HazardIndex, p: WorldXy) -> bool {
    rings_contain(&idx.rings, p)
}

/// Like [`hazard_contains`], but for a query point given as an exact fraction
/// — `(x, y)` = `scale` × the true point's own coordinates.
///
/// Use it for a point that is not a lattice point, such as a step along a line
/// between two `WorldXy`. Rounding that step first can move it off the line,
/// which flips the verdict for a route that runs along a hazard's boundary, as
/// shortest paths do.
pub fn hazard_contains_scaled(idx: &HazardIndex, x: i64, y: i64, scale: i64) -> bool {
    rings_contain_scaled(&idx.rings, x, y, scale)
}

/// The nonzero-winding test [`hazard_contains`] runs, on a plain ring slice,
/// so rings from several cells can be tested together.
///
/// A point exactly on a ring's boundary is not contained, for any ring — see
/// [`ring_crossing_odd_scaled`].
pub(crate) fn rings_contain(rings: &[Vec<WorldXy>], p: WorldXy) -> bool {
    rings_contain_scaled(rings, p.x as i64, p.y as i64, 1)
}

/// Like [`rings_contain`], but the query point is given pre-scaled: `(px, py)`
/// = `scale` × the true point's own coordinates.
///
/// `routing::visibility::visible` tests a segment's midpoint with it, passing
/// the undivided sum `(a.x + b.x, a.y + b.y)` at `scale = 2`. Halving in
/// integers would move the sample off the line by up to half a unit, enough to
/// land on the wrong side of a boundary the segment runs along.
pub(crate) fn rings_contain_scaled(rings: &[Vec<WorldXy>], px: i64, py: i64, scale: i64) -> bool {
    let mut winding = 0i32;
    for ring in rings {
        if ring.len() < 3 {
            continue;
        }
        match ring_crossing_odd_scaled(ring, px, py, scale) {
            None => return false,
            Some(true) => winding += if signed_area2_world(ring) > 0 { 1 } else { -1 },
            Some(false) => {}
        }
    }
    winding != 0
}

/// Ray-casting point-in-simple-polygon test: does a rightward ray from `(px,
/// py)` (= `scale` × the true query point) cross `ring`'s edges (each vertex
/// likewise scaled) an odd number of times? `None` when the point lies exactly
/// on an edge: ray-casting answers that case at random, and a route along a
/// hazard's boundary asks it all the time. Ignores orientation;
/// [`rings_contain_scaled`] weights each ring by its sign.
fn ring_crossing_odd_scaled(ring: &[WorldXy], px: i64, py: i64, scale: i64) -> Option<bool> {
    let mut inside = false;
    let n = ring.len();
    for i in 0..n {
        let a = ring[i];
        let b = ring[(i + 1) % n];
        let (ax, ay) = (a.x as i64 * scale, a.y as i64 * scale);
        let (bx, by) = (b.x as i64 * scale, b.y as i64 * scale);
        if point_on_segment(ax, ay, bx, by, px, py) {
            return None;
        }
        if (ay > py) != (by > py) {
            // x_at_y = ax + (py-ay)*(bx-ax)/(by-ay); compare to px without
            // dividing: multiply both sides by (by-ay), flipping the
            // inequality when it's negative.
            let den = by - ay;
            let lhs = (bx - ax) * (py - ay);
            let rhs = (px - ax) * den;
            let crosses = if den > 0 { lhs > rhs } else { lhs < rhs };
            if crosses {
                inside = !inside;
            }
        }
    }
    Some(inside)
}

/// Exact (integer) test: does `(px, py)` lie on the closed segment
/// `(ax,ay)`-`(bx,by)`? Every argument is already scaled by the caller; at
/// `scale <= 2` and `WorldXy`'s `i32` range, every product fits `i64`.
fn point_on_segment(ax: i64, ay: i64, bx: i64, by: i64, px: i64, py: i64) -> bool {
    let cross = (bx - ax) * (py - ay) - (by - ay) * (px - ax);
    if cross != 0 {
        return false;
    }
    px >= ax.min(bx) && px <= ax.max(bx) && py >= ay.min(by) && py <= ay.max(by)
}

/// `RESTRN` values that affect a vessel just passing through: entry
/// prohibited/restricted (7, 8), no wake (13), area to be avoided (14), speed
/// restricted (27). An area carrying only others (anchoring, fishing, diving,
/// …) is no reason to route round it.
pub(crate) const PASSAGE_RESTRN: [i64; 5] = [7, 8, 13, 14, 27];

/// Does `f` (a `RESARE`/`MIPARE`) restrict passage? `true` when `RESTRN` is
/// absent, so a firing range charted without it stays visible.
pub(crate) fn restricts_passage(f: &Feature) -> bool {
    match f.attr("RESTRN").and_then(AttrValue::as_int_list) {
        Some(vals) if !vals.is_empty() => vals.iter().any(|v| PASSAGE_RESTRN.contains(v)),
        _ => true,
    }
}

/// Words a caution area's text is made of when it only concerns the bottom:
/// what not to do there …
const BOTTOM_WORK: [&str; 7] = [
    "anchoring",
    "anchor",
    "fishing",
    "trawling",
    "seabed",
    "sea-bed",
    "bottom-trawling",
];
/// … and what else may be said about that.
const BOTTOM_TALK: [&str; 45] = [
    "a",
    "activities",
    "activity",
    "advisable",
    "advised",
    "advisible",
    "against",
    "and",
    "any",
    "are",
    "area",
    "avoided",
    "be",
    "bottom",
    "due",
    "equipment",
    "explosive",
    "explosives",
    "forbidden",
    "gas",
    "gear",
    "in",
    "is",
    "mines",
    "not",
    "of",
    "operations",
    "or",
    "ordnance",
    "other",
    "possible",
    "presence",
    "prohibited",
    "recommended",
    "should",
    "suspected",
    "the",
    "this",
    "to",
    "war",
    "warning",
    "with",
    "within",
    "on",
    "all",
];

/// Is a caution area (`CTNARE`) only about the bottom ("Anchoring, fishing and
/// seabed operations not advisable")? Then it is nothing to a boat sailing
/// over it. The class has no attribute for this, only free text (`INFORM`), so
/// every word must be a known one: text that says anything more, or none at
/// all, keeps the area.
fn concerns_bottom_only(f: &Feature) -> bool {
    let Some(text) = f.attr("INFORM").and_then(AttrValue::as_str) else {
        return false;
    };
    let text = text.to_lowercase();
    let words = || {
        text.split(|c: char| !(c.is_alphanumeric() || c == '-'))
            .filter(|w| !w.is_empty())
    };
    words().any(|w| BOTTOM_WORK.contains(&w))
        && words().all(|w| BOTTOM_WORK.contains(&w) || BOTTOM_TALK.contains(&w))
}

/// `CATPRA`: a wind farm.
const CATPRA_WIND_FARM: i64 = 9;

/// Is an `ACHARE`, `CTNARE` or `OSPARE` a reason to go round? An offshore
/// production area is when it is a wind farm.
pub(crate) fn asks_for_caution(f: &Feature) -> bool {
    match f.acronym.as_str() {
        "CTNARE" => !concerns_bottom_only(f),
        "OSPARE" => f.attr("CATPRA").and_then(AttrValue::as_int) == Some(CATPRA_WIND_FARM),
        _ => true,
    }
}

/// Does `f` (a `RESARE`/`MIPARE`) carry `RESTRN` containing `7` (entry
/// prohibited)? `routing::preference::build_caution_union` uses the same
/// function to leave out what [`build_hazard_index`] already blocks.
///
/// `false` when `RESTRN` is absent. The attribute is optional, so its
/// absence proves neither "no restriction" nor "entry prohibited"; such a
/// `RESARE` is soft-avoided, not blocked.
pub(crate) fn entry_prohibited(f: &Feature) -> bool {
    f.attr("RESTRN")
        .and_then(AttrValue::as_int_list)
        .is_some_and(|vals| vals.contains(&RESTRN_ENTRY_PROHIBITED))
}

/// Can `f` (assumed already `BRIDGE`) open for a vessel — see
/// [`OPENABLE_BRIDGE_CATBRG`]? `false` when `CATBRG` is absent or unknown:
/// that is no evidence the bridge opens.
///
/// `as_int_list`, not `as_int`: `CATBRG` is a list attribute in the S-57
/// catalogue, and an OSENC encodes it as a string (`AttrValue::StrList`) even
/// for a single code, which `as_int` never matches.
pub(crate) fn is_openable_bridge(f: &Feature) -> bool {
    f.attr("CATBRG")
        .and_then(AttrValue::as_int_list)
        .is_some_and(|vals| vals.iter().any(|v| OPENABLE_BRIDGE_CATBRG.contains(v)))
}

fn extent_center(e: &Extent) -> WorldXy {
    WorldXy::new(
        ((e.xmin as i64 + e.xmax as i64) / 2) as i32,
        ((e.ymin as i64 + e.ymax as i64) / 2) as i32,
    )
}

/// A ground clearance `radius_m` converted to world units at `center`'s
/// latitude — see the module docs' "Buffering across latitude" section.
/// `world_from_sm` converts projected Mercator metres with no latitude term;
/// the `secant(lat)` factor here turns ground metres into those.
pub(crate) fn radius_world_units(center: WorldXy, radius_m: f64) -> f64 {
    if radius_m <= 0.0 {
        return 0.0;
    }
    let lat = worldy_to_lat(center.y);
    let cos_lat = lat.to_radians().cos().max(0.01); // no marine chart sails this close to a pole
    let projected_m = radius_m / cos_lat;
    let shifted = world_from_sm(projected_m, 0.0, center);
    (shifted.x as i64 - center.x as i64).unsigned_abs() as f64
}

/// Straight-line ground distance in metres between two world points, with the
/// same secant(lat) conversion as [`radius_world_units`]. Raw world-unit
/// deltas are not metres, so every caller measuring one should use this.
pub(crate) fn world_distance_m(a: WorldXy, b: WorldXy) -> f64 {
    let world_units = f64::from(a.x - b.x).hypot(f64::from(a.y - b.y));
    let units_per_metre = radius_world_units(a, 1.0);
    if units_per_metre <= 0.0 {
        return 0.0; // defensive: radius_world_units only returns <=0 for radius_m<=0, unreachable here
    }
    world_units / units_per_metre
}

pub(crate) fn geo_ring(pts: &[WorldXy]) -> geo::LineString<f64> {
    geo::LineString::new(
        pts.iter()
            .map(|p| geo::Coord {
                x: p.x as f64,
                y: p.y as f64,
            })
            .collect(),
    )
}

fn geo_polygon(poly: &crate::model::Polygon) -> geo::Polygon<f64> {
    geo::Polygon::new(
        geo_ring(&poly.outer),
        poly.holes.iter().map(|h| geo_ring(h)).collect(),
    )
}

/// Push `f`'s area geometry, buffered outward by `margin_m` at its own
/// latitude, onto `out`. A no-op for features without `Areas` geometry.
/// `routing::preference` calls it with `margin_m = 0.0`.
pub(crate) fn push_areas(f: &Feature, margin_m: f64, out: &mut Vec<geo::Polygon<f64>>) {
    let Some(Geometry::Areas(area_polys)) = &f.geometry else {
        return;
    };
    let r = radius_world_units(extent_center(&f.extent), margin_m);
    for poly in area_polys {
        let gp = geo_polygon(poly);
        if r > 0.0 {
            out.extend(gp.buffer(r).0);
        } else {
            out.push(gp);
        }
    }
}

/// Push a hazard feature's geometry (point, line or area), buffered by
/// `margin_m` at its own latitude. Points and lines always get at least
/// [`MIN_HAZARD_RADIUS_WORLD`], so they exist in the union as an area.
fn push_hazard_geometry(f: &Feature, margin_m: f64, out: &mut Vec<geo::Polygon<f64>>) {
    let center = extent_center(&f.extent);
    let r = radius_world_units(center, margin_m);
    match &f.geometry {
        Some(Geometry::Point(p)) => {
            let gp = geo::Point::new(p.x as f64, p.y as f64);
            out.extend(gp.buffer(r.max(MIN_HAZARD_RADIUS_WORLD)).0);
        }
        Some(Geometry::Lines(lines)) => {
            for line in lines {
                if line.len() < 2 {
                    continue;
                }
                out.extend(geo_ring(line).buffer(r.max(MIN_HAZARD_RADIUS_WORLD)).0);
            }
        }
        Some(Geometry::Areas(area_polys)) => {
            for poly in area_polys {
                let gp = geo_polygon(poly);
                if r > 0.0 {
                    out.extend(gp.buffer(r).0);
                } else {
                    out.push(gp);
                }
            }
        }
        _ => {}
    }
}

/// Nominal half-width of a preference zone charted as a line or point
/// (`NAVLNE`, `RECTRC`, cables). Preference zones get no `margin_m`, and the
/// near-zero [`MIN_HAZARD_RADIUS_WORLD`] would slip between the cell centres a
/// grid search samples. S-57 charts no width for these classes, so this is a
/// stand-in, not a charted value.
const LINE_PREFERENCE_HALF_WIDTH_M: f64 = 150.0;

/// Push a preferred-route feature's geometry (`FAIRWY`/`RECTRC`/`NAVLNE`/
/// `DWRTPT`) onto `out`: unbuffered when charted as an area, buffered by
/// [`LINE_PREFERENCE_HALF_WIDTH_M`] when charted as a line. No `Point` arm:
/// per `s57objectclasses.csv` none of the four classes permits one.
pub(crate) fn push_preferred_route_geometry(f: &Feature, out: &mut Vec<geo::Polygon<f64>>) {
    match &f.geometry {
        Some(Geometry::Areas(area_polys)) => {
            for poly in area_polys {
                out.push(geo_polygon(poly));
            }
        }
        Some(Geometry::Lines(lines)) => {
            let r = radius_world_units(extent_center(&f.extent), LINE_PREFERENCE_HALF_WIDTH_M);
            for line in lines {
                if line.len() < 2 {
                    continue;
                }
                out.extend(geo_ring(line).buffer(r).0);
            }
        }
        _ => {}
    }
}

/// Push a soft-avoid feature's geometry (`routing::preference`'s cable and
/// caution classes) onto `out`: unbuffered when charted as an area, buffered
/// by [`LINE_PREFERENCE_HALF_WIDTH_M`] when charted as a line or point. Points
/// do occur here: `PIPSOL`, `ACHARE`, `CTNARE` and `MIPARE` all permit them.
pub(crate) fn push_soft_avoid_geometry(f: &Feature, out: &mut Vec<geo::Polygon<f64>>) {
    match &f.geometry {
        Some(Geometry::Areas(area_polys)) => {
            for poly in area_polys {
                out.push(geo_polygon(poly));
            }
        }
        Some(Geometry::Lines(lines)) => {
            let r = radius_world_units(extent_center(&f.extent), LINE_PREFERENCE_HALF_WIDTH_M);
            for line in lines {
                if line.len() < 2 {
                    continue;
                }
                out.extend(geo_ring(line).buffer(r).0);
            }
        }
        Some(Geometry::Point(p)) => {
            let r = radius_world_units(extent_center(&f.extent), LINE_PREFERENCE_HALF_WIDTH_M);
            let gp = geo::Point::new(p.x as f64, p.y as f64);
            out.extend(gp.buffer(r).0);
        }
        _ => {}
    }
}

/// One `geo` ring, re-wound to [`HazardIndex::rings`]'s convention (see
/// its docs) and appended to `rings`/`extent`. Mirrors
/// `crate::coverage::Coverage`'s own `push_ring` — same convention, same
/// "drop `geo`'s closing repeat, drop degenerate rings" handling.
fn push_ring(
    ring: &geo::LineString<f64>,
    positive: bool,
    rings: &mut Vec<Vec<WorldXy>>,
    extent: &mut Extent,
) {
    let mut pts: Vec<WorldXy> = ring
        .coords()
        .map(|c| WorldXy::new(c.x.round() as i32, c.y.round() as i32))
        .collect();
    if pts.len() > 1 && pts.first() == pts.last() {
        pts.pop();
    }
    if pts.len() < 3 {
        return;
    }
    let a2 = signed_area2_world(&pts);
    if a2 == 0 {
        return;
    }
    if (a2 > 0) != positive {
        pts.reverse();
    }
    for p in &pts {
        extent.extend_point(*p);
    }
    rings.push(pts);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::coords::lat_lon_to_world;
    use crate::model::{CellMeta, Polygon};
    use std::collections::BTreeMap;

    const LAT: f64 = 55.0;
    const LON: f64 = 12.0;

    /// Many-sided blobs cut up along a grid of cells: the overlapping,
    /// edge-sharing, fractional-coordinate input that per-cell clipping
    /// hands the union. Generated from a fixed seed.
    fn clipped_pieces() -> Vec<geo::Polygon<f64>> {
        use geo::BooleanOps;
        const X0: f64 = 16_000_000.0;
        const Y0: f64 = -100_000_000.0;
        const CELL: f64 = 20_000.0;
        let mut state = 0x9E37_79B9_7F4A_7C15_u64;
        let mut rand = move |lo: f64, hi: f64| {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            lo + (hi - lo) * ((state >> 11) as f64 / (1u64 << 53) as f64)
        };
        let mut pieces = Vec::new();
        for _ in 0..14 {
            let (cx, cy) = (X0 + rand(0.0, 4.0 * CELL), Y0 + rand(0.0, 4.0 * CELL));
            let radius = rand(0.3 * CELL, 1.5 * CELL);
            let blob: Vec<geo::Coord<f64>> = (0..40)
                .map(|i| {
                    let a = f64::from(i) / 40.0 * std::f64::consts::TAU;
                    let r = radius * rand(0.55, 1.0);
                    geo::Coord {
                        x: (cx + r * a.cos()).round(),
                        y: (cy + r * a.sin()).round(),
                    }
                })
                .collect();
            let blob = geo::Polygon::new(geo::LineString::new(blob), vec![]);
            for i in 0..4 {
                for j in 0..4 {
                    let (x, y) = (X0 + f64::from(i) * CELL, Y0 + f64::from(j) * CELL);
                    // Neighbouring cells overlap or gap by a unit or two.
                    let slack = rand(-2.0, 2.0).round();
                    let cell = geo::Rect::new(
                        geo::Coord { x, y },
                        geo::Coord {
                            x: x + CELL + slack,
                            y: y + CELL + slack,
                        },
                    )
                    .to_polygon();
                    pieces.extend(blob.intersection(&cell).0);
                }
            }
        }
        assert!(pieces.len() > 60, "{} pieces", pieces.len());
        pieces
    }

    /// Handing the union the frame its input would give it anyway is a
    /// no-op: the cropped query path's grid matches the uncropped one's
    /// exactly when nothing was cropped.
    #[test]
    fn a_union_on_its_own_frame_equals_the_plain_union() {
        let polys = clipped_pieces();
        let frame = union_input_frame(&polys);
        assert!(frame.is_some());
        assert_eq!(
            finish_union(polys.clone()).map(|i| i.rings),
            finish_union_framed(polys, frame).map(|i| i.rings)
        );
    }

    /// Runs on a worker with a deadline, so a union that never returns fails
    /// this test instead of hanging the suite.
    #[test]
    fn finish_union_returns_on_many_clipped_pieces() {
        let polys = clipped_pieces();
        let input_area: f64 = {
            use geo::Area;
            polys.iter().map(|p| p.unsigned_area()).fold(0.0, f64::max)
        };
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let _ = tx.send(finish_union(polys));
        });
        let idx = rx
            .recv_timeout(std::time::Duration::from_secs(60))
            .expect("finish_union did not return within 60 s")
            .expect("non-empty union");
        assert!(!idx.rings.is_empty());
        // The union covers at least its largest input polygon.
        let union_area: f64 = idx
            .rings
            .iter()
            .map(|r| signed_area2_world(r) as f64 / 2.0)
            .sum();
        assert!(
            union_area >= input_area * 0.999,
            "{union_area} < {input_area}"
        );
    }

    /// The union must not depend on input ring orientation — a CW
    /// square overlapping a CCW one still unions to their full extent.
    #[test]
    fn union_ignores_input_winding() {
        use geo::Area;
        let sq = |x0: f64, cw: bool| {
            let mut c = vec![
                (x0, 0.0),
                (x0 + 10.0, 0.0),
                (x0 + 10.0, 10.0),
                (x0, 10.0),
                (x0, 0.0),
            ];
            if cw {
                c.reverse();
            }
            geo::Polygon::new(geo::LineString::from(c), vec![])
        };
        let u = union_polys_framed(&[sq(0.0, false), sq(5.0, true)], None);
        assert_eq!(u.0.len(), 1);
        assert!((u.unsigned_area() - 150.0).abs() < 1e-6);
        let u = union_polys_framed(&[sq(0.0, true), sq(5.0, false)], None);
        assert!((u.unsigned_area() - 150.0).abs() < 1e-6);
    }

    fn cell(features: Vec<Feature>) -> Cell {
        let mut extent = Extent::invalid();
        for f in &features {
            extent.extend(&f.extent);
        }
        Cell {
            meta: CellMeta::default(),
            features,
            extent,
        }
    }

    /// A square ring `half_side_m` metres from centre to edge (so
    /// `2*half_side_m` on a side), centred on `(lat, lon)`. Rough
    /// (equirectangular) but fine at test scales.
    fn square(lat: f64, lon: f64, half_side_m: f64) -> Vec<WorldXy> {
        let dlat = half_side_m / 111_320.0;
        let dlon = half_side_m / (111_320.0 * lat.to_radians().cos());
        vec![
            lat_lon_to_world(lat - dlat, lon - dlon),
            lat_lon_to_world(lat - dlat, lon + dlon),
            lat_lon_to_world(lat + dlat, lon + dlon),
            lat_lon_to_world(lat + dlat, lon - dlon),
            lat_lon_to_world(lat - dlat, lon - dlon),
        ]
    }

    fn lndare(lat: f64, lon: f64, side_m: f64) -> Feature {
        Feature::new(
            71,
            "LNDARE".into(),
            BTreeMap::new(),
            Some(Geometry::Areas(vec![Polygon {
                outer: square(lat, lon, side_m),
                holes: vec![],
            }])),
        )
    }

    fn unsare(lat: f64, lon: f64, side_m: f64) -> Feature {
        Feature::new(
            154,
            "UNSARE".into(),
            BTreeMap::new(),
            Some(Geometry::Areas(vec![Polygon {
                outer: square(lat, lon, side_m),
                holes: vec![],
            }])),
        )
    }

    /// A `DEPARE` carrying already-derived `drval1`/`drval2`, as it arrives
    /// after `derive::apply`. A 1 m wide band ending at `drval2`; use
    /// [`wide_depare`] when the shallow/deep edges need to differ.
    fn depare(lat: f64, lon: f64, side_m: f64, drval2: f64) -> Feature {
        wide_depare(lat, lon, side_m, drval2 - 1.0, drval2)
    }

    /// A `DEPARE` with independently chosen `drval1`/`drval2`, for a wide band
    /// whose shallow and deep edges disagree about safety.
    fn wide_depare(lat: f64, lon: f64, side_m: f64, drval1: f64, drval2: f64) -> Feature {
        let mut attrs = BTreeMap::new();
        attrs.insert("drval1".to_string(), AttrValue::Float(drval1));
        attrs.insert("drval2".to_string(), AttrValue::Float(drval2));
        Feature::new(
            42,
            "DEPARE".into(),
            attrs,
            Some(Geometry::Areas(vec![Polygon {
                outer: square(lat, lon, side_m),
                holes: vec![],
            }])),
        )
    }

    /// A `WRECKS` point carrying an already-derived `depth_value` (see
    /// `crate::derive::hazards`).
    fn wreck(lat: f64, lon: f64, depth_value: f64) -> Feature {
        let mut attrs = BTreeMap::new();
        attrs.insert("depth_value".to_string(), AttrValue::Float(depth_value));
        Feature::new(
            159,
            "WRECKS".into(),
            attrs,
            Some(Geometry::Point(lat_lon_to_world(lat, lon))),
        )
    }

    fn resare(lat: f64, lon: f64, side_m: f64, restrn: Vec<i64>) -> Feature {
        let mut attrs = BTreeMap::new();
        attrs.insert("RESTRN".to_string(), AttrValue::IntList(restrn));
        Feature::new(
            112,
            "RESARE".into(),
            attrs,
            Some(Geometry::Areas(vec![Polygon {
                outer: square(lat, lon, side_m),
                holes: vec![],
            }])),
        )
    }

    /// An `SLCONS` line — a breakwater/pier/mole as it is commonly charted.
    fn slcons_line(lat: f64, lon: f64) -> Feature {
        Feature::new(
            122,
            "SLCONS".into(),
            BTreeMap::new(),
            Some(Geometry::Lines(vec![vec![
                lat_lon_to_world(lat, lon - 0.001),
                lat_lon_to_world(lat, lon + 0.001),
            ]])),
        )
    }

    /// A `BRIDGE` point carrying `VERCLR` when `verclr` is `Some`.
    fn bridge(lat: f64, lon: f64, verclr: Option<f64>) -> Feature {
        bridge_with_catbrg(lat, lon, verclr, None)
    }

    /// A `BRIDGE` point carrying `VERCLR` and `CATBRG` when each is
    /// `Some` — for exercising the openable/fixed split
    /// [`is_openable_bridge`] draws.
    fn bridge_with_catbrg(lat: f64, lon: f64, verclr: Option<f64>, catbrg: Option<i64>) -> Feature {
        let mut attrs = BTreeMap::new();
        if let Some(v) = verclr {
            attrs.insert("VERCLR".to_string(), AttrValue::Float(v));
        }
        if let Some(c) = catbrg {
            // `StrList`, not `Int`: the form an OSENC uses for CATBRG even for
            // a single code.
            attrs.insert(
                "CATBRG".to_string(),
                AttrValue::StrList(vec![c.to_string()]),
            );
        }
        Feature::new(
            11,
            "BRIDGE".into(),
            attrs,
            Some(Geometry::Point(lat_lon_to_world(lat, lon))),
        )
    }

    /// A `CBLOHD` line carrying `VERCLR` when `verclr` is `Some`. S-57 only
    /// charts this class as a line.
    fn cblohd(lat: f64, lon: f64, verclr: Option<f64>) -> Feature {
        let mut attrs = BTreeMap::new();
        if let Some(v) = verclr {
            attrs.insert("VERCLR".to_string(), AttrValue::Float(v));
        }
        Feature::new(
            21,
            "CBLOHD".into(),
            attrs,
            Some(Geometry::Lines(vec![vec![
                lat_lon_to_world(lat, lon - 0.001),
                lat_lon_to_world(lat, lon + 0.001),
            ]])),
        )
    }

    #[test]
    fn empty_cell_yields_none() {
        assert!(build_hazard_index(&cell(vec![]), 2.0, 0.0, 0.0).is_none());
    }

    #[test]
    fn land_is_always_unsafe_regardless_of_safety_depth() {
        let c = cell(vec![lndare(LAT, LON, 200.0)]);
        assert!(build_hazard_index(&c, -100.0, 0.0, 0.0).is_some());
    }

    #[test]
    fn unsurveyed_area_is_never_a_hard_block() {
        // Unsurveyed water is soft-avoided
        // (`routing::preference::build_low_confidence_survey_union`), so a
        // lone UNSARE must produce no hazard at all.
        let c = cell(vec![unsare(LAT, LON, 200.0)]);
        assert!(build_hazard_index(&c, -100.0, 0.0, 0.0).is_none());
    }

    #[test]
    fn a_charted_breakwater_is_always_unsafe_regardless_of_safety_depth() {
        // A structure is impassable whatever the draft, exactly like LNDARE:
        // even an absurdly permissive safety depth must not let it through.
        let c = cell(vec![slcons_line(LAT, LON)]);
        assert!(build_hazard_index(&c, -100.0, 0.0, 0.0).is_some());
    }

    #[test]
    fn land_only_hazard_index_includes_land_and_slcons_but_not_unsare() {
        // The two unconditional classes, each alone, must both produce a
        // land-only union. UNSARE alone must produce none.
        for c in [
            cell(vec![lndare(LAT, LON, 200.0)]),
            cell(vec![slcons_line(LAT, LON)]),
        ] {
            assert!(build_land_only_hazard_index(&c, 0.0).is_some());
        }
        assert!(build_land_only_hazard_index(&cell(vec![unsare(LAT, LON, 200.0)]), 0.0).is_none());
    }

    #[test]
    fn land_only_hazard_index_excludes_every_conditional_class() {
        // The caller adds this union without authority-clipping, so no
        // depth/wreck/restricted-area/bridge/unsurveyed hazard may come along.
        let c = cell(vec![
            depare(LAT, LON, 200.0, 1.0), // shallow enough to matter, if it counted
            wreck(LAT, LON, 1.0),         // ditto
            resare(LAT, LON, 200.0, vec![7]), // entry-prohibited, if it counted
            bridge(LAT, LON, None),       // no VERCLR, would block if it counted
            unsare(LAT, LON, 200.0),
        ]);
        assert!(build_land_only_hazard_index(&c, 0.0).is_none());
    }

    #[test]
    fn a_bare_breakwater_line_still_gets_an_area() {
        // SLCONS is mostly charted as a line, which needs the minimum buffer
        // or it vanishes.
        let c = cell(vec![slcons_line(LAT, LON)]);
        let idx = build_hazard_index(&c, 3.0, 0.0, 0.0).expect("a line hazard with margin 0");
        assert!(hazard_contains(&idx, lat_lon_to_world(LAT, LON)));
    }

    #[test]
    fn shallow_depare_is_unsafe_deep_is_not() {
        let shallow = cell(vec![depare(LAT, LON, 200.0, 1.0)]);
        let deep = cell(vec![depare(LAT, LON, 200.0, 20.0)]);
        assert!(build_hazard_index(&shallow, 3.0, 0.0, 0.0).is_some());
        assert!(build_hazard_index(&deep, 3.0, 0.0, 0.0).is_none());
    }

    #[test]
    fn a_limit_closes_what_is_shallower_not_what_begins_there() {
        // "Stay out of 2 m" is 0-2 m, not 2-4 m.
        let c = cell(vec![wide_depare(LAT, LON, 200.0, 2.0, 4.0)]);
        assert!(build_hazard_index(&c, 2.0, 0.0, 0.0).is_none());
        assert!(build_hazard_index(&c, 2.1, 0.0, 0.0).is_some());
        // A sum that comes out a hair above is the same limit.
        assert!(!too_shallow(3.3, 1.1 + 2.2));
        // What dries is no water for any boat.
        assert!(too_shallow(0.0, 0.0));
    }

    #[test]
    fn wide_shallow_depare_band_is_unsafe_even_with_a_deep_far_edge() {
        // The bottom can be anywhere between drval1 and drval2, so the shallow
        // edge must gate, however far the deep edge (4 m) is past the safety
        // depth.
        let c = cell(vec![wide_depare(LAT, LON, 200.0, 0.0, 4.0)]);
        assert!(build_hazard_index(&c, 2.3, 0.0, 0.0).is_some());

        let c = cell(vec![wide_depare(LAT, LON, 200.0, 0.0, 10.0)]);
        assert!(build_hazard_index(&c, 2.3, 0.0, 0.0).is_some());

        // A band whose shallow edge already clears the safety depth is safe,
        // however deep its far edge goes.
        let c = cell(vec![wide_depare(LAT, LON, 200.0, 5.0, 30.0)]);
        assert!(build_hazard_index(&c, 2.3, 0.0, 0.0).is_none());
    }

    #[test]
    fn shallow_hazard_point_is_unsafe_deep_one_is_not() {
        let shallow = cell(vec![wreck(LAT, LON, 1.0)]);
        let deep = cell(vec![wreck(LAT, LON, 50.0)]);
        assert!(build_hazard_index(&shallow, 3.0, 0.0, 0.0).is_some());
        assert!(build_hazard_index(&deep, 3.0, 0.0, 0.0).is_none());
    }

    #[test]
    fn a_bare_hazard_point_still_gets_an_area() {
        // margin_m = 0: the point still has to become a polygon, via
        // MIN_HAZARD_RADIUS_WORLD, or it would vanish from the union.
        let c = cell(vec![wreck(LAT, LON, 1.0)]);
        let idx = build_hazard_index(&c, 3.0, 0.0, 0.0).expect("a shallow wreck is unsafe");
        assert!(idx.extent.valid);
        assert!(idx.extent.xmax > idx.extent.xmin);
        assert!(idx.extent.ymax > idx.extent.ymin);
    }

    #[test]
    fn margin_widens_the_union() {
        let no_margin = cell(vec![lndare(LAT, LON, 200.0)]);
        let with_margin = cell(vec![lndare(LAT, LON, 200.0)]);
        let a = build_hazard_index(&no_margin, 2.0, 0.0, 0.0).unwrap();
        let b = build_hazard_index(&with_margin, 2.0, 100.0, 0.0).unwrap();
        let width = |idx: &HazardIndex| (idx.extent.xmax - idx.extent.xmin) as i64;
        assert!(
            width(&b) > width(&a),
            "a 100m margin must widen the hazard extent: {} vs {}",
            width(&a),
            width(&b)
        );
    }

    #[test]
    fn entry_prohibited_restricted_area_is_unsafe() {
        let c = cell(vec![resare(LAT, LON, 200.0, vec![7])]);
        assert!(build_hazard_index(&c, 2.0, 0.0, 0.0).is_some());
    }

    #[test]
    fn restricted_area_without_entry_prohibited_is_ignored() {
        // RESTRN present, but only "fishing prohibited" (3): passable, not a
        // hard hazard.
        let c = cell(vec![resare(LAT, LON, 200.0, vec![3])]);
        assert!(build_hazard_index(&c, 2.0, 0.0, 0.0).is_none());
    }

    // ── Air draft: BRIDGE/CBLOHD vertical-clearance blocking ────────────

    #[test]
    fn air_draft_off_by_default_ignores_an_otherwise_blocking_bridge() {
        // A mast far taller than the charted clearance — would block at
        // any positive air_draft_m — but air_draft_m itself is 0.0 (off).
        let c = cell(vec![bridge(LAT, LON, Some(10.0))]);
        assert!(build_hazard_index(&c, 2.0, 0.0, 0.0).is_none());
    }

    #[test]
    fn a_mast_taller_than_the_charted_clearance_is_blocked() {
        let c = cell(vec![bridge(LAT, LON, Some(10.0))]);
        assert!(build_hazard_index(&c, 2.0, 0.0, 15.0).is_some());
    }

    #[test]
    fn a_mast_shorter_than_the_charted_clearance_is_not_blocked() {
        let c = cell(vec![bridge(LAT, LON, Some(10.0))]);
        assert!(build_hazard_index(&c, 2.0, 0.0, 5.0).is_none());
    }

    #[test]
    fn a_mast_exactly_at_the_charted_clearance_is_blocked() {
        // >= VERCLR, not >: a mast needs some air, unlike a limit on depth,
        // which is the skipper's own number.
        let c = cell(vec![bridge(LAT, LON, Some(10.0))]);
        assert!(build_hazard_index(&c, 2.0, 0.0, 10.0).is_some());
    }

    #[test]
    fn a_mast_a_hair_under_the_charted_clearance_is_not_blocked() {
        let c = cell(vec![bridge(LAT, LON, Some(10.0))]);
        assert!(build_hazard_index(&c, 2.0, 0.0, 9.999).is_none());
    }

    #[test]
    fn a_bridge_with_no_verclr_is_blocked_regardless_of_air_draft() {
        // Unknown clearance blocks, even for a dinghy-scale air draft.
        let c = cell(vec![bridge(LAT, LON, None)]);
        assert!(build_hazard_index(&c, 2.0, 0.0, 0.1).is_some());
    }

    #[test]
    fn an_openable_bridge_the_boat_cannot_clear_closed_is_not_a_hard_block() {
        // CATBRG=2 (opening bridge), VERCLR too low for this mast: not a hard
        // block.
        let c = cell(vec![bridge_with_catbrg(LAT, LON, Some(10.0), Some(2))]);
        assert!(build_hazard_index(&c, 2.0, 0.0, 18.0).is_none());
    }

    #[test]
    fn a_string_list_encoded_catbrg_is_read_correctly_not_silently_dropped() {
        // Pins the wire shape itself: a chart carries `CATBRG:
        // StrList(["2"])`, not a bare `AttrValue::Int(2)`. Built directly, so
        // it does not depend on `bridge_with_catbrg`.
        let mut attrs = BTreeMap::new();
        attrs.insert("VERCLR".to_string(), AttrValue::Float(10.0));
        attrs.insert(
            "CATBRG".to_string(),
            AttrValue::StrList(vec!["2".to_string()]),
        );
        let f = Feature::new(
            11,
            "BRIDGE".into(),
            attrs,
            Some(Geometry::Point(lat_lon_to_world(LAT, LON))),
        );
        let c = cell(vec![f]);
        assert!(
            build_hazard_index(&c, 2.0, 0.0, 18.0).is_none(),
            "a StrList-encoded opening CATBRG must exempt this bridge from the hard block"
        );
        assert!(build_openable_bridge_union(&c, 18.0).is_some());
    }

    #[test]
    fn a_fixed_bridge_the_boat_cannot_clear_is_still_a_hard_block() {
        // CATBRG=1 (fixed bridge): the openable exemption must not apply to
        // every BRIDGE.
        let c = cell(vec![bridge_with_catbrg(LAT, LON, Some(10.0), Some(1))]);
        assert!(build_hazard_index(&c, 2.0, 0.0, 18.0).is_some());
    }

    #[test]
    fn a_bridge_with_no_catbrg_at_all_is_still_a_hard_block() {
        // No CATBRG: no evidence that the bridge opens.
        let c = cell(vec![bridge_with_catbrg(LAT, LON, Some(10.0), None)]);
        assert!(build_hazard_index(&c, 2.0, 0.0, 18.0).is_some());
    }

    #[test]
    fn a_bridge_type_this_router_does_not_recognise_is_still_a_hard_block() {
        // CATBRG=999 is outside the S-57 domain: unknown is not openable.
        let c = cell(vec![bridge_with_catbrg(LAT, LON, Some(10.0), Some(999))]);
        assert!(build_hazard_index(&c, 2.0, 0.0, 18.0).is_some());
    }

    #[test]
    fn an_openable_bridge_the_boat_clears_fine_is_neither_blocked_nor_flagged() {
        // Plenty of clearance: not a hard block, and nothing to check manually
        // either.
        let c = cell(vec![bridge_with_catbrg(LAT, LON, Some(30.0), Some(2))]);
        assert!(build_hazard_index(&c, 2.0, 0.0, 18.0).is_none());
        assert!(build_openable_bridge_union(&c, 18.0).is_none());
    }

    #[test]
    fn openable_bridge_union_includes_exactly_the_bridges_the_hard_union_excludes_for_it() {
        // For every CATBRG case, a BRIDGE the boat cannot clear closed is
        // claimed by exactly one of `build_hazard_index` (hard block) and
        // `build_openable_bridge_union` (check manually).
        for catbrg in [
            None,
            Some(1),
            Some(2),
            Some(3),
            Some(4),
            Some(5),
            Some(6),
            Some(7),
            Some(8),
            Some(9),
            Some(999),
        ] {
            let c = cell(vec![bridge_with_catbrg(LAT, LON, Some(10.0), catbrg)]);
            let hard = build_hazard_index(&c, 2.0, 0.0, 18.0).is_some();
            let check_manually = build_openable_bridge_union(&c, 18.0).is_some();
            assert_ne!(
                hard, check_manually,
                "CATBRG={catbrg:?} must be claimed by exactly one tier (hard={hard}, check_manually={check_manually})"
            );
        }
    }

    #[test]
    fn openable_bridge_union_is_off_by_default_like_the_hard_air_draft_check() {
        let c = cell(vec![bridge_with_catbrg(LAT, LON, Some(10.0), Some(2))]);
        assert!(build_openable_bridge_union(&c, 0.0).is_none());
    }

    #[test]
    fn an_overhead_cable_is_gated_the_same_way_as_a_bridge() {
        let low = cell(vec![cblohd(LAT, LON, Some(12.0))]);
        let high = cell(vec![cblohd(LAT, LON, Some(30.0))]);
        assert!(build_hazard_index(&low, 2.0, 0.0, 18.0).is_some());
        assert!(build_hazard_index(&high, 2.0, 0.0, 18.0).is_none());
    }

    #[test]
    fn a_cable_with_no_verclr_is_blocked_regardless_of_air_draft() {
        let c = cell(vec![cblohd(LAT, LON, None)]);
        assert!(build_hazard_index(&c, 2.0, 0.0, 0.1).is_some());
    }

    #[test]
    fn a_bare_bridge_point_still_gets_an_area() {
        // A blocked BRIDGE point must not vanish from the union at margin_m=0.
        let c = cell(vec![bridge(LAT, LON, Some(5.0))]);
        let idx = build_hazard_index(&c, 2.0, 0.0, 20.0).expect("a too-low bridge is unsafe");
        assert!(idx.extent.valid);
        assert!(idx.extent.xmax > idx.extent.xmin);
        assert!(idx.extent.ymax > idx.extent.ymin);
    }

    #[test]
    fn a_hazard_fully_inside_another_does_not_enlarge_the_union() {
        // A wreck well inside a shallow DEPARE's buffered footprint adds no
        // new area: the union merges overlaps instead of concatenating
        // polygons. A 20 m margin, because a disc at the minimum radius is
        // only ~0.15 m across and rounds unpredictably.
        let margin = 20.0;
        let depare_only = cell(vec![depare(LAT, LON, 300.0, 1.0)]);
        let with_wreck = cell(vec![depare(LAT, LON, 300.0, 1.0), wreck(LAT, LON, 1.0)]);
        let a = build_hazard_index(&depare_only, 3.0, margin, 0.0).unwrap();
        let b = build_hazard_index(&with_wreck, 3.0, margin, 0.0).unwrap();
        assert_eq!(a.extent, b.extent);
    }

    #[test]
    fn contains_true_inside_a_hazard_false_outside() {
        let c = cell(vec![lndare(LAT, LON, 200.0)]);
        let idx = build_hazard_index(&c, 2.0, 0.0, 0.0).unwrap();
        assert!(hazard_contains(&idx, lat_lon_to_world(LAT, LON)));
        assert!(!hazard_contains(&idx, lat_lon_to_world(LAT + 1.0, LON)));
    }

    #[test]
    fn contains_is_false_inside_a_hole() {
        // Built by hand: no source produces a hole today, but the
        // nonzero-winding query must handle one, since Coverage's rings can
        // carry them.
        let outer = square(LAT, LON, 300.0); // positive: signed_area2_world > 0 by construction below
        let hole = square(LAT, LON, 100.0);
        let mut extent = Extent::invalid();
        for p in outer.iter().chain(hole.iter()) {
            extent.extend_point(*p);
        }
        // normalize signs exactly like push_ring does: outer positive, hole negative
        let mut outer = outer;
        if signed_area2_world(&outer) < 0 {
            outer.reverse();
        }
        let mut hole = hole;
        if signed_area2_world(&hole) > 0 {
            hole.reverse();
        }
        let idx = HazardIndex {
            rings: vec![outer, hole],
            extent,
        };
        // in the annulus (inside outer, outside hole): unsafe
        assert!(hazard_contains(
            &idx,
            lat_lon_to_world(LAT + 250.0 / 111_320.0, LON)
        ));
        // inside the hole: safe
        assert!(!hazard_contains(&idx, lat_lon_to_world(LAT, LON)));
        // fully outside both: safe
        assert!(!hazard_contains(&idx, lat_lon_to_world(LAT + 10.0, LON)));
    }

    #[test]
    fn radius_grows_with_latitude() {
        // WebMercator stretch (secant(lat)): the same real-world radius is
        // more world units at 60N than at the equator.
        let equator = WorldXy::new(lat_lon_to_world(0.0, 0.0).x, lat_lon_to_world(0.0, 0.0).y);
        let sixty_north =
            WorldXy::new(lat_lon_to_world(60.0, 0.0).x, lat_lon_to_world(60.0, 0.0).y);
        let r_eq = radius_world_units(equator, 100.0);
        let r_60 = radius_world_units(sixty_north, 100.0);
        // secant(60deg) = 2: the 60N radius should be ~double the equator's.
        assert!(
            (r_60 / r_eq - 2.0).abs() < 0.05,
            "expected ~2x, got r_eq={r_eq} r_60={r_60} ratio={}",
            r_60 / r_eq
        );
    }

    // ── clip_to_authority: a finer chart's coverage wins over a coarser
    // chart's hazard claim over the same ground ──

    #[test]
    fn finer_coverage_removes_the_coarse_hazard_it_overlaps() {
        // A coarse cell's 1000 m "land" square, and a finer cell's 300 m
        // coverage square entirely inside it. The finer chart's own hazards
        // are built separately; this call only removes the coarse claim from
        // the ground the finer chart covers.
        let coarse_hazard =
            build_hazard_index(&cell(vec![lndare(LAT, LON, 1000.0)]), 3.0, 0.0, 0.0)
                .expect("coarse cell charts land");
        let finer_coverage = vec![square(LAT, LON, 300.0)];

        let clipped = clip_to_authority(&coarse_hazard, &finer_coverage)
            .expect("hazard remains outside the finer coverage");

        // Dead centre (inside the finer cell's coverage) is no longer claimed
        // by the coarse hazard...
        let centre = lat_lon_to_world(LAT, LON);
        assert!(!hazard_contains(&clipped, centre), "{clipped:?}");
        // ...but a point in the coarse square and outside the finer cell's
        // coverage is still unsafe.
        let still_coarse_only =
            lat_lon_to_world(LAT, LON + (700.0 / (111_320.0 * LAT.to_radians().cos())));
        assert!(hazard_contains(&clipped, still_coarse_only), "{clipped:?}");
    }

    #[test]
    fn no_finer_coverage_leaves_the_hazard_unchanged() {
        let hazard =
            build_hazard_index(&cell(vec![lndare(LAT, LON, 500.0)]), 3.0, 0.0, 0.0).unwrap();
        let clipped = clip_to_authority(&hazard, &[]).unwrap();
        assert_eq!(clipped, hazard);
    }

    #[test]
    fn finer_coverage_disjoint_from_the_hazard_changes_nothing() {
        let hazard =
            build_hazard_index(&cell(vec![lndare(LAT, LON, 200.0)]), 3.0, 0.0, 0.0).unwrap();
        let elsewhere_coverage = vec![square(LAT + 5.0, LON + 5.0, 200.0)];
        let clipped = clip_to_authority(&hazard, &elsewhere_coverage).unwrap();
        assert_eq!(clipped, hazard);
    }

    #[test]
    fn finer_coverage_can_consume_the_whole_hazard() {
        // The finer chart's coverage fully contains the coarse hazard —
        // nothing coarse-only survives.
        let hazard =
            build_hazard_index(&cell(vec![lndare(LAT, LON, 100.0)]), 3.0, 0.0, 0.0).unwrap();
        let big_finer_coverage = vec![square(LAT, LON, 1000.0)];
        assert!(clip_to_authority(&hazard, &big_finer_coverage).is_none());
    }

    /// Subtracting one more coverage ring can never bring ground back.
    /// `geo`'s `difference` breaks that on this input when the rings are
    /// subtracted together; [`clip_to_authority`] subtracts one at a time.
    #[test]
    fn clipping_stays_monotonic_as_more_coverage_joins_the_subtrahend() {
        type Ring = &'static [(i32, i32)];
        let world = |r: &[(i32, i32)]| -> Vec<WorldXy> {
            r.iter().map(|&(x, y)| WorldXy { x, y }).collect()
        };
        // Generated shapes, world coordinates.
        const HAZARD: Ring = &[
            (16003154, -99997096),
            (16002014, -99996055),
            (16003159, -99999708),
        ];
        const BASE: Ring = &[
            (16002765, -99997007),
            (16002793, -99996937),
            (16002454, -99997165),
        ];
        const EXTRA: Ring = &[
            (16002871, -99996863),
            (16002783, -99996944),
            (16002751, -99997004),
        ];
        let hit = WorldXy {
            x: 16002774,
            y: -99996975,
        };

        let hazard = finish_union(vec![geo::Polygon::new(geo_ring(&world(HAZARD)), vec![])])
            .expect("the hazard ring is non-empty");
        let mut coverage = vec![world(BASE)];
        // `None` means everything was clipped away.
        let still_hits = |clipped: &Option<HazardIndex>| {
            clipped
                .as_ref()
                .is_some_and(|idx| hazard_contains(idx, hit))
        };

        assert!(hazard_contains(&hazard, hit));
        let clipped = clip_to_authority(&hazard, &coverage);
        assert!(
            !still_hits(&clipped),
            "BASE must clip the point: {clipped:?}"
        );

        coverage.push(world(EXTRA));
        let clipped = clip_to_authority(&hazard, &coverage);
        assert!(
            !still_hits(&clipped),
            "one more coverage ring un-clipped the point: {clipped:?}"
        );
    }
}
