// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! The hard-constraint and soft-cost feature sets, with the CATZOC horizontal
//! buffer applied per feature.
//!
//! On top of what `routing::hazards` blocks:
//!
//! | Class | Rule |
//! |---|---|
//! | `PONTON` `FLODOC` `HULKES` `DAMCON` `DYKCON` `CAUSWY` `PILPNT` `MORFAC` `GATCON` | hard block |
//! | `LOKBSN` | not blocking: a lock basin is water |
//! | `UNSARE` | not blocking: soft survey cost and `check_manually` |
//! | absent `M_COVR` coverage | hard block, but grace-eligible |
//! | `SOUNDG` | each sounding shallower than required is a point hazard |
//! | `PIPOHD` `CONVYR` | air-draft block, same rule as `BRIDGE`/`CBLOHD` |
//! | `RESARE` `RESTRN=8` | hard block unless `allow_restricted_entry` |
//! | `RESARE` `RESTRN=14` | heavy soft cost, never a block |
//! | `MARCUL` `FSHFAC` | areas: soft caution cost; points/lines: hard block unless `allow_restricted_entry` |
//!
//! - A missing attribute is no evidence of safety: a `WRECKS`/`OBSTRN`/
//!   `UWTROC` without `VALSOU`, or a `BRIDGE`/`CBLOHD`/`PIPOHD`/`CONVYR`
//!   without `VERCLR`, blocks.
//! - `CATBRG` and `RESTRN` are list attributes: read them with `as_int_list`,
//!   because an OSENC encodes even one value as a string.
//! - `SLCONS` is filtered by `CATSLC`, see [`NON_BLOCKING_CATSLC`].
//! - Water charted exactly as deep as a limit is deep enough, for the hard
//!   limit and the soft tiers alike: see `hazards::too_shallow`.

use std::sync::Arc;

use geo::{BooleanOps, BoundingRect, Buffer, Intersects};

use crate::coords::{Extent, WorldXy};
use crate::coverage::{cell_coverage, signed_area2_world, Coverage};
use crate::model::{AttrValue, Cell, Feature, Geometry, Polygon};
use crate::routing::buoyage::{buoy_marks, BuoyMark};
use crate::routing::hazards::{
    asks_for_caution, entry_prohibited, finish_union_framed, geo_ring, is_openable_bridge,
    merge_frames, push_areas, push_preferred_route_geometry, push_soft_avoid_geometry,
    radius_world_units, restricts_passage, rings_contain, too_shallow, union_input_frame,
    UnionFrame,
};
use crate::routing::preference::CATZOC_LOW_CONFIDENCE_MIN;

use super::catzoc::{allowance, CatzocAllowance, CatzocMode};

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

/// Soft-avoid families, reusing `routing::preference`'s own class split
/// (and therefore its two config weights) verbatim.
pub(crate) const TSS_AVOID_CLASSES: [&str; 5] = ["TSSLPT", "TSEZNE", "TSSRON", "TSSCRS", "PRCARE"];
pub(crate) const PREFERRED_ROUTE_CLASSES: [&str; 4] = ["FAIRWY", "RECTRC", "NAVLNE", "DWRTPT"];
const CABLE_AVOID_CLASSES: [&str; 2] = ["CBLSUB", "PIPSOL"];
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

/// Everything one query needs to know about chart truth, as flat signed ring
/// sets in world coordinates (`routing::hazards::HazardIndex::rings`'
/// convention: positive-area ring adds, negative-area ring subtracts, nonzero
/// winding decides).
#[derive(Debug, Clone, Default)]
pub struct ArtifactConstraints {
    /// The hard blocks, CATZOC- and margin-buffered. Never crossable, never
    /// graced.
    pub hard: Vec<Vec<WorldXy>>,
    /// Water charted between `required_depth_m` and `avoid_depth_m`:
    /// `avoid_depth_weight`, a heavy soft cost. Empty when the tier is
    /// disabled.
    pub depth_avoid: Vec<Vec<WorldXy>>,
    /// Water charted between `avoid_depth_m` and `soft_prefer_depth_m`:
    /// `prefer_depth_weight`, a light "prefer deeper" nudge. Empty when
    /// disabled. Exclusive of `depth_avoid`.
    pub depth_soft: Vec<Vec<WorldXy>>,
    /// `DEPARE` whose shallow edge (`DRVAL1`) fails `required_depth_m` but
    /// whose deep edge (`DRVAL2`) clears it — "may be deep enough".
    /// Hard in the normal search; opened (heavily penalised, legs flagged)
    /// only when nothing else connects — see
    /// [`super::route_with_constraints`]. Only filled when
    /// [`ConstraintParams::split_depth_band`]; otherwise these areas are in
    /// `hard` like any other too-shallow depth area.
    pub depth_band: Vec<Vec<WorldXy>>,
    /// Every `DEPARE`/`DRGARE` polygon in the corridor, any depth, unbuffered:
    /// "a chart states a depth here". `search` lets a cell outside `M_COVR`
    /// that has one be crossed at the unknown-water cost. Large parts of some
    /// chart sets lie outside `M_COVR` with a depth from an overview cell, and
    /// would otherwise be closed.
    pub charted_depth: Vec<Vec<WorldXy>>,
    /// `charted_depth`'s polygons not yet unioned, when the set was built
    /// for a fine search ([`combine_cropped`] with `lazy_charted_depth`):
    /// `search` reads it only where a cell lies outside `M_COVR`, so most
    /// searches never pay for the union. Read through
    /// [`ArtifactConstraints::charted_depth_rings`].
    pub(crate) charted_depth_lazy: Option<Arc<LazyRings>>,
    /// Always empty: `UNSARE` does not block, its charted depth decides.
    pub unsurveyed: Vec<Vec<WorldXy>>,
    /// Positive chart coverage. Anything outside this is no-coverage, which
    /// blocks but is grace-eligible. Empty means no cell made any coverage
    /// statement; the no-coverage rule is then skipped.
    pub coverage: Vec<Vec<WorldXy>>,
    /// `ACHARE`/`CTNARE`/`OSPARE`, permitted-transit `RESARE`, and `MARCUL`/
    /// `FSHFAC` areas: `caution_area_avoidance_weight`.
    pub caution: Vec<Vec<WorldXy>>,
    /// `CBLSUB`/`PIPSOL` — `cable_avoidance_weight`.
    pub cable: Vec<Vec<WorldXy>>,
    /// `TSSLPT`/`TSEZNE`/`TSSRON`/`TSSCRS`/`PRCARE`: `tss_avoidance_weight`.
    pub tss: Vec<Vec<WorldXy>>,
    /// `FAIRWY`/`RECTRC`/`NAVLNE`/`DWRTPT`: `fairway_preference_weight`, the
    /// one negative term.
    pub preferred: Vec<Vec<WorldXy>>,
    /// Low-confidence `M_QUAL` zones + `UNSARE` —
    /// `low_confidence_survey_avoidance_weight`.
    pub survey: Vec<Vec<WorldXy>>,
    /// `RESARE` `RESTRN=14`, area to be avoided.
    pub atba: Vec<Vec<WorldXy>>,
    /// Informational: an openable `BRIDGE` this boat cannot clear closed, and
    /// `UNSARE`. Feeds `check_manually_legs`, never the search.
    pub check_manually: Vec<Vec<WorldXy>>,
    /// Lateral and cardinal marks, for the side-of-mark soft cost.
    /// Authority-clipped like the polygon classes, so a coarse cell's
    /// copy of a mark a finer cell also charts is dropped.
    pub marks: Vec<BuoyMark>,
    /// The coarsest horizontal figure applied over the cells consulted; feeds
    /// [`super::ladder::finest_allowed_cell_m`].
    pub catzoc_horizontal_m: f64,
    /// The finest (numerically smallest nonzero) compilation-scale denominator
    /// over the cells consulted. `0` when no cell recorded one.
    pub compilation_scale: u32,
}

/// The vessel/query inputs [`build`] needs. Every field except the three
/// `artifact_*` ones already exists on `RoutingConfig`.
#[derive(Debug, Clone, Copy)]
pub struct ConstraintParams {
    /// `draft + under_keel_margin`, already combined by the caller. Water
    /// charted shallower than this is a hard block (`hard`).
    pub required_depth_m: f64,
    /// Charted depths in `[required_depth_m, avoid_depth_m)` go to
    /// [`ArtifactConstraints::depth_avoid`]. `<= required_depth_m` disables
    /// the tier.
    pub avoid_depth_m: f64,
    /// Charted depths in `[avoid_depth_m, soft_prefer_depth_m)` go to
    /// [`ArtifactConstraints::depth_soft`]. `<= max(required_depth_m,
    /// avoid_depth_m)` disables it.
    pub soft_prefer_depth_m: f64,
    /// Mast height above the waterline. `0.0` = OFF; the whole overhead
    /// scan is skipped, matching `routing::hazards`' own air-draft gate.
    pub required_air_draft_m: f64,
    /// A fixed clearance buffered onto every hard-blocking feature, on top of
    /// the CATZOC figure.
    pub lateral_margin_m: f64,
    pub catzoc_mode: CatzocMode,
    /// Releases `RESARE` `RESTRN=8`, `MARCUL` and `FSHFAC` together.
    pub allow_restricted_entry: bool,
    /// Populate [`ArtifactConstraints::charted_depth`]. Only the fine search
    /// reads it. The region build leaves it `false`: depth areas are the most
    /// numerous polygon class, and a second union of them would roughly double
    /// the build time.
    pub build_charted_depth: bool,
    /// Route "may be deep enough" `DEPARE` (`DRVAL1` too shallow, `DRVAL2`
    /// deep enough) to [`ArtifactConstraints::depth_band`] instead of `hard`.
    /// Fine search only; the `.mivnav` build leaves it `false`.
    pub split_depth_band: bool,
}

/// One `M_QUAL` zone, kept as raw rings for the point-in-zone lookup
/// [`catzoc_at`] does per hard feature.
struct QualityZone {
    rings: Vec<Vec<WorldXy>>,
    extent: Extent,
    catzoc: Option<i64>,
}

/// Build the whole constraint set for `cells` at `params`, unioned flatly.
///
/// Does not resolve which chart counts where they overlap. Query callers go
/// through [`super::build_query_constraints`], and
/// `crate::mivnav::build_region` filters its slice itself. With unfiltered
/// cells a coarse chart can block water a finer one shows open.
pub fn build(cells: &[&Cell], params: &ConstraintParams) -> ArtifactConstraints {
    // Cells do not interact before the unions, so this equals `combine` over
    // cached parts, byte for byte (pinned by
    // `build_equals_the_sum_of_its_per_cell_parts`). `mivnav::build_region`
    // relies on that to decode each cell once.
    let parts: Vec<CellConstraints> = cells.iter().map(|c| build_one_cell(c, params)).collect();
    combine(&parts)
}

/// One cell's contribution to an [`ArtifactConstraints`], before the per-class
/// union [`combine`] finishes with.
///
/// The polygons are already buffered (CATZOC figure plus lateral margin). That
/// is the expensive part, and it depends only on the cell and `params`, never
/// on an extent, so it can be cached per cell.
#[derive(Debug, Clone, Default)]
pub struct CellConstraints {
    pub(crate) hard: Vec<geo::Polygon<f64>>,
    depth_avoid: Vec<geo::Polygon<f64>>,
    depth_soft: Vec<geo::Polygon<f64>>,
    pub(crate) depth_band: Vec<geo::Polygon<f64>>,
    charted_depth: Vec<geo::Polygon<f64>>,
    unsurveyed: Vec<geo::Polygon<f64>>,
    coverage: Vec<geo::Polygon<f64>>,
    caution: Vec<geo::Polygon<f64>>,
    cable: Vec<geo::Polygon<f64>>,
    tss: Vec<geo::Polygon<f64>>,
    preferred: Vec<geo::Polygon<f64>>,
    survey: Vec<geo::Polygon<f64>>,
    atba: Vec<geo::Polygon<f64>>,
    pub(crate) check_manually: Vec<geo::Polygon<f64>>,
    marks: Vec<BuoyMark>,
    coarsest_horizontal_m: f64,
    finest_scale: u32,
    /// Set by [`Self::cropped`]: each class's union frame before the crop (in
    /// [`Self::classes`] order), so [`combine`] can union the cropped rings on
    /// the grid the uncropped ones would have used.
    full_frames: Option<[Option<UnionFrame>; CLASS_COUNT]>,
}

/// How many polygon classes [`CellConstraints::classes`] lists.
const CLASS_COUNT: usize = 14;

impl CellConstraints {
    /// Every polygon class, in one fixed order ([`combine`]'s and
    /// [`Self::from_classes`]'s).
    fn classes(&self) -> [&Vec<geo::Polygon<f64>>; CLASS_COUNT] {
        [
            &self.hard,
            &self.depth_avoid,
            &self.depth_soft,
            &self.depth_band,
            &self.charted_depth,
            &self.unsurveyed,
            &self.coverage,
            &self.caution,
            &self.cable,
            &self.tss,
            &self.preferred,
            &self.survey,
            &self.atba,
            &self.check_manually,
        ]
    }

    /// Clip every hazard-defining class against `finer_regions`, one finer
    /// cell's charted [`Coverage`] region at a time (see [`clip_polys`]).
    ///
    /// Not `coverage`: every cell's own `M_COVR` statement counts. Not
    /// `charted_depth`: it only ever permits, so clipping it would close
    /// water.
    fn clip_hazard_classes(&mut self, finer_regions: &[&geo::MultiPolygon<f64>]) {
        if finer_regions.is_empty() {
            return;
        }
        for polys in [
            &mut self.hard,
            &mut self.depth_avoid,
            &mut self.depth_soft,
            &mut self.depth_band,
            &mut self.caution,
            &mut self.cable,
            &mut self.tss,
            &mut self.preferred,
            &mut self.survey,
            &mut self.atba,
            &mut self.check_manually,
        ] {
            clip_polys(polys, finer_regions);
        }
        self.marks.retain(|m| {
            let p = geo::Point::new(m.at.x as f64, m.at.y as f64);
            !finer_regions.iter().any(|r| r.intersects(&p))
        });
    }
}

impl CellConstraints {
    /// A copy restricted to `crop` (world units): a polygon whose bbox misses
    /// it is dropped, one wholly inside is kept untouched, and only the
    /// straddlers are clipped ([`crop_polygon`]). For query time only: the
    /// search never reads geometry outside its own widest corridor
    /// (`search::search_extent`).
    ///
    /// The two region-global scalars and `marks` are copied unchanged: the
    /// scalars must describe the whole candidate slice, and marks are cheap
    /// points the fence/axis code looks hundreds of metres around.
    ///
    /// Non-empty `coverage` that crops to nothing keeps a tiny sentinel square
    /// just outside `crop`: an empty coverage set means "no cell made any
    /// coverage statement" and switches the no-coverage rule off, while this
    /// cell's statement is "none of the crop is covered".
    pub(crate) fn cropped(&self, crop: &geo::Rect<f64>) -> CellConstraints {
        let full = self.classes();
        let mut frames = [None; CLASS_COUNT];
        let mut out: [Vec<geo::Polygon<f64>>; CLASS_COUNT] = Default::default();
        for (k, polys) in full.iter().enumerate() {
            // A part cropped before (crop-before-clip, `clipped_parts`)
            // keeps the frames of its whole uncropped geometry.
            frames[k] = match &self.full_frames {
                Some(f) => f[k],
                None => union_input_frame(polys),
            };
            out[k] = crop_polys(polys, crop);
        }
        const COVERAGE: usize = 6;
        if out[COVERAGE].is_empty() {
            if let Some(s) = coverage_sentinel(&self.coverage, crop) {
                out[COVERAGE].push(s);
            }
        }
        let [hard, depth_avoid, depth_soft, depth_band, charted_depth, unsurveyed, coverage, caution, cable, tss, preferred, survey, atba, check_manually] =
            out;
        CellConstraints {
            hard,
            depth_avoid,
            depth_soft,
            depth_band,
            charted_depth,
            unsurveyed,
            coverage,
            caution,
            cable,
            tss,
            preferred,
            survey,
            atba,
            check_manually,
            marks: self.marks.clone(),
            coarsest_horizontal_m: self.coarsest_horizontal_m,
            finest_scale: self.finest_scale,
            full_frames: Some(frames),
        }
    }
}

/// A tiny square standing in for coverage the crop removed entirely (see
/// [`CellConstraints::cropped`]): at a corner of the first coverage
/// polygon's bbox that lies outside `crop`, inside that bbox (so inside
/// the class's union frame). `None` when there was no coverage.
fn coverage_sentinel(
    coverage: &[geo::Polygon<f64>],
    crop: &geo::Rect<f64>,
) -> Option<geo::Polygon<f64>> {
    let b = coverage.iter().find_map(|p| p.bounding_rect())?;
    let side = 16.0_f64.min(b.width()).min(b.height());
    if side <= 0.0 {
        return None;
    }
    // A bbox the crop does not contain has a corner outside it.
    let (lo, hi) = (b.min(), b.max());
    let corners = [
        (lo.x, lo.y, 1.0, 1.0),
        (hi.x, lo.y, -1.0, 1.0),
        (lo.x, hi.y, 1.0, -1.0),
        (hi.x, hi.y, -1.0, -1.0),
    ];
    let inside = |x: f64, y: f64| {
        x >= crop.min().x && x <= crop.max().x && y >= crop.min().y && y <= crop.max().y
    };
    let &(x, y, dx, dy) = corners.iter().find(|&&(x, y, _, _)| !inside(x, y))?;
    let (x1, y1) = (x + dx * side, y + dy * side);
    Some(geo::Polygon::new(
        geo::LineString::from(vec![(x, y), (x1, y), (x1, y1), (x, y1), (x, y)]),
        vec![],
    ))
}

fn rect_contains_rect(outer: &geo::Rect<f64>, inner: &geo::Rect<f64>) -> bool {
    inner.min().x >= outer.min().x
        && inner.min().y >= outer.min().y
        && inner.max().x <= outer.max().x
        && inner.max().y <= outer.max().y
}

fn crop_polys(polys: &[geo::Polygon<f64>], crop: &geo::Rect<f64>) -> Vec<geo::Polygon<f64>> {
    polys.iter().filter_map(|p| crop_polygon(p, crop)).collect()
}

/// `poly ∩ crop`, ring by ring (Sutherland–Hodgman). Clipping each ring
/// independently can leave zero-width spurs along the crop edge; they
/// carry no area, lie outside every search field, and the union that
/// follows (`finish_union`) resolves them.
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

/// One cell's row in [`probe_ring_clip`]: which constraint classes of this
/// cell reach the probed point before and after the clip, and whether its own
/// coverage region holds the point (`None`: no positive coverage, so it clips
/// nothing).
#[derive(Debug, Clone)]
pub(crate) struct ClipProbeRow {
    pub name: String,
    pub scale: u32,
    pub covers: Option<bool>,
    pub before: Vec<&'static str>,
    pub after: Vec<&'static str>,
    /// Which of this cell's own features put each `before` class there:
    /// `(acronym, class)`, from building each nearby feature alone.
    pub sources: Vec<(String, &'static str)>,
}

/// Diagnostic: [`build_ring_clipped`] for one point, to find which chart's
/// feature still blocks there and why the clip did not remove it. Rows come in
/// clip order (finest first). A boundary touching the point counts as reaching
/// it, since the rasterizers stamp ring boundaries.
pub(crate) fn probe_ring_clip(
    cells: &[&Cell],
    params: &ConstraintParams,
    point: WorldXy,
) -> Vec<ClipProbeRow> {
    let pt = geo::Point::new(f64::from(point.x), f64::from(point.y));
    let mut order: Vec<usize> = (0..cells.len()).collect();
    order.sort_by_key(|&i| {
        let scale = cells[i].meta.compilation_scale;
        if scale == 0 {
            u32::MAX
        } else {
            scale
        }
    });
    let mut finer_regions: Vec<geo::MultiPolygon<f64>> = Vec::new();
    let mut rows = Vec::new();
    for &i in &order {
        let mut part = build_one_cell(cells[i], params);
        let before = part.classes_reaching(&pt);
        part.clip_hazard_classes(&finer_regions.iter().collect::<Vec<_>>());
        let after = part.classes_reaching(&pt);
        let sources = if before.is_empty() {
            Vec::new()
        } else {
            feature_sources(cells[i], params, &pt)
        };
        let region = cell_coverage(cells[i]).and_then(|cov| coverage_region(&cov));
        let covers = region.as_ref().map(|r| r.intersects(&pt));
        if let Some(r) = region {
            finer_regions.push(r);
        }
        rows.push(ClipProbeRow {
            name: cells[i].meta.name.clone(),
            scale: cells[i].meta.compilation_scale,
            covers,
            before,
            after,
            sources,
        });
    }
    rows
}

/// `(acronym, class)` for every feature of `cell` whose own constraints reach
/// `pt`: each nearby feature built alone, in a copy of the cell that keeps its
/// `M_QUAL` zones so CATZOC buffers match.
fn feature_sources(
    cell: &Cell,
    params: &ConstraintParams,
    pt: &geo::Point<f64>,
) -> Vec<(String, &'static str)> {
    let mut out = Vec::new();
    for f in &cell.features {
        if f.acronym == "M_QUAL" || f.acronym == "M_COVR" {
            continue;
        }
        let mut one = cell.clone();
        one.features = cell
            .features
            .iter()
            .filter(|g| g.acronym == "M_QUAL" || g.acronym == "M_COVR" || std::ptr::eq(*g, f))
            .cloned()
            .collect();
        for class in build_one_cell(&one, params).classes_reaching(pt) {
            out.push((f.acronym.clone(), class));
        }
    }
    out
}

impl CellConstraints {
    fn classes_reaching(&self, pt: &geo::Point<f64>) -> Vec<&'static str> {
        [
            ("hard", &self.hard),
            ("depth_band", &self.depth_band),
            ("depth_avoid", &self.depth_avoid),
            ("depth_soft", &self.depth_soft),
            ("caution", &self.caution),
            ("check_manually", &self.check_manually),
            ("atba", &self.atba),
        ]
        .into_iter()
        .filter(|(_, polys)| polys.iter().any(|p| p.intersects(pt)))
        .map(|(name, _)| name)
        .collect()
    }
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
/// `geo::MultiPolygon`, for [`build_ring_clipped`] to clip coarser cells
/// against. `mivnav::authority`'s `region_within` does the same, plus an
/// extent clip and an antimeridian shift that a corridor does not need.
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

/// Where [`build_ring_clipped`] gets each cell's own [`CellConstraints`] and
/// coverage region: built fresh ([`Fresh`]), or from a cache that outlives one
/// query (the pyo3 `Cell`'s). Both depend only on the decoded cell, and the
/// parts on `params`. Shared, never mutated: the clip and the crop work on
/// copies.
pub(crate) trait CellPartsSource: Sync {
    fn parts(&self, cell: &Cell, params: &ConstraintParams) -> Arc<CellConstraints>;
    fn coverage_region(&self, cell: &Cell) -> Option<Arc<geo::MultiPolygon<f64>>>;
}

/// [`CellPartsSource`] with no cache.
pub(crate) struct Fresh;

impl CellPartsSource for Fresh {
    fn parts(&self, cell: &Cell, params: &ConstraintParams) -> Arc<CellConstraints> {
        Arc::new(build_one_cell(cell, params))
    }
    fn coverage_region(&self, cell: &Cell) -> Option<Arc<geo::MultiPolygon<f64>>> {
        cell_region(cell).map(Arc::new)
    }
}

/// Parameter sets one [`PartsCache`] keeps — a served route uses one or
/// two (the fine search's, plus the mivnav beam refine's when it runs); a
/// few more cover a settings change without thrashing.
const PARTS_CACHE_SLOTS: usize = 4;

type CachedEntry = ([u64; 9], Arc<CellConstraints>);

/// One cell's [`build_one_cell`] output per [`ConstraintParams`]
/// ([`ConstraintParams::cache_key`], least recently used dropped past
/// [`PARTS_CACHE_SLOTS`]) and its param-independent coverage region —
/// held by the pyo3 `Cell` so a planned route's dozens of fine-search
/// calls over the same cells build them once.
#[derive(Default)]
#[cfg_attr(not(feature = "pyo3"), allow(dead_code))]
pub(crate) struct PartsCache {
    parts: std::sync::Mutex<Vec<CachedEntry>>,
    region: std::sync::OnceLock<Option<Arc<geo::MultiPolygon<f64>>>>,
}

#[cfg_attr(not(feature = "pyo3"), allow(dead_code))]
impl PartsCache {
    fn lock(&self) -> std::sync::MutexGuard<'_, Vec<CachedEntry>> {
        self.parts.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub(crate) fn parts(&self, cell: &Cell, params: &ConstraintParams) -> Arc<CellConstraints> {
        let key = params.cache_key();
        let lookup = |v: &mut Vec<CachedEntry>| {
            let pos = v.iter().position(|(k, _)| *k == key)?;
            let hit = v.remove(pos);
            let parts = Arc::clone(&hit.1);
            v.push(hit);
            Some(parts)
        };
        if let Some(hit) = lookup(&mut self.lock()) {
            return hit;
        }
        // Built outside the lock: another query on this cell must not wait.
        let built = Arc::new(build_one_cell(cell, params));
        let mut v = self.lock();
        if let Some(raced) = lookup(&mut v) {
            return raced;
        }
        v.push((key, Arc::clone(&built)));
        if v.len() > PARTS_CACHE_SLOTS {
            v.remove(0);
        }
        built
    }

    pub(crate) fn region(&self, cell: &Cell) -> Option<Arc<geo::MultiPolygon<f64>>> {
        self.region
            .get_or_init(|| cell_region(cell).map(Arc::new))
            .clone()
    }

    /// Estimated bytes held right now.
    pub(crate) fn approx_bytes(&self) -> usize {
        let parts: usize = self.lock().iter().map(|(_, p)| p.approx_bytes()).sum();
        let region = self
            .region
            .get()
            .and_then(|r| r.as_deref())
            .map_or(0, region_approx_bytes);
        parts + region
    }
}

/// [`CellPartsSource`] over each query cell's own [`PartsCache`]; a cell
/// it was not given is built fresh.
#[cfg_attr(not(feature = "pyo3"), allow(dead_code))]
pub(crate) struct CachedParts<'a> {
    cells: Vec<(&'a Cell, &'a PartsCache)>,
}

#[cfg_attr(not(feature = "pyo3"), allow(dead_code))]
impl<'a> CachedParts<'a> {
    pub(crate) fn new(cells: Vec<(&'a Cell, &'a PartsCache)>) -> Self {
        CachedParts { cells }
    }

    fn cache(&self, cell: &Cell) -> Option<&PartsCache> {
        self.cells
            .iter()
            .find(|(c, _)| std::ptr::eq(*c, cell))
            .map(|(_, k)| *k)
    }
}

impl CellPartsSource for CachedParts<'_> {
    fn parts(&self, cell: &Cell, params: &ConstraintParams) -> Arc<CellConstraints> {
        match self.cache(cell) {
            Some(k) => k.parts(cell, params),
            None => Fresh.parts(cell, params),
        }
    }
    fn coverage_region(&self, cell: &Cell) -> Option<Arc<geo::MultiPolygon<f64>>> {
        match self.cache(cell) {
            Some(k) => k.region(cell),
            None => Fresh.coverage_region(cell),
        }
    }
}

/// One cell's [`coverage_region`] — param-independent, so cacheable per
/// cell.
pub(crate) fn cell_region(cell: &Cell) -> Option<geo::MultiPolygon<f64>> {
    cell_coverage(cell).and_then(|cov| coverage_region(&cov))
}

#[cfg_attr(not(feature = "pyo3"), allow(dead_code))]
impl ConstraintParams {
    /// A bit-exact key for caching [`build_one_cell`]'s output: two params
    /// with the same key build the same parts.
    pub(crate) fn cache_key(&self) -> [u64; 9] {
        [
            self.required_depth_m.to_bits(),
            self.avoid_depth_m.to_bits(),
            self.soft_prefer_depth_m.to_bits(),
            self.required_air_draft_m.to_bits(),
            self.lateral_margin_m.to_bits(),
            self.catzoc_mode as u64,
            u64::from(self.allow_restricted_entry),
            u64::from(self.build_charted_depth),
            u64::from(self.split_depth_band),
        ]
    }
}

#[cfg_attr(not(feature = "pyo3"), allow(dead_code))]
impl CellConstraints {
    /// Rough resident bytes: every polygon vertex plus per-ring and
    /// per-polygon overhead, and the marks.
    pub(crate) fn approx_bytes(&self) -> usize {
        let ring = |r: &geo::LineString<f64>| {
            r.0.capacity() * std::mem::size_of::<geo::Coord<f64>>()
                + std::mem::size_of::<geo::LineString<f64>>()
        };
        let poly = |p: &geo::Polygon<f64>| {
            ring(p.exterior())
                + p.interiors().iter().map(ring).sum::<usize>()
                + std::mem::size_of::<geo::Polygon<f64>>()
        };
        std::mem::size_of::<Self>()
            + self
                .classes()
                .iter()
                .map(|c| c.iter().map(poly).sum::<usize>())
                .sum::<usize>()
            + self.marks.capacity() * std::mem::size_of::<BuoyMark>()
    }
}

/// Rough resident bytes of a [`coverage_region`].
#[cfg_attr(not(feature = "pyo3"), allow(dead_code))]
pub(crate) fn region_approx_bytes(r: &geo::MultiPolygon<f64>) -> usize {
    r.0.iter()
        .flat_map(|p| std::iter::once(p.exterior()).chain(p.interiors()))
        .map(|l| l.0.capacity() * std::mem::size_of::<geo::Coord<f64>>() + 24)
        .sum()
}

/// [`build`], with each cell's hazard-defining polygons first clipped against
/// every strictly finer cell's coverage. [`super::authority_filtered`] keeps a
/// cell that charts some ground of its own; this stops it from outvoting a
/// finer cell on the ground they share.
///
/// `cells` should already be whole-cell-filtered, as
/// `super::build_query_constraints` does: dropping a cell is cheaper than
/// clipping it away.
///
/// Finest scale first; `0` (no recorded scale) sorts as coarsest.
///
/// `crop`, when given, restricts every cell's polygons to that world box
/// ([`CellConstraints::cropped`]) between the clip and the union. This is
/// [`clipped_parts`] then [`combine_cropped`]; a search calls the two itself
/// to crop one clipped set once per widen attempt.
pub(crate) fn build_ring_clipped(
    cells: &[&Cell],
    params: &ConstraintParams,
    crop: Option<&geo::Rect<f64>>,
    source: &dyn CellPartsSource,
) -> ArtifactConstraints {
    combine_cropped(&clipped_parts(cells, params, source, None), crop, false)
}

/// [`build_ring_clipped`]'s first half: every cell's parts, clipped against
/// the coverage of the finer cells before it, in the order [`combine_cropped`]
/// takes them. `source`'s parts are shared, so a part the clip changes is a
/// copy.
///
/// `within`, when given, must hold every crop the parts will later be cropped
/// to: a part that gets clipped is cropped to it first
/// ([`CellConstraints::cropped`], which keeps the uncropped geometry's union
/// frames), so the clip skips an overview cell's distant geometry. Parts
/// nothing clips stay uncropped.
pub(crate) fn clipped_parts(
    cells: &[&Cell],
    params: &ConstraintParams,
    source: &dyn CellPartsSource,
    within: Option<&geo::Rect<f64>>,
) -> Vec<Arc<CellConstraints>> {
    use rayon::prelude::*;
    if cells.len() < 2 {
        return cells.iter().map(|c| source.parts(c, params)).collect();
    }
    let mut order: Vec<usize> = (0..cells.len()).collect();
    order.sort_by_key(|&i| {
        let scale = cells[i].meta.compilation_scale;
        if scale == 0 {
            u32::MAX
        } else {
            scale
        }
    });

    // Each cell's parts and coverage region are independent: build them in
    // parallel. The clip reads cells `0..k` for cell `k`, and is independent
    // too once every region is built.
    type Built = (Arc<CellConstraints>, Option<Arc<geo::MultiPolygon<f64>>>);
    let built: Vec<Built> = order
        .par_iter()
        .enumerate()
        .map(|(k, &i)| {
            let part = source.parts(cells[i], params);
            // A cell's coverage region only clips cells later in this order,
            // and only where their extents meet: skip the `unary_union` when
            // no later cell overlaps this one. That always skips the coarsest
            // cell, whose coverage is often hundreds of patches.
            let clips_something = order[k + 1..]
                .iter()
                .any(|&j| cells[j].extent.intersects(&cells[i].extent));
            let region = if clips_something {
                source.coverage_region(cells[i])
            } else {
                None
            };
            (part, region)
        })
        .collect();
    // `combine` does not depend on order (the `M_QUAL` first-match lookup is
    // per cell), and a stable sort keeps repeated queries byte-identical.
    built
        .par_iter()
        .enumerate()
        .map(|(k, (part, _))| {
            let finer: Vec<&geo::MultiPolygon<f64>> = built[..k]
                .iter()
                .filter_map(|(_, r)| r.as_deref())
                .collect();
            if finer.is_empty() {
                Arc::clone(part)
            } else {
                let mut own = match within {
                    Some(r) => part.cropped(r),
                    None => (**part).clone(),
                };
                own.clip_hazard_classes(&finer);
                Arc::new(own)
            }
        })
        .collect()
}

/// [`build_ring_clipped`]'s second half: [`clipped_parts`]' output cropped to
/// `crop` when given, then [`combine`]d. Cropped after the clip, so the
/// recorded frames are the clipped set's, and one clipped set cropped to two
/// boxes unions each the same way inside both.
///
/// `lazy_charted_depth` defers the `charted_depth` union to its first read
/// ([`ArtifactConstraints::charted_depth_rings`]).
pub(crate) fn combine_cropped(
    parts: &[Arc<CellConstraints>],
    crop: Option<&geo::Rect<f64>>,
    lazy_charted_depth: bool,
) -> ArtifactConstraints {
    use rayon::prelude::*;
    match crop {
        None => combine_with(parts.iter().map(|p| &**p), lazy_charted_depth),
        Some(r) => {
            let cropped: Vec<CellConstraints> = parts.par_iter().map(|p| p.cropped(r)).collect();
            combine_with(&cropped, lazy_charted_depth)
        }
    }
}

/// For each of `rects`, how many vertices of `parts`' polygons (every
/// class) have a bbox meeting it — about what a crop to that rect hands
/// the class unions, the bulk of [`combine_cropped`]'s cost.
pub(crate) fn vertices_reaching(
    parts: &[Arc<CellConstraints>],
    rects: &[geo::Rect<f64>],
) -> Vec<usize> {
    let mut out = vec![0; rects.len()];
    for part in parts {
        for poly in part.classes().into_iter().flatten() {
            let Some(b) = poly.bounding_rect() else {
                continue;
            };
            let n =
                poly.exterior().0.len() + poly.interiors().iter().map(|r| r.0.len()).sum::<usize>();
            for (k, r) in rects.iter().enumerate() {
                if b.intersects(r) {
                    out[k] += n;
                }
            }
        }
    }
    out
}

/// Whether any of `parts`' "may be deep enough" (`depth_band`) polygons
/// has a bbox meeting `rect` — `false` means every crop inside `rect`
/// has an empty `depth_band`, so a `relax` search pass could only rebuild
/// the fields it already had.
pub(crate) fn depth_band_may_reach(parts: &[Arc<CellConstraints>], rect: &geo::Rect<f64>) -> bool {
    parts.iter().any(|p| {
        p.depth_band
            .iter()
            .any(|poly| poly.bounding_rect().is_some_and(|b| b.intersects(rect)))
    })
}

/// Every cell's [`CellConstraints`], in `cells`' own order, each clipped
/// against the coverage of every overlapping cell that precedes it in
/// [`build_ring_clipped`]'s order (finest scale first, ties by index): the
/// same rule, applied once over a whole chart set instead of per corridor.
/// `mivnav::build_region` uses it, so the topology is not stricter than the
/// fine search it guides.
pub(crate) fn build_cells_ring_clipped(
    cells: &[&Cell],
    params: &ConstraintParams,
) -> Vec<CellConstraints> {
    use rayon::prelude::*;

    let rank = |i: usize| {
        let scale = cells[i].meta.compilation_scale;
        (if scale == 0 { u32::MAX } else { scale }, i)
    };
    // Which earlier-ranked cells clip each cell, in clip order.
    let clippers: Vec<Vec<usize>> = (0..cells.len())
        .map(|i| {
            let mut v: Vec<usize> = (0..cells.len())
                .filter(|&j| rank(j) < rank(i) && cells[j].extent.intersects(&cells[i].extent))
                .collect();
            v.sort_by_key(|&j| rank(j));
            v
        })
        .collect();
    let mut needed = vec![false; cells.len()];
    for &j in clippers.iter().flatten() {
        needed[j] = true;
    }
    let regions: Vec<Option<geo::MultiPolygon<f64>>> = (0..cells.len())
        .into_par_iter()
        .map(|j| {
            if !needed[j] {
                return None;
            }
            cell_coverage(cells[j]).and_then(|cov| coverage_region(&cov))
        })
        .collect();
    (0..cells.len())
        .into_par_iter()
        .map(|i| {
            let mut part = build_one_cell(cells[i], params);
            let finer: Vec<&geo::MultiPolygon<f64>> = clippers[i]
                .iter()
                .filter_map(|&j| regions[j].as_ref())
                .collect();
            part.clip_hazard_classes(&finer);
            part
        })
        .collect()
}

/// One cell's [`CellConstraints`], for a caller to cache.
pub fn build_one_cell(cell: &Cell, params: &ConstraintParams) -> CellConstraints {
    let mut hard: Vec<geo::Polygon<f64>> = Vec::new();
    let mut depth_avoid: Vec<geo::Polygon<f64>> = Vec::new();
    let mut depth_soft: Vec<geo::Polygon<f64>> = Vec::new();
    let mut depth_band: Vec<geo::Polygon<f64>> = Vec::new();
    let mut charted_depth: Vec<geo::Polygon<f64>> = Vec::new();
    // Always empty, see the `UNSARE` arm.
    let unsurveyed: Vec<geo::Polygon<f64>> = Vec::new();
    let mut coverage: Vec<geo::Polygon<f64>> = Vec::new();
    let mut caution: Vec<geo::Polygon<f64>> = Vec::new();
    let mut cable: Vec<geo::Polygon<f64>> = Vec::new();
    let mut tss: Vec<geo::Polygon<f64>> = Vec::new();
    let mut preferred: Vec<geo::Polygon<f64>> = Vec::new();
    let mut survey: Vec<geo::Polygon<f64>> = Vec::new();
    let mut atba: Vec<geo::Polygon<f64>> = Vec::new();
    let mut check_manually: Vec<geo::Polygon<f64>> = Vec::new();

    // The worst horizontal figure applied in this cell: from a declared
    // `M_QUAL` zone's grade and from every hard feature's own buffer. A
    // feature outside every zone gets the unzoned U figure, which is coarser
    // than most declared zones.
    let mut coarsest_horizontal_m: f64 = 0.0;
    let mut finest_scale: u32 = 0;

    {
        if cell.meta.compilation_scale > 0
            && (finest_scale == 0 || cell.meta.compilation_scale < finest_scale)
        {
            finest_scale = cell.meta.compilation_scale;
        }

        let zones = quality_zones(cell);
        for z in &zones {
            let h = allowance(z.catzoc, params.catzoc_mode).horizontal_m;
            coarsest_horizontal_m = coarsest_horizontal_m.max(h);
        }

        // The whole-cell fallback: a feature in no M_QUAL zone at all is
        // treated as U (see `catzoc`'s own module docs).
        let unzoned = allowance(None, params.catzoc_mode);

        push_cell_coverage(cell, &mut coverage);

        for f in &cell.features {
            let acronym = f.acronym.as_str();
            // Every hard class shares one buffer computation: the feature's
            // own zone's CATZOC horizontal figure plus the caller's lateral
            // margin.
            let depth_allowance = |f: &Feature| -> CatzocAllowance {
                match catzoc_at(&zones, feature_centre(f)) {
                    Some(z) => allowance(z, params.catzoc_mode),
                    // In no zone at all: the whole-cell U fallback.
                    None => unzoned,
                }
            };

            match acronym {
                // ── Land and construction: unconditional hard blocks ───
                "LNDARE" => {
                    let da = depth_allowance(f);
                    coarsest_horizontal_m = coarsest_horizontal_m.max(da.horizontal_m);
                    push_geometry(f, params.lateral_margin_m + da.horizontal_m, &mut hard);
                }
                "SLCONS" => {
                    if slcons_blocks(f) {
                        let da = depth_allowance(f);
                        coarsest_horizontal_m = coarsest_horizontal_m.max(da.horizontal_m);
                        push_geometry(f, params.lateral_margin_m + da.horizontal_m, &mut hard);
                    }
                }
                // Structures standing in the water.
                _ if STRUCTURE_BLOCK_CLASSES.contains(&acronym) => {
                    let da = depth_allowance(f);
                    coarsest_horizontal_m = coarsest_horizontal_m.max(da.horizontal_m);
                    push_geometry(f, params.lateral_margin_m + da.horizontal_m, &mut hard);
                }
                // Navigable water: listed to show it is left out on purpose.
                "LOKBSN" => {}

                // Unsurveyed area. Not a block: the charted depth under it
                // decides, through the tiers above. It feeds the optional
                // `low_confidence_survey_avoidance_weight` and raises
                // `check_manually`.
                "UNSARE" => {
                    push_areas(f, 0.0, &mut survey);
                    push_areas(f, 0.0, &mut check_manually);
                }

                // ── Depth ─────────────────────────────────────────────
                _ if DEPTH_AREA_CLASSES.contains(&acronym) => {
                    let drval1 = f.attr("drval1").and_then(AttrValue::as_float);
                    let drval2 = f.attr("drval2").and_then(AttrValue::as_float);
                    // "A chart states a depth here": any depth, no buffer.
                    // Either `DRVAL` counts, matching the build's
                    // `field::depth_columns`, so a cell the band topology
                    // calls navigable is grace-eligible here too.
                    if params.build_charted_depth && (drval1.is_some() || drval2.is_some()) {
                        push_geometry(f, 0.0, &mut charted_depth);
                    }
                    let Some(drval1) = drval1 else {
                        // Absent DRVAL1 is common across whole charted areas
                        // and says nothing about danger, unlike a missing
                        // VALSOU or VERCLR.
                        continue;
                    };
                    // One CATZOC lookup for both the depth test and the
                    // buffer: busy harbours have thousands of these.
                    let da = depth_allowance(f);
                    let eff = da.effective_depth_m(drval1);
                    let buffer = params.lateral_margin_m + da.horizontal_m;
                    match depth_tier(eff, params) {
                        DepthTier::Hard => {
                            coarsest_horizontal_m = coarsest_horizontal_m.max(da.horizontal_m);
                            // DEPARE only: a DRGARE's DRVAL1 is the
                            // maintained depth, not one edge of a range.
                            let may_be_deep = params.split_depth_band
                                && acronym == "DEPARE"
                                && drval2.is_some_and(|d2| {
                                    da.effective_depth_m(d2) > params.required_depth_m
                                });
                            if may_be_deep {
                                push_geometry(f, buffer, &mut depth_band);
                            } else {
                                push_geometry(f, buffer, &mut hard);
                            }
                        }
                        // A soft "prefer deeper" zone must not coarsen the
                        // corridor grid; only a hard hazard does.
                        DepthTier::Avoid => push_geometry(f, buffer, &mut depth_avoid),
                        DepthTier::Soft => push_geometry(f, buffer, &mut depth_soft),
                        DepthTier::None => {}
                    }
                }
                "SOUNDG" => {
                    let da = depth_allowance(f);
                    coarsest_horizontal_m = coarsest_horizontal_m.max(da.horizontal_m);
                    let buffer = params.lateral_margin_m + da.horizontal_m;
                    push_shallow_soundings(f, da, params.required_depth_m, buffer, &mut hard);
                    if params.avoid_depth_m > params.required_depth_m {
                        push_soundings_between(
                            f,
                            da,
                            params.required_depth_m,
                            params.avoid_depth_m,
                            buffer,
                            &mut depth_avoid,
                        );
                    }
                    if params.soft_prefer_depth_m
                        > params.avoid_depth_m.max(params.required_depth_m)
                    {
                        push_soundings_between(
                            f,
                            da,
                            params.avoid_depth_m.max(params.required_depth_m),
                            params.soft_prefer_depth_m,
                            buffer,
                            &mut depth_soft,
                        );
                    }
                }

                // ── Charted hazards ───────────────────────────────────
                _ if DEPTH_HAZARD_CLASSES.contains(&acronym) => {
                    let da = depth_allowance(f);
                    let valsou = f.attr("VALSOU").and_then(AttrValue::as_float);
                    let blocked = match valsou {
                        // Absence is not evidence of safety.
                        None => true,
                        Some(v) => too_shallow(da.effective_depth_m(v), params.required_depth_m),
                    } || (acronym == "OBSTRN" && is_foul_obstruction(f));
                    if blocked {
                        coarsest_horizontal_m = coarsest_horizontal_m.max(da.horizontal_m);
                        push_geometry(f, params.lateral_margin_m + da.horizontal_m, &mut hard);
                    }
                }

                // ── Overhead ──────────────────────────────────────────
                _ if AIR_DRAFT_CLASSES.contains(&acronym) => {
                    if params.required_air_draft_m <= 0.0 {
                        continue;
                    }
                    let verclr = f.attr("VERCLR").and_then(AttrValue::as_float);
                    let blocked = match verclr {
                        Some(clr) => params.required_air_draft_m >= clr,
                        None => true,
                    };
                    if !blocked {
                        continue;
                    }
                    if acronym == "BRIDGE" && is_openable_bridge(f) {
                        // Not a hard block: whether an opening is available is
                        // unknown here. Unbuffered, because it is a flag on
                        // the structure.
                        push_geometry(f, 0.0, &mut check_manually);
                    } else {
                        let da = depth_allowance(f);
                        coarsest_horizontal_m = coarsest_horizontal_m.max(da.horizontal_m);
                        push_geometry(f, params.lateral_margin_m + da.horizontal_m, &mut hard);
                    }
                }

                // ── Regulatory ────────────────────────────────────────
                _ if ENTRY_RESTRICTABLE_CLASSES.contains(&acronym) => {
                    let codes = f
                        .attr("RESTRN")
                        .and_then(AttrValue::as_int_list)
                        .unwrap_or_default();
                    if codes.contains(&RESTRN_ENTRY_PROHIBITED)
                        || (codes.contains(&RESTRN_ENTRY_RESTRICTED)
                            && !params.allow_restricted_entry)
                    {
                        let da = depth_allowance(f);
                        coarsest_horizontal_m = coarsest_horizontal_m.max(da.horizontal_m);
                        push_geometry(f, params.lateral_margin_m + da.horizontal_m, &mut hard);
                    } else if codes.contains(&RESTRN_AREA_TO_BE_AVOIDED) {
                        push_soft_avoid_geometry(f, &mut atba);
                    } else if acronym != "MIPARE" && restricts_passage(f) {
                        // Includes RESTRN-absent, see
                        // `routing::hazards::entry_prohibited`.
                        debug_assert!(!entry_prohibited(f));
                        push_soft_avoid_geometry(f, &mut caution);
                    }
                    // Else only restrictions that do not touch passage (no
                    // anchoring, no fishing, …), or a military practice /
                    // firing area with no entry rule: routed straight through.
                }
                _ if RESTRICTED_ENTRY_CLASSES.contains(&acronym) => {
                    // Areas are soft: some charts lay a kilometres-wide
                    // `FSHFAC` belt of pound nets along the coast, across
                    // fairways. Nets charted as points/lines stay hard.
                    let is_area = matches!(f.geometry, Some(Geometry::Areas(_)));
                    if params.allow_restricted_entry || is_area {
                        push_soft_avoid_geometry(f, &mut caution);
                    } else {
                        let da = depth_allowance(f);
                        coarsest_horizontal_m = coarsest_horizontal_m.max(da.horizontal_m);
                        push_geometry(f, params.lateral_margin_m + da.horizontal_m, &mut hard);
                    }
                }

                // ── Soft tiers ────────────────────────────────────────
                _ if CAUTION_AVOID_CLASSES.contains(&acronym) => {
                    if asks_for_caution(f) {
                        push_soft_avoid_geometry(f, &mut caution)
                    }
                }
                _ if CABLE_AVOID_CLASSES.contains(&acronym) => {
                    push_soft_avoid_geometry(f, &mut cable)
                }
                _ if TSS_AVOID_CLASSES.contains(&acronym) => push_areas(f, 0.0, &mut tss),
                _ if PREFERRED_ROUTE_CLASSES.contains(&acronym) => {
                    push_preferred_route_geometry(f, &mut preferred)
                }
                "M_QUAL" => {
                    let catzoc = f.attr("CATZOC").and_then(AttrValue::as_int);
                    if catzoc.is_none_or(|v| v >= CATZOC_LOW_CONFIDENCE_MIN) {
                        push_areas(f, 0.0, &mut survey);
                    }
                }
                _ => {}
            }
        }
    }

    CellConstraints {
        hard,
        depth_avoid,
        depth_soft,
        depth_band,
        charted_depth,
        unsurveyed,
        coverage,
        caution,
        cable,
        tss,
        preferred,
        survey,
        atba,
        check_manually,
        marks: buoy_marks(cell),
        coarsest_horizontal_m,
        finest_scale,
        full_frames: None,
    }
}

/// Which depth tier `eff` (the CATZOC-adjusted charted depth) falls in.
enum DepthTier {
    Hard,
    Avoid,
    Soft,
    None,
}

fn depth_tier(eff: f64, p: &ConstraintParams) -> DepthTier {
    if too_shallow(eff, p.required_depth_m) {
        DepthTier::Hard
    } else if too_shallow(eff, p.avoid_depth_m) {
        DepthTier::Avoid
    } else if too_shallow(eff, p.soft_prefer_depth_m) {
        DepthTier::Soft
    } else {
        DepthTier::None
    }
}

/// Union each [`CellConstraints`] ring type across `parts` and assemble the
/// finished [`ArtifactConstraints`]. `catzoc_horizontal_m` is the `max` of the
/// parts' own; `compilation_scale` is the numerically smallest nonzero.
pub fn combine<'a>(parts: impl IntoIterator<Item = &'a CellConstraints>) -> ArtifactConstraints {
    combine_with(parts, false)
}

/// [`combine`], optionally leaving `charted_depth` unioned on first read.
fn combine_with<'a>(
    parts: impl IntoIterator<Item = &'a CellConstraints>,
    lazy_charted_depth: bool,
) -> ArtifactConstraints {
    let mut classes: [Vec<geo::Polygon<f64>>; CLASS_COUNT] = Default::default();
    // `Some` once any part was cropped: then each class unions on the
    // frame of everything it held before the crop.
    let mut frames: Option<[Option<UnionFrame>; CLASS_COUNT]> = None;
    let mut marks: Vec<BuoyMark> = Vec::new();
    let mut coarsest_horizontal_m: f64 = 0.0;
    let mut finest_scale: u32 = 0;

    for p in parts {
        marks.extend(p.marks.iter().copied());
        for (k, polys) in p.classes().into_iter().enumerate() {
            classes[k].extend(polys.iter().cloned());
        }
        if let Some(pf) = &p.full_frames {
            let f = frames.get_or_insert([None; CLASS_COUNT]);
            for k in 0..CLASS_COUNT {
                f[k] = merge_frames(f[k], pf[k]);
            }
        } else if let Some(f) = &mut frames {
            for (k, polys) in p.classes().into_iter().enumerate() {
                f[k] = merge_frames(f[k], union_input_frame(polys));
            }
        }
        coarsest_horizontal_m = coarsest_horizontal_m.max(p.coarsest_horizontal_m);
        if p.finest_scale > 0 && (finest_scale == 0 || p.finest_scale < finest_scale) {
            finest_scale = p.finest_scale;
        }
    }

    const CHARTED_DEPTH: usize = 4;
    let charted_depth_lazy = lazy_charted_depth.then(|| {
        Arc::new(LazyRings {
            polys: std::mem::take(&mut classes[CHARTED_DEPTH]),
            frame: frames.and_then(|f| f[CHARTED_DEPTH]),
            rings: std::sync::OnceLock::new(),
        })
    });

    // The unions are independent; run them side by side. Nesting inside the
    // build's own `rayon` work is fine.
    use rayon::prelude::*;
    let rings: Vec<Vec<Vec<WorldXy>>> = Vec::from(classes)
        .into_par_iter()
        .enumerate()
        .map(|(k, polys)| rings_of(polys, frames.and_then(|f| f[k])))
        .collect();
    let rings: [Vec<Vec<WorldXy>>; CLASS_COUNT] = rings.try_into().expect("one per class");
    let [hard, depth_avoid, depth_soft, depth_band, charted_depth, unsurveyed, coverage, caution, cable, tss, preferred, survey, atba, check_manually] =
        rings;
    ArtifactConstraints {
        hard,
        depth_avoid,
        depth_soft,
        depth_band,
        charted_depth,
        unsurveyed,
        coverage,
        caution,
        cable,
        tss,
        preferred,
        survey,
        atba,
        check_manually,
        charted_depth_lazy,
        marks,
        catzoc_horizontal_m: coarsest_horizontal_m,
        compilation_scale: finest_scale,
    }
}

/// Union `polys` and flatten to [`ArtifactConstraints`]' ring convention, with
/// `routing::hazards::finish_union`.
///
/// `frame`: union on that grid instead of the input's own (see
/// `finish_union_framed`) — set when `polys` was cropped.
fn rings_of(polys: Vec<geo::Polygon<f64>>, frame: Option<UnionFrame>) -> Vec<Vec<WorldXy>> {
    finish_union_framed(polys, frame)
        .map(|idx| idx.rings)
        .unwrap_or_default()
}

/// A class union deferred until first read: the same `rings_of` the
/// eager build runs, on the same polygons and frame.
#[derive(Debug)]
pub(crate) struct LazyRings {
    polys: Vec<geo::Polygon<f64>>,
    frame: Option<UnionFrame>,
    rings: std::sync::OnceLock<Vec<Vec<WorldXy>>>,
}

impl ArtifactConstraints {
    /// `charted_depth`, unioned now if it was deferred.
    pub(crate) fn charted_depth_rings(&self) -> &[Vec<WorldXy>] {
        match &self.charted_depth_lazy {
            Some(l) => l.rings.get_or_init(|| rings_of(l.polys.clone(), l.frame)),
            None => &self.charted_depth,
        }
    }

    /// Whether `charted_depth` has anything in it, without forcing the
    /// deferred union. `true` on a non-empty input whose union comes out
    /// empty: the caller then rasterizes nothing, as it would have.
    pub(crate) fn may_have_charted_depth(&self) -> bool {
        match &self.charted_depth_lazy {
            Some(l) => !l.polys.is_empty(),
            None => !self.charted_depth.is_empty(),
        }
    }
}

/// Every `M_COVR` `CATCOV=1` area of `cell`, minus its `CATCOV=2` areas, via
/// the same `coverage::cell_coverage` the tiles use. A cell that declares no
/// positive coverage falls back to its own extent rectangle.
fn push_cell_coverage(cell: &Cell, out: &mut Vec<geo::Polygon<f64>>) {
    if let Some(cov) = crate::coverage::cell_coverage(cell) {
        for ring in &cov.rings {
            out.push(geo::Polygon::new(geo_ring(ring), vec![]));
        }
        return;
    }
    let e = &cell.extent;
    if !e.valid {
        return;
    }
    out.push(geo::Polygon::new(
        geo_ring(&[
            WorldXy::new(e.xmin, e.ymin),
            WorldXy::new(e.xmax, e.ymin),
            WorldXy::new(e.xmax, e.ymax),
            WorldXy::new(e.xmin, e.ymax),
            WorldXy::new(e.xmin, e.ymin),
        ]),
        vec![],
    ));
}

/// Every `M_QUAL` area feature of `cell`, as raw rings plus its own
/// `CATZOC` — the lookup table [`catzoc_at`] resolves a hard feature's
/// own zone against.
fn quality_zones(cell: &Cell) -> Vec<QualityZone> {
    let mut zones = Vec::new();
    for f in cell.features_of("M_QUAL") {
        let Some(Geometry::Areas(polys)) = &f.geometry else {
            continue;
        };
        let mut rings: Vec<Vec<WorldXy>> = Vec::new();
        for poly in polys {
            if poly.outer.len() >= 3 {
                rings.push(poly.outer.clone());
            }
        }
        if rings.is_empty() {
            continue;
        }
        zones.push(QualityZone {
            rings,
            extent: f.extent,
            catzoc: f.attr("CATZOC").and_then(AttrValue::as_int),
        });
    }
    zones
}

/// The `CATZOC` of the first zone containing `p`, in cell/feature order.
/// `None` when `p` is in no zone at all, which [`super::catzoc`] treats as
/// `U`, not as "no allowance".
///
/// First match, not worst match: zones do not overlap in practice, and one
/// stray zone's grade should not infect its neighbours.
fn catzoc_at(zones: &[QualityZone], p: WorldXy) -> Option<Option<i64>> {
    for z in zones {
        if !z.extent.contains(p.x, p.y) {
            continue;
        }
        if rings_contain(&z.rings, p) {
            return Some(z.catzoc);
        }
    }
    None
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

/// Every sounding of `f` (a `SOUNDG` 3D multipoint) whose CATZOC-adjusted
/// depth fails `required_depth_m`, as its own point hazard, buffered by
/// [`SOUNDING_HAZARD_RADIUS_M`] plus the CATZOC/margin buffer.
fn push_shallow_soundings(
    f: &Feature,
    allow: CatzocAllowance,
    required_depth_m: f64,
    buffer_m: f64,
    out: &mut Vec<geo::Polygon<f64>>,
) {
    let Some(Geometry::MultiPoint(points)) = &f.geometry else {
        return;
    };
    let r = radius_world_units(feature_centre(f), buffer_m + SOUNDING_HAZARD_RADIUS_M)
        .max(MIN_HAZARD_RADIUS_WORLD);
    for pz in points {
        if too_shallow(allow.effective_depth_m(pz.z), required_depth_m) {
            out.extend(
                geo::Point::new(pz.pos.x as f64, pz.pos.y as f64)
                    .buffer(r)
                    .0,
            );
        }
    }
}

/// [`push_shallow_soundings`] for a depth-tier band: soundings whose
/// CATZOC-adjusted depth is in `[lo_m, hi_m)` (`hi_m` exclusive so a sounding
/// is only ever in one tier).
fn push_soundings_between(
    f: &Feature,
    allow: CatzocAllowance,
    lo_m: f64,
    hi_m: f64,
    buffer_m: f64,
    out: &mut Vec<geo::Polygon<f64>>,
) {
    let Some(Geometry::MultiPoint(points)) = &f.geometry else {
        return;
    };
    let r = radius_world_units(feature_centre(f), buffer_m + SOUNDING_HAZARD_RADIUS_M)
        .max(MIN_HAZARD_RADIUS_WORLD);
    for pz in points {
        let eff = allow.effective_depth_m(pz.z);
        if !too_shallow(eff, lo_m) && too_shallow(eff, hi_m) {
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
/// Like `routing::hazards::push_hazard_geometry`, but the buffer differs per
/// feature and there is a `MultiPoint` arm. Points and lines get at least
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

/// Test-only feature builders, shared with [`super`]'s own integration
/// tests so both sides construct S-57 shapes the same way.
#[cfg(test)]
pub(crate) mod fixtures {
    use super::*;
    use crate::coords::lat_lon_to_world;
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

    /// A full-cell `M_COVR` `CATCOV=1` square, so a synthetic cell makes a
    /// coverage statement instead of falling back to its extent.
    pub(crate) fn coverage(lat: f64, lon: f64, half_side_m: f64) -> Feature {
        attributed_area(
            "M_COVR",
            lat,
            lon,
            half_side_m,
            &[("CATCOV", AttrValue::Int(1))],
        )
    }

    pub(crate) fn m_qual(lat: f64, lon: f64, half_side_m: f64, catzoc: i64) -> Feature {
        attributed_area(
            "M_QUAL",
            lat,
            lon,
            half_side_m,
            &[("CATZOC", AttrValue::Int(catzoc))],
        )
    }

    pub(crate) fn params(required_depth_m: f64) -> ConstraintParams {
        ConstraintParams {
            required_depth_m,
            avoid_depth_m: 0.0,
            soft_prefer_depth_m: 0.0,
            required_air_draft_m: 0.0,
            lateral_margin_m: 0.0,
            catzoc_mode: CatzocMode::Off,
            allow_restricted_entry: false,
            // The fine-search path, and several tests assert on it.
            build_charted_depth: true,
            split_depth_band: false,
        }
    }
}

#[cfg(test)]
mod purity_probe {
    use super::*;

    fn snapshot(p: &CellConstraints) -> Vec<Vec<geo::Polygon<f64>>> {
        p.classes().iter().map(|c| (*c).clone()).collect()
    }

    /// Probe: is `build_one_cell` / `cell_region` a pure function of the
    /// cell, whatever else runs at the same time?
    #[test]
    #[ignore]
    fn parts_are_pure_under_concurrency() {
        let dir = std::env::var("CROP_EQ_DIR").expect("CROP_EQ_DIR");
        let cells: Vec<Cell> = std::env::var("CROP_EQ_CELLS")
            .expect("CROP_EQ_CELLS")
            .split_whitespace()
            .map(|n| {
                let f = std::fs::File::open(format!("{dir}/{n}.senc")).expect("cell");
                let mut c = crate::osenc::read_cell(f).expect("decodes");
                crate::derive::apply(&mut c);
                c
            })
            .collect();
        let p = ConstraintParams {
            required_depth_m: 2.3,
            avoid_depth_m: 4.0,
            soft_prefer_depth_m: 6.0,
            required_air_draft_m: 14.0,
            lateral_margin_m: 30.0,
            catzoc_mode: CatzocMode::Full,
            allow_restricted_entry: false,
            build_charted_depth: true,
            split_depth_band: true,
        };
        let one = rayon::ThreadPoolBuilder::new()
            .num_threads(1)
            .build()
            .unwrap();
        let reference: Vec<_> = one.install(|| {
            cells
                .iter()
                .map(|c| (snapshot(&build_one_cell(c, &p)), cell_region(c)))
                .collect()
        });
        let mut bad = 0;
        for round in 0..3 {
            std::thread::scope(|s| {
                let hs: Vec<_> = (0..4)
                    .map(|t| {
                        let cells = &cells;
                        let p = &p;
                        s.spawn(move || {
                            use rayon::prelude::*;
                            let mut idx: Vec<usize> = (0..cells.len()).collect();
                            idx.rotate_left((t * 3 + round) % cells.len());
                            idx.par_iter()
                                .map(|&i| {
                                    (
                                        i,
                                        snapshot(&build_one_cell(&cells[i], p)),
                                        cell_region(&cells[i]),
                                    )
                                })
                                .collect::<Vec<_>>()
                        })
                    })
                    .collect();
                for h in hs {
                    for (i, parts, region) in h.join().unwrap() {
                        if parts != reference[i].0 {
                            bad += 1;
                            eprintln!("round {round}: cell {i} parts differ");
                        }
                        if region != reference[i].1 {
                            bad += 1;
                            eprintln!("round {round}: cell {i} region differs");
                        }
                    }
                }
            });
        }
        assert_eq!(bad, 0);
    }
}

#[cfg(test)]
mod tests {
    use super::fixtures::*;
    use super::*;
    use crate::coords::lat_lon_to_world;

    const LAT: f64 = 55.0;
    const LON: f64 = 12.0;

    fn rect(x0: f64, y0: f64, x1: f64, y1: f64) -> geo::Polygon<f64> {
        geo::Polygon::new(
            geo::LineString::from(vec![(x0, y0), (x1, y0), (x1, y1), (x0, y1), (x0, y0)]),
            vec![],
        )
    }

    fn ring_classes(a: &ArtifactConstraints) -> [&Vec<Vec<WorldXy>>; CLASS_COUNT] {
        [
            &a.hard,
            &a.depth_avoid,
            &a.depth_soft,
            &a.depth_band,
            &a.charted_depth,
            &a.unsurveyed,
            &a.coverage,
            &a.caution,
            &a.cable,
            &a.tss,
            &a.preferred,
            &a.survey,
            &a.atba,
            &a.check_manually,
        ]
    }

    /// A serial reference for `build_ring_clipped`: one cell at a time in
    /// scale order, each clipped by the regions before it, then one class
    /// union after another.
    fn serial_ring_clipped(cells: &[&Cell], p: &ConstraintParams) -> ArtifactConstraints {
        let mut order: Vec<usize> = (0..cells.len()).collect();
        order.sort_by_key(|&i| match cells[i].meta.compilation_scale {
            0 => u32::MAX,
            s => s,
        });
        let mut parts = Vec::new();
        let mut regions: Vec<geo::MultiPolygon<f64>> = Vec::new();
        for (k, &i) in order.iter().enumerate() {
            let mut part = build_one_cell(cells[i], p);
            part.clip_hazard_classes(&regions.iter().collect::<Vec<_>>());
            if order[k + 1..]
                .iter()
                .any(|&j| cells[j].extent.intersects(&cells[i].extent))
            {
                if let Some(r) = cell_coverage(cells[i]).and_then(|c| coverage_region(&c)) {
                    regions.push(r);
                }
            }
            parts.push(part);
        }
        let mut out = ArtifactConstraints::default();
        let mut classes: [Vec<geo::Polygon<f64>>; CLASS_COUNT] = Default::default();
        for part in &parts {
            for (k, polys) in part.classes().into_iter().enumerate() {
                classes[k].extend(polys.iter().cloned());
            }
            out.marks.extend(part.marks.iter().copied());
        }
        let [hard, depth_avoid, depth_soft, depth_band, charted_depth, unsurveyed, coverage, caution, cable, tss, preferred, survey, atba, check_manually] =
            classes.map(|polys| rings_of(polys, None));
        ArtifactConstraints {
            hard,
            depth_avoid,
            depth_soft,
            depth_band,
            charted_depth,
            unsurveyed,
            coverage,
            caution,
            cable,
            tss,
            preferred,
            survey,
            atba,
            check_manually,
            ..out
        }
    }

    /// The parallel per-cell build, clip and per-class union are
    /// byte-identical to doing it all one step at a time.
    #[test]
    fn the_parallel_ring_clipped_build_equals_the_serial_one() {
        let fine = cell_of(
            vec![
                coverage(LAT, LON, 1_500.0),
                area("LNDARE", LAT, LON + 0.01, 300.0),
                attributed_area(
                    "DEPARE",
                    LAT,
                    LON - 0.01,
                    400.0,
                    &[
                        ("drval1", AttrValue::Float(1.0)),
                        ("drval2", AttrValue::Float(5.0)),
                    ],
                ),
            ],
            4_000,
        );
        let mid = cell_of(
            vec![
                coverage(LAT, LON + 0.01, 4_000.0),
                area("LNDARE", LAT, LON + 0.012, 900.0),
                area("ACHARE", LAT + 0.01, LON, 600.0),
            ],
            20_000,
        );
        let coarse = cell_of(
            vec![
                coverage(LAT, LON, 20_000.0),
                area("LNDARE", LAT + 0.003, LON - 0.004, 2_000.0),
                area("TSSLPT", LAT - 0.05, LON, 3_000.0),
            ],
            90_000,
        );
        let p = params(2.0);
        let cells = [&coarse, &fine, &mid];
        let got = build_ring_clipped(&cells, &p, None, &Fresh);
        let want = serial_ring_clipped(&cells, &p);
        assert_eq!(ring_classes(&got), ring_classes(&want));
        assert_eq!(got.marks, want.marks);
        assert!(!got.hard.is_empty() && !got.caution.is_empty() && !got.tss.is_empty());
        assert_ne!(
            got.hard,
            build(&cells, &p).hard,
            "the clip must have bitten"
        );
    }

    /// Parts shared from a cache across queries give the same answer as
    /// parts built fresh — on the first call (filling it) and every one
    /// after (hits), cropped or not — and are never altered by the clip
    /// or the crop.
    #[test]
    fn cached_parts_build_what_fresh_parts_build() {
        let fine = cell_of(
            vec![
                coverage(LAT, LON, 1_500.0),
                area("LNDARE", LAT, LON + 0.01, 300.0),
            ],
            4_000,
        );
        let coarse = cell_of(
            vec![
                coverage(LAT, LON, 20_000.0),
                area("LNDARE", LAT + 0.003, LON - 0.004, 2_000.0),
                area("ACHARE", LAT - 0.01, LON, 3_000.0),
            ],
            90_000,
        );
        let caches = [PartsCache::default(), PartsCache::default()];
        let source = CachedParts::new(vec![(&fine, &caches[0]), (&coarse, &caches[1])]);
        let p = params(2.0);
        let cells = [&coarse, &fine];
        let crop = geo::Rect::new(
            geo::Coord {
                x: f64::from(lat_lon_to_world(LAT + 0.01, LON - 0.01).x),
                y: f64::from(lat_lon_to_world(LAT + 0.01, LON - 0.01).y),
            },
            geo::Coord {
                x: f64::from(lat_lon_to_world(LAT - 0.005, LON + 0.02).x),
                y: f64::from(lat_lon_to_world(LAT - 0.005, LON + 0.02).y),
            },
        );
        for crop in [None, Some(&crop), None, Some(&crop)] {
            let want = build_ring_clipped(&cells, &p, crop, &Fresh);
            let got = build_ring_clipped(&cells, &p, crop, &source);
            assert_eq!(ring_classes(&got), ring_classes(&want));
            assert_eq!(got.marks, want.marks);
        }
        // One entry per cell, reused rather than rebuilt.
        let a = caches[1].parts(&coarse, &p);
        assert!(Arc::ptr_eq(&a, &caches[1].parts(&coarse, &p)));
        assert_eq!(caches[1].lock().len(), 1);
        assert!(caches[1].approx_bytes() > 0);
    }

    #[test]
    fn the_parts_cache_keeps_the_most_recent_param_sets() {
        let c = cell_of(vec![coverage(LAT, LON, 1_000.0)], 10_000);
        let cache = PartsCache::default();
        let depth = |d: f64| params(d);
        let first = cache.parts(&c, &depth(1.0));
        for d in [2.0, 3.0, 4.0, 5.0] {
            cache.parts(&c, &depth(d));
        }
        assert_eq!(cache.lock().len(), PARTS_CACHE_SLOTS);
        // 1.0 was least recently used and is gone: a fresh build.
        assert!(!Arc::ptr_eq(&first, &cache.parts(&c, &depth(1.0))));
        // Touching 3.0 keeps it through one more insert; 4.0 goes.
        let three = cache.parts(&c, &depth(3.0));
        cache.parts(&c, &depth(6.0));
        assert!(Arc::ptr_eq(&three, &cache.parts(&c, &depth(3.0))));
        // A bit-different param is a different key.
        let mut q = depth(3.0);
        q.lateral_margin_m = -0.0;
        assert_ne!(q.cache_key(), depth(3.0).cache_key());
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

    fn built(features: Vec<Feature>, p: ConstraintParams) -> ArtifactConstraints {
        let c = cell_of(features, 10_000);
        build(&[&c], &p)
    }

    /// What `mivnav::build_region`'s per-cell cache relies on: `build(cells)`
    /// == `combine(cells.map(build_one_cell))`, byte for byte, over a scenario
    /// that touches every accumulator and both scalars (a hard structure, an
    /// M_QUAL grade that buffers it, a soft TSS area, and cells of differing
    /// scale).
    #[test]
    fn build_equals_the_combine_of_its_per_cell_parts() {
        // `Full`, so the CATZOC buffer is applied and `catzoc_horizontal_m` is
        // non-zero.
        let p = ConstraintParams {
            catzoc_mode: CatzocMode::Full,
            ..params(2.0)
        };
        let a = cell_of(
            vec![
                area("PONTON", LAT, LON, 150.0),
                attributed_area("M_QUAL", LAT, LON, 600.0, &[("CATZOC", AttrValue::Int(6))]),
            ],
            10_000,
        );
        let b = cell_of(vec![area("TSSLPT", LAT + 0.02, LON, 300.0)], 4_000);

        let monolithic = build(&[&a, &b], &p);
        let parts = [build_one_cell(&a, &p), build_one_cell(&b, &p)];
        let combined = combine(&parts);

        assert_eq!(combined.hard, monolithic.hard);
        assert_eq!(combined.tss, monolithic.tss);
        assert_eq!(combined.survey, monolithic.survey);
        assert_eq!(combined.coverage, monolithic.coverage);
        assert_eq!(combined.catzoc_horizontal_m, monolithic.catzoc_horizontal_m);
        assert_eq!(combined.compilation_scale, monolithic.compilation_scale);
        // …and the scenario really exercised both scalars.
        assert_eq!(monolithic.compilation_scale, 4_000, "the finer scale wins");
        assert!(monolithic.catzoc_horizontal_m > 0.0, "CATZOC 6 buffers");
        assert!(!monolithic.hard.is_empty() && !monolithic.tss.is_empty());
    }

    fn hard_at(c: &ArtifactConstraints, lat: f64, lon: f64) -> bool {
        rings_contain(&c.hard, lat_lon_to_world(lat, lon))
    }

    fn avoid_at(c: &ArtifactConstraints, lat: f64, lon: f64) -> bool {
        rings_contain(&c.depth_avoid, lat_lon_to_world(lat, lon))
    }

    fn soft_at(c: &ArtifactConstraints, lat: f64, lon: f64) -> bool {
        rings_contain(&c.depth_soft, lat_lon_to_world(lat, lon))
    }

    fn charted_at(c: &ArtifactConstraints, lat: f64, lon: f64) -> bool {
        rings_contain(&c.charted_depth, lat_lon_to_world(lat, lon))
    }

    /// [`params`] with the soft-depth tiers switched on.
    fn tiered_params(required: f64, avoid: f64, soft: f64) -> ConstraintParams {
        ConstraintParams {
            avoid_depth_m: avoid,
            soft_prefer_depth_m: soft,
            ..params(required)
        }
    }

    #[test]
    fn a_limit_is_about_shallower_water_only() {
        let at_limit = |d1| {
            built(
                vec![depare(LAT, LON, 200.0, d1)],
                tiered_params(2.0, 4.0, 6.0),
            )
        };
        let tiers = |c: &ArtifactConstraints| {
            let (avoid, soft) = (
                rings_contain(&c.depth_avoid, lat_lon_to_world(LAT, LON)),
                soft_at(c, LAT, LON),
            );
            (hard_at(c, LAT, LON), avoid, soft)
        };
        assert_eq!(tiers(&at_limit(1.9)), (true, false, false));
        assert_eq!(tiers(&at_limit(2.0)), (false, true, false));
        assert_eq!(tiers(&at_limit(4.0)), (false, false, true));
        assert_eq!(tiers(&at_limit(6.0)), (false, false, false));
    }

    // ── the construction family ───────────────────────────────────────

    #[test]
    fn every_construction_class_v3_lists_is_a_hard_block() {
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
    fn a_gate_is_a_plain_block_in_this_mvp() {
        let c = built(vec![area("GATCON", LAT, LON, 200.0)], params(2.0));
        assert!(hard_at(&c, LAT, LON), "a gate blocks");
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

    // ── depth ─────────────────────────────────────────────────────────

    #[test]
    fn a_wide_band_is_gated_by_drval1_not_drval2() {
        // The shallow edge gates: a 0-10 m band is unsafe for a 2.3 m draft.
        let wide = attributed_area(
            "DEPARE",
            LAT,
            LON,
            200.0,
            &[
                ("drval1", AttrValue::Float(0.0)),
                ("drval2", AttrValue::Float(10.0)),
            ],
        );
        let c = built(vec![wide], params(2.3));
        assert!(hard_at(&c, LAT, LON));

        let deep = attributed_area(
            "DEPARE",
            LAT,
            LON,
            200.0,
            &[
                ("drval1", AttrValue::Float(5.0)),
                ("drval2", AttrValue::Float(30.0)),
            ],
        );
        let c = built(vec![deep], params(2.3));
        assert!(
            c.hard.is_empty(),
            "a band whose shallow edge clears is safe"
        );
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

    // ── charted-depth soft tiers ──────────────────────────────────────

    fn depare(lat: f64, lon: f64, half: f64, drval1: f64) -> Feature {
        attributed_area(
            "DEPARE",
            lat,
            lon,
            half,
            &[
                ("drval1", AttrValue::Float(drval1)),
                ("drval2", AttrValue::Float(drval1 + 20.0)),
            ],
        )
    }

    #[test]
    fn a_drval2_only_depare_still_lands_in_charted_depth() {
        // The build's `field::depth_columns` stamps a `depth_max` for a DEPARE
        // carrying only DRVAL2, so the band topology can call a cell outside
        // `M_COVR` navigable. `charted_depth` must hold the same polygon, or
        // the coarse route has no fine counterpart.
        let deep_edge_only = attributed_area(
            "DEPARE",
            LAT,
            LON,
            200.0,
            &[("drval2", AttrValue::Float(12.0))],
        );
        let c = built(vec![deep_edge_only], tiered_params(2.0, 4.0, 6.0));
        assert!(
            charted_at(&c, LAT, LON),
            "a DRVAL2-only DEPARE is still 'a chart states a depth here'"
        );
        // No DRVAL1 ⇒ no depth test ran ⇒ no tier, no hard block.
        assert!(c.hard.is_empty());
        assert!(!avoid_at(&c, LAT, LON) && !soft_at(&c, LAT, LON));
    }

    #[test]
    fn a_depare_with_no_drval_at_all_contributes_no_charted_depth() {
        // Neither DRVAL: `depth_columns` skips it, so `charted_depth` must
        // too.
        let bare = attributed_area("DEPARE", LAT, LON, 200.0, &[]);
        let c = built(vec![bare], tiered_params(2.0, 4.0, 6.0));
        assert!(!charted_at(&c, LAT, LON));
    }

    #[test]
    fn a_depare_between_required_and_avoid_lands_in_the_avoid_tier_not_hard() {
        // 3 m water, hard floor 2 m, avoid tier out to 4 m.
        let c = built(
            vec![depare(LAT, LON, 200.0, 3.0)],
            tiered_params(2.0, 4.0, 6.0),
        );
        assert!(c.hard.is_empty(), "3 m clears the 2 m hard floor");
        assert!(avoid_at(&c, LAT, LON), "and falls in the heavy avoid tier");
        assert!(
            !soft_at(&c, LAT, LON),
            "tiers are exclusive — not also in soft"
        );
    }

    #[test]
    fn a_depare_between_avoid_and_soft_prefer_lands_in_the_soft_tier() {
        let c = built(
            vec![depare(LAT, LON, 200.0, 5.0)],
            tiered_params(2.0, 4.0, 6.0),
        );
        assert!(c.hard.is_empty());
        assert!(!avoid_at(&c, LAT, LON));
        assert!(
            soft_at(&c, LAT, LON),
            "5 m is in the light 'prefer deeper' tier"
        );
    }

    #[test]
    fn deep_water_is_in_no_tier_and_the_hard_floor_still_bites() {
        let c = built(
            vec![depare(LAT, LON, 200.0, 10.0)],
            tiered_params(2.0, 4.0, 6.0),
        );
        assert!(c.hard.is_empty() && !avoid_at(&c, LAT, LON) && !soft_at(&c, LAT, LON));

        let c = built(
            vec![depare(LAT, LON, 200.0, 1.5)],
            tiered_params(2.0, 4.0, 6.0),
        );
        assert!(
            hard_at(&c, LAT, LON),
            "1.5 m is below the 2 m floor — still HARD"
        );
        assert!(
            !avoid_at(&c, LAT, LON),
            "a hard-blocked area is not also a soft tier"
        );
    }

    #[test]
    fn the_tiers_are_off_when_the_thresholds_are_zero() {
        // `0.0` thresholds: no tiers.
        let c = built(vec![depare(LAT, LON, 200.0, 3.0)], params(2.0));
        assert!(c.hard.is_empty() && c.depth_avoid.is_empty() && c.depth_soft.is_empty());
    }

    #[test]
    fn shallow_soundings_bucket_into_the_right_tier() {
        let c = built(
            vec![soundg(LAT, LON, &[1.5, 3.0, 5.0, 12.0])],
            tiered_params(2.0, 4.0, 6.0),
        );
        // `soundg` lays the points at `LAT + i * 0.0005`.
        assert!(hard_at(&c, LAT, LON), "1.5 m sounding — hard");
        assert!(avoid_at(&c, LAT + 0.0005, LON), "3 m sounding — avoid tier");
        assert!(soft_at(&c, LAT + 0.0010, LON), "5 m sounding — soft tier");
        assert!(
            !hard_at(&c, LAT + 0.0015, LON)
                && !avoid_at(&c, LAT + 0.0015, LON)
                && !soft_at(&c, LAT + 0.0015, LON),
            "12 m sounding — no tier"
        );
    }

    // ── charted hazards ───────────────────────────────────────────────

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

    // ── overhead ──────────────────────────────────────────────────────

    #[test]
    fn every_overhead_class_v3_lists_is_air_draft_gated() {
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
            rings_contain(&c.check_manually, lat_lon_to_world(LAT, LON)),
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

    // ── regulatory ────────────────────────────────────────────────────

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
        assert!(
            rings_contain(&c.caution, lat_lon_to_world(LAT, LON)),
            "released, but still soft-avoided rather than free"
        );
    }

    #[test]
    fn restrn_14_is_a_heavy_soft_cost_never_a_block() {
        let c = built(
            vec![attributed_area(
                "RESARE",
                LAT,
                LON,
                200.0,
                &[("RESTRN", AttrValue::IntList(vec![14]))],
            )],
            params(2.0),
        );
        assert!(c.hard.is_empty(), "ATBA must never hard-block");
        assert!(rings_contain(&c.atba, lat_lon_to_world(LAT, LON)));
    }

    #[test]
    fn a_prohibited_atba_is_still_prohibited() {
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
        assert!(c.atba.is_empty());
    }

    #[test]
    fn only_passage_restrictions_cost_anything() {
        for (codes, costs) in [
            (vec![3], false),           // fishing prohibited
            (vec![1, 2, 5, 24], false), // anchoring/trawling/dragging
            (vec![27], true),           // speed restricted
            (vec![13], true),           // no wake
            (vec![3, 27], true),        // mixed: the passage one wins
        ] {
            let c = built(
                vec![attributed_area(
                    "RESARE",
                    LAT,
                    LON,
                    200.0,
                    &[("RESTRN", AttrValue::IntList(codes.clone()))],
                )],
                params(2.0),
            );
            assert!(c.hard.is_empty(), "{codes:?}");
            assert_eq!(
                rings_contain(&c.caution, lat_lon_to_world(LAT, LON)),
                costs,
                "{codes:?}"
            );
        }
    }

    #[test]
    fn a_firing_area_costs_nothing_unless_it_bars_entry() {
        let free = built(vec![area("MIPARE", LAT, LON, 200.0)], params(2.0));
        assert!(free.hard.is_empty() && free.caution.is_empty() && free.atba.is_empty());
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
    fn a_restrn_less_resare_is_soft_avoided_not_blocked() {
        let c = built(vec![area("RESARE", LAT, LON, 200.0)], params(2.0));
        assert!(c.hard.is_empty());
        assert!(rings_contain(&c.caution, lat_lon_to_world(LAT, LON)));
    }

    #[test]
    fn marine_farm_and_fishing_facility_areas_are_soft() {
        for class in RESTRICTED_ENTRY_CLASSES {
            let c = built(vec![area(class, LAT, LON, 200.0)], params(2.0));
            assert!(c.hard.is_empty(), "{class} area is not a hard block");
            assert!(
                rings_contain(&c.caution, lat_lon_to_world(LAT, LON)),
                "{class} area costs"
            );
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

    // ── unknown water ─────────────────────────────────────────────────

    #[test]
    fn unsare_no_longer_blocks_it_is_governed_by_charted_depth() {
        // A bare UNSARE (no depth stated) is no hard constraint. It feeds the
        // optional `survey` weight and the `check_manually` flag.
        let c = built(vec![area("UNSARE", LAT, LON, 200.0)], params(2.0));
        assert!(c.hard.is_empty(), "UNSARE is not a hard block");
        assert!(
            c.unsurveyed.is_empty(),
            "UNSARE must not reach the F_UNKNOWN block: depth governs it"
        );
        assert!(rings_contain(&c.check_manually, lat_lon_to_world(LAT, LON)));
        assert!(rings_contain(&c.survey, lat_lon_to_world(LAT, LON)));
    }

    #[test]
    fn a_cells_coverage_statement_is_read_from_m_covr() {
        let c = built(
            vec![coverage(LAT, LON, 500.0), area("LNDARE", LAT, LON, 50.0)],
            params(2.0),
        );
        assert!(rings_contain(&c.coverage, lat_lon_to_world(LAT, LON)));
        assert!(
            !rings_contain(&c.coverage, lat_lon_to_world(LAT + 0.05, LON)),
            "well outside the M_COVR square is not covered"
        );
    }

    #[test]
    fn a_cell_with_no_m_covr_falls_back_to_its_own_extent() {
        let c = built(vec![area("LNDARE", LAT, LON, 200.0)], params(2.0));
        assert!(!c.coverage.is_empty());
        assert!(rings_contain(&c.coverage, lat_lon_to_world(LAT, LON)));
    }

    // ── CATZOC as real geometry ───────────────────────────────────────

    #[test]
    fn the_catzoc_horizontal_figure_really_grows_the_hard_geometry() {
        let make = |mode: CatzocMode| {
            let mut p = params(2.0);
            p.catzoc_mode = mode;
            built(
                vec![
                    m_qual(LAT, LON, 3_000.0, 3), // CATZOC B => 50m
                    area("LNDARE", LAT, LON, 100.0),
                ],
                p,
            )
        };
        let off = make(CatzocMode::Off);
        let half = make(CatzocMode::Half);
        let full = make(CatzocMode::Full);
        let width = |c: &ArtifactConstraints| {
            let mut e = Extent::invalid();
            for ring in &c.hard {
                for p in ring {
                    e.extend_point(*p);
                }
            }
            (e.xmax - e.xmin) as i64
        };
        assert!(
            width(&off) < width(&half) && width(&half) < width(&full),
            "off={} half={} full={}",
            width(&off),
            width(&half),
            width(&full)
        );
        // 100 m half-side + 50 m buffer: a point 130 m out is now unsafe.
        assert!(!hard_at(&off, LAT, LON + 0.00204));
        assert!(hard_at(&full, LAT, LON + 0.00204));
    }

    #[test]
    fn depth_only_keeps_the_geometry_but_still_shallows_the_depth_test() {
        let mut p = params(2.0);
        p.catzoc_mode = CatzocMode::DepthOnly;
        // CATZOC C: 2.00m + 5%. A charted 4.0m band reads as
        // 4.0 - (2.0 + 0.2) = 1.8m, which fails a 2.0m requirement.
        let c = built(
            vec![
                m_qual(LAT, LON, 3_000.0, 4),
                attributed_area(
                    "DEPARE",
                    LAT,
                    LON,
                    200.0,
                    &[("drval1", AttrValue::Float(4.0))],
                ),
            ],
            p,
        );
        assert!(hard_at(&c, LAT, LON));
        // Off: the same band passes.
        let c = built(
            vec![
                m_qual(LAT, LON, 3_000.0, 4),
                attributed_area(
                    "DEPARE",
                    LAT,
                    LON,
                    200.0,
                    &[("drval1", AttrValue::Float(4.0))],
                ),
            ],
            params(2.0),
        );
        assert!(c.hard.is_empty());
    }

    #[test]
    fn a_features_own_zone_decides_its_buffer_not_the_cells_worst_zone() {
        let mut p = params(2.0);
        p.catzoc_mode = CatzocMode::Full;
        // Two zones side by side: A1 (5m) around the wreck, C (500m)
        // well away from it. The wreck must get A1's tiny buffer.
        let c = built(
            vec![
                m_qual(LAT, LON, 400.0, 1),
                m_qual(LAT, LON + 0.05, 400.0, 4),
                point("UWTROC", LAT, LON, &[("VALSOU", AttrValue::Float(0.5))]),
            ],
            p,
        );
        assert!(hard_at(&c, LAT, LON));
        assert!(
            !hard_at(&c, LAT, LON + 0.0016), // ~100m east
            "an A1-zone wreck must not carry C's 500m buffer"
        );
        // The reported ladder input is still the coarsest zone present.
        assert_eq!(c.catzoc_horizontal_m, 500.0);
    }

    #[test]
    fn no_m_qual_anywhere_reports_the_d_u_horizontal_figure() {
        let mut p = params(2.0);
        p.catzoc_mode = CatzocMode::Full;
        let c = built(vec![area("LNDARE", LAT, LON, 100.0)], p);
        assert_eq!(c.catzoc_horizontal_m, 1000.0);
    }

    /// A corridor with one small declared M_QUAL zone (A1, 5 m) plus a hard
    /// hazard outside that zone (which gets the unzoned figure, 1000 m at
    /// `Full`) must report the larger one. 5 m would pick a fine ladder rung
    /// for a hazard that is really buffered by 1000 m.
    #[test]
    fn an_unzoned_hazard_outside_a_small_zone_still_widens_the_reported_figure() {
        let mut p = params(2.0);
        p.catzoc_mode = CatzocMode::Full;
        let c = built(
            vec![
                // A tiny A1 zone (5m) nowhere near the hazard below.
                m_qual(LAT, LON, 50.0, 1),
                // A wreck far outside that zone: falls back to unzoned U (1000
                // m at Full).
                point(
                    "UWTROC",
                    LAT,
                    LON + 0.5,
                    &[("VALSOU", AttrValue::Float(0.5))],
                ),
            ],
            p,
        );
        assert_eq!(
            c.catzoc_horizontal_m, 1000.0,
            "the unzoned hazard's own 1000m buffer must not be hidden behind the zone's 5m"
        );
    }

    #[test]
    fn the_finest_compilation_scale_over_every_cell_is_reported() {
        let coarse = cell_of(vec![area("LNDARE", LAT, LON, 100.0)], 90_000);
        let fine = cell_of(vec![area("LNDARE", LAT, LON, 100.0)], 12_000);
        let c = build(&[&coarse, &fine], &params(2.0));
        assert_eq!(c.compilation_scale, 12_000);
    }

    // ── soft tiers keep the existing modules' class split ──────────────

    #[test]
    fn the_soft_families_land_in_their_existing_config_weights_buckets() {
        let c = built(
            vec![
                area("ACHARE", LAT, LON, 200.0),
                line("CBLSUB", LAT, LON, &[]),
                area("TSSLPT", LAT, LON, 200.0),
                area("FAIRWY", LAT, LON, 200.0),
                m_qual(LAT, LON, 200.0, 5),
            ],
            params(2.0),
        );
        let p = lat_lon_to_world(LAT, LON);
        assert!(rings_contain(&c.caution, p));
        assert!(rings_contain(&c.cable, p));
        assert!(rings_contain(&c.tss, p));
        assert!(rings_contain(&c.preferred, p));
        assert!(rings_contain(&c.survey, p));
        assert!(c.hard.is_empty(), "none of them is a hard block");
    }
}
