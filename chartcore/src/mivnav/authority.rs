// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! Region-wide authority resolution: the finest cell wins, decided once per artifact
//! region rather than once per rendered tile.
//!
//! The policy (finest tier first, only a strictly finer tier may silence, a bare extent
//! box is not evidence, a cell without coverage is always kept) is
//! [`crate::mvt::select::authority_with`], shared with the tiler so the artifact and the
//! drawn chart agree on which cell is in charge. This module supplies the geometry:
//!
//! - **World-space rings, not [`crate::mvt::mask::TileMask`].** The tiler rounds
//!   coverage onto one tile's pixel grid, which is tens of metres at overview zoom; the
//!   artifact's finest level is metres.
//! - **One ring at a time, folded.** `i_overlay` can return a less clipped result when
//!   given many edge-to-edge coverage rings at once (see
//!   `routing::hazards::clip_to_authority`). `(A − B) − C == A − (B ∪ C)`, so folding
//!   small subtrahends gives the same answer.
//! - **Only the tier ordering of `mvt::select` is reused.** Its coverage completion,
//!   detail equalization, SCAMIN donors and cell cap serve rendering at a zoom level,
//!   which the artifact does not have.
//! - **The tier key is the tiler's.** [`RegionCell::from_meta`] derives `max_zoom` with
//!   [`crate::mvt::zoom_range_for_scale`]; a test pins it.

use geo::BooleanOps;

use crate::coords::{unwrap_towards, Extent, WorldXy};
use crate::coverage::{cell_coverage, signed_area2_world, Coverage};
use crate::model::{Cell, CellMeta};
use crate::mvt::select::CellDesc;
use crate::routing::hazards::geo_ring;

/// One candidate cell for the region-wide pass, owning its coverage ([`CellDesc`] only
/// borrows it). Build a `Vec<RegionCell>` once for the chart set, then hand
/// [`cell_descs`] to [`region_authority`] for every region.
#[derive(Debug, Clone, PartialEq)]
pub struct RegionCell {
    /// Dataset name: the last sort tiebreak, so the output order is deterministic.
    pub name: String,
    /// Compilation scale denominator (CSCL).
    pub scale: u32,
    /// The cell's native zoom, its detail tier. See [`RegionCell::from_meta`].
    pub max_zoom: u8,
    /// The cell's declared coverage, or `None` when it declared none; such a cell can
    /// neither be silenced nor silence others.
    pub coverage: Option<Coverage>,
}

impl RegionCell {
    /// From a cell's metadata plus a coverage the caller already has, usually the OSENC
    /// `CELL_COVR`/`CELL_NOCOVR` block from a header-only read
    /// ([`crate::osenc::read_header`]), which is what the tiler uses too.
    ///
    /// `max_zoom` is [`crate::mvt::zoom_range_for_scale`]`(scale).1`. It must match what
    /// the tiler feeds `mvt::select`, or the artifact and the chart disagree about which
    /// cell is finer.
    pub fn from_meta(meta: &CellMeta, coverage: Option<Coverage>) -> RegionCell {
        RegionCell {
            name: meta.name.clone(),
            scale: meta.compilation_scale,
            max_zoom: crate::mvt::zoom_range_for_scale(meta.compilation_scale).1,
            coverage,
        }
    }

    /// From a decoded cell alone, taking coverage from its `M_COVR` features
    /// ([`crate::coverage::cell_coverage`]), for callers that did no header read.
    pub fn from_cell(cell: &Cell) -> RegionCell {
        RegionCell::from_meta(&cell.meta, cell_coverage(cell))
    }
}

/// Borrow a `RegionCell` slice as the [`CellDesc`] slice the shared
/// authority core takes. Indices line up with the input, so
/// [`region_authority`]'s returned indices index `cells` directly.
pub fn cell_descs(cells: &[RegionCell]) -> Vec<CellDesc<'_, Coverage>> {
    cells
        .iter()
        .map(|c| CellDesc {
            scale: c.scale,
            max_zoom: c.max_zoom,
            name: &c.name,
            coverage: c.coverage.as_ref(),
        })
        .collect()
}

/// The authority pass over `extent`, sharing the tiler's tier ordering
/// ([`crate::mvt::select::authority_with`]).
///
/// Returns `(kept, redundant)` as indices into `cells`: `kept` are authoritative over
/// some ground inside `extent`; `redundant` are those a strictly finer tier already
/// charts in full there. `candidate_idx` selects which cells take part; the caller
/// filters to those that reach `extent`.
pub fn region_authority(
    cells: &[CellDesc<'_, Coverage>],
    candidate_idx: &[usize],
    extent: Extent,
) -> (Vec<usize>, Vec<usize>) {
    crate::mvt::select::authority_with(cells, candidate_idx, |cov, finer| {
        has_residual_in_region(cov, finer, &extent)
    })
}

/// Does `cov` chart ground inside `extent` that none of `finer` charts? The world-space
/// twin of `mvt::mask::coverage_has_residual_in_tile`.
///
/// Returns `false` (already charted by finer cells, drop) only when that is provable;
/// every unclear case returns `true` (keep), including a candidate that does not reach
/// `extent`, as in the tiler. Dropping wrongly loses chart data for real water; keeping
/// wrongly only costs time.
///
/// A [`Coverage`] is a ring set under the nonzero winding rule: positive rings chart,
/// negative rings declare no data. The boolean engine has no such rule, so each side is
/// rebuilt as `union(positive) − union(negative)`.
pub fn has_residual_in_region(cov: &Coverage, finer: &[&Coverage], extent: &Extent) -> bool {
    if !extent.valid || extent.xmin >= extent.xmax || extent.ymin >= extent.ymax {
        return true; // nothing can be proven over a degenerate region
    }
    // Each cell's rings are unwrapped into their own ±180° frame, so adjacent cells
    // across the antimeridian can sit a whole world apart in x. Slide each coverage, as
    // a unit, into the region's frame first.
    let anchor = extent.midpoint().x as i64;
    let cand_dx = seam_shift(cov, anchor);
    if !extent_overlaps(extent, &cov.extent, cand_dx) {
        return true; // the candidate charts nothing here (see above: keep)
    }
    // Fast path without geometry: nothing finer reaches the candidate's ground here.
    // This is the common case.
    let finer: Vec<(&Coverage, f64)> = finer
        .iter()
        .map(|f| {
            let dx = seam_shift(f, anchor);
            (*f, dx)
        })
        .filter(|(f, dx)| {
            extent_overlaps(extent, &f.extent, *dx)
                && extent_overlaps(&shifted_extent(&cov.extent, cand_dx), &f.extent, *dx)
        })
        .collect();
    if finer.is_empty() {
        return true;
    }
    // The candidate's own region inside `extent`. Unbuildable ⇒ nothing can
    // be proven ⇒ keep.
    let Some(mut acc) = region_within(cov, cand_dx, extent) else {
        return true;
    };
    for (f, dx) in finer {
        // `f`'s no-data rings, if any: subtracted from each of its charting
        // rings before that ring is subtracted from `acc`, so
        // `⋃ᵢ(Pᵢ − ⋃ⱼNⱼ) == (⋃ᵢPᵢ) − ⋃ⱼNⱼ` — `f`'s real region — comes out
        // of `acc` and nothing else does.
        let negatives: Vec<&Vec<WorldXy>> = f
            .rings
            .iter()
            .filter(|r| signed_area2_world(r) < 0)
            .collect();
        for ring in &f.rings {
            if acc.0.is_empty() {
                break; // fully charted by finer cells already — stop folding
            }
            if signed_area2_world(ring) <= 0 {
                continue;
            }
            // Cheap per-ring gate before the boolean: `acc` only ever
            // shrinks and never leaves `extent`, so a ring whose own bbox
            // misses `extent` cannot touch any of it.
            if !ring_reaches(ring, dx, extent) {
                continue;
            }
            let mut one = single(ring, dx);
            for neg in &negatives {
                if one.0.is_empty() {
                    break;
                }
                one = one.difference(&single(neg, dx));
            }
            if one.0.is_empty() {
                continue;
            }
            acc = acc.difference(&one);
        }
    }
    !acc.0.is_empty()
}

/// `cov`'s charted region, clipped to `extent`, in the region's seam frame
/// (`dx` from [`seam_shift`]). `None` when it is empty.
fn region_within(cov: &Coverage, dx: f64, extent: &Extent) -> Option<geo::MultiPolygon<f64>> {
    let mut adds: Vec<geo::Polygon<f64>> = Vec::new();
    let mut subs: Vec<&Vec<WorldXy>> = Vec::new();
    for ring in &cov.rings {
        match signed_area2_world(ring) {
            a if a > 0 => adds.push(polygon(ring, dx)),
            a if a < 0 => subs.push(ring),
            _ => {}
        }
    }
    if adds.is_empty() {
        return None;
    }
    // One `unary_union` over a single cell's charting rings is safe; only many-cell
    // input is not (module docs).
    let mut region = geo::unary_union(&adds);
    for neg in subs {
        if region.0.is_empty() {
            return None;
        }
        region = region.difference(&single(neg, dx));
    }
    let clipped = region.intersection(&rect(extent));
    (!clipped.0.is_empty()).then_some(clipped)
}

/// One coverage ring as a hole-less polygon, slid by `dx`.
fn polygon(ring: &[WorldXy], dx: f64) -> geo::Polygon<f64> {
    let mut ls = geo_ring(ring);
    if dx != 0.0 {
        for c in ls.0.iter_mut() {
            c.x += dx;
        }
    }
    geo::Polygon::new(ls, vec![])
}

/// …as a one-polygon `MultiPolygon`, the shape `BooleanOps` takes.
fn single(ring: &[WorldXy], dx: f64) -> geo::MultiPolygon<f64> {
    geo::MultiPolygon::new(vec![polygon(ring, dx)])
}

/// `extent` as a rectangle to clip against.
fn rect(e: &Extent) -> geo::MultiPolygon<f64> {
    let (x0, x1) = (e.xmin as f64, e.xmax as f64);
    let (y0, y1) = (e.ymin as f64, e.ymax as f64);
    geo::MultiPolygon::new(vec![geo::Polygon::new(
        geo::LineString::new(vec![
            geo::Coord { x: x0, y: y0 },
            geo::Coord { x: x1, y: y0 },
            geo::Coord { x: x1, y: y1 },
            geo::Coord { x: x0, y: y1 },
            geo::Coord { x: x0, y: y0 },
        ]),
        vec![],
    )])
}

/// How far to slide `cov`'s ring set, in whole worlds, so it shares a ±180° frame with
/// `anchor` (a world x). Zero away from the antimeridian.
///
/// One shift for the whole coverage: its rings already share a frame
/// ([`crate::coords::unwrap_anchor`]), and shifting them separately would tear it apart.
fn seam_shift(cov: &Coverage, anchor: i64) -> f64 {
    if !cov.extent.valid {
        return 0.0;
    }
    let mid = cov.extent.midpoint().x;
    f64::from(unwrap_towards(mid, anchor)) - f64::from(mid)
}

/// `e` slid by `dx`, as `f64` bounds (`(xmin, xmax, ymin, ymax)`): a shifted extent can
/// leave the `i32` world range.
fn shifted_bounds(e: &Extent, dx: f64) -> (f64, f64, f64, f64) {
    (
        f64::from(e.xmin) + dx,
        f64::from(e.xmax) + dx,
        f64::from(e.ymin),
        f64::from(e.ymax),
    )
}

/// `e` slid by `dx`, clamped back into an `Extent` for a further overlap
/// test against another shifted extent.
fn shifted_extent(e: &Extent, dx: f64) -> Extent {
    let mut out = *e;
    if dx != 0.0 {
        let clamp = |v: f64| v.clamp(f64::from(i32::MIN), f64::from(i32::MAX)) as i32;
        out.xmin = clamp(f64::from(e.xmin) + dx);
        out.xmax = clamp(f64::from(e.xmax) + dx);
    }
    out
}

/// Does the region overlap `cov_extent` once slid by `dx`? A false overlap only costs
/// one wasted boolean.
fn extent_overlaps(region: &Extent, cov_extent: &Extent, dx: f64) -> bool {
    if !cov_extent.valid || !region.valid {
        return false;
    }
    let (xmin, xmax, ymin, ymax) = shifted_bounds(cov_extent, dx);
    !(xmax < f64::from(region.xmin)
        || f64::from(region.xmax) < xmin
        || ymax < f64::from(region.ymin)
        || f64::from(region.ymax) < ymin)
}

/// Does one ring's own bounding box reach `extent` once slid by `dx`?
fn ring_reaches(ring: &[WorldXy], dx: f64, extent: &Extent) -> bool {
    let mut bb: Option<(f64, f64, f64, f64)> = None;
    for p in ring {
        let (x, y) = (f64::from(p.x) + dx, f64::from(p.y));
        bb = Some(match bb {
            None => (x, x, y, y),
            Some((x0, x1, y0, y1)) => (x0.min(x), x1.max(x), y0.min(y), y1.max(y)),
        });
    }
    let Some((xmin, xmax, ymin, ymax)) = bb else {
        return false;
    };
    !(xmax < f64::from(extent.xmin)
        || f64::from(extent.xmax) < xmin
        || ymax < f64::from(extent.ymin)
        || f64::from(extent.ymax) < ymin)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::coords::WORLD_SHIFT;
    use std::collections::HashSet;

    /// A closed, positively-wound (y-down) rectangle.
    fn boxr(x0: i32, y0: i32, x1: i32, y1: i32) -> Vec<WorldXy> {
        vec![
            WorldXy::new(x0, y0),
            WorldXy::new(x1, y0),
            WorldXy::new(x1, y1),
            WorldXy::new(x0, y1),
            WorldXy::new(x0, y0),
        ]
    }

    fn cov(rings: Vec<Vec<WorldXy>>) -> Coverage {
        Coverage::from_rings(rings, vec![]).expect("a positive ring")
    }

    fn cell(name: &str, scale: u32, max_zoom: u8, coverage: Option<Coverage>) -> RegionCell {
        RegionCell {
            name: name.to_string(),
            scale,
            max_zoom,
            coverage,
        }
    }

    fn kept_names(cells: &[RegionCell], extent: Extent) -> HashSet<&str> {
        let descs = cell_descs(cells);
        let idx: Vec<usize> = (0..cells.len()).collect();
        let (kept, _) = region_authority(&descs, &idx, extent);
        kept.iter().map(|&i| cells[i].name.as_str()).collect()
    }

    const REGION: Extent = Extent::new(0, 1000, 0, 1000);

    /// A finer cell whose coverage contains the coarser one's drops it.
    #[test]
    fn a_superseded_coarse_cell_is_dropped() {
        let cells = [
            cell(
                "COARSE",
                180_000,
                12,
                Some(cov(vec![boxr(100, 100, 400, 400)])),
            ),
            cell("FINE", 22_000, 15, Some(cov(vec![boxr(0, 0, 900, 900)]))),
        ];
        assert_eq!(kept_names(&cells, REGION), HashSet::from(["FINE"]));
    }

    /// The coarse cell reaches ground the finer one does not chart, so it survives.
    #[test]
    fn a_coarse_cell_with_residual_ground_survives() {
        let cells = [
            cell("COARSE", 180_000, 12, Some(cov(vec![boxr(0, 0, 900, 900)]))),
            cell("FINE", 22_000, 15, Some(cov(vec![boxr(0, 0, 400, 400)]))),
        ];
        assert_eq!(
            kept_names(&cells, REGION),
            HashSet::from(["COARSE", "FINE"])
        );
    }

    /// The residual test is scoped to the region: over a region the finer cell wholly
    /// covers, the coarse cell is dropped even though it charts other ground elsewhere.
    #[test]
    fn residual_is_measured_inside_the_region_only() {
        let cells = [
            cell("COARSE", 180_000, 12, Some(cov(vec![boxr(0, 0, 900, 900)]))),
            cell("FINE", 22_000, 15, Some(cov(vec![boxr(0, 0, 400, 400)]))),
        ];
        assert_eq!(
            kept_names(&cells, Extent::new(50, 300, 50, 300)),
            HashSet::from(["FINE"]),
            "inside the finer cell, the coarse one adds nothing"
        );
        assert_eq!(
            kept_names(&cells, Extent::new(500, 800, 500, 800)),
            HashSet::from(["COARSE", "FINE"]),
            "beyond it FINE charts nothing — and a cell that charts nothing \
             inside the region is KEPT, never dropped: it is the tiler's own \
             answer (`TileMask::new` returns None there, so its residual test \
             says keep too), and the caller is the one that filters candidates \
             down to the cells that reach the region"
        );
    }

    /// A finer cell's declared no-data ring is not coverage: ignoring the winding rule
    /// would drop the one cell that is authoritative inside the hole.
    #[test]
    fn a_finer_cells_nodata_hole_leaves_the_coarse_cell_authoritative() {
        let holed = Coverage::from_rings(
            vec![boxr(0, 0, 900, 900)],
            vec![boxr(300, 300, 600, 600)], // "no coverage available" here
        )
        .expect("a positive ring");
        let cells = [
            cell("COARSE", 180_000, 12, Some(cov(vec![boxr(0, 0, 900, 900)]))),
            cell("FINE", 22_000, 15, Some(holed)),
        ];
        assert_eq!(
            kept_names(&cells, REGION),
            HashSet::from(["COARSE", "FINE"])
        );
        // Without the hole the coarse cell is superseded, so the assertion above is
        // about the hole.
        let cells = [
            cell("COARSE", 180_000, 12, Some(cov(vec![boxr(0, 0, 900, 900)]))),
            cell("FINE", 22_000, 15, Some(cov(vec![boxr(0, 0, 900, 900)]))),
        ];
        assert_eq!(kept_names(&cells, REGION), HashSet::from(["FINE"]));
    }

    /// World-space port of `mvt::select`'s
    /// `a_bare_extent_box_neither_silences_nor_masks_a_ring_cell`: a finer cell that
    /// only declares its extent rectangle may not silence a coarser one with a real
    /// coverage ring.
    #[test]
    fn a_bare_extent_box_does_not_silence_a_ring_cell_in_world_space() {
        // The box blankets the region: the strongest form of the over-claim.
        let boxy = cov(vec![boxr(0, 0, 1000, 1000)]);
        assert!(boxy.is_extent_box(), "the German cell's claim, exactly");
        // a real ring declaration inside it (chamfered so it is not a box)
        let mut ring = boxr(100, 100, 500, 500);
        ring.insert(1, WorldXy::new(400, 100));
        ring[2] = WorldXy::new(500, 200);
        let ring_cov = cov(vec![ring]);
        assert!(!ring_cov.is_extent_box());

        let cells = [
            cell("RING_COARSE", 180_000, 12, Some(ring_cov)),
            cell("BOX_FINE", 90_000, 13, Some(boxy)),
        ];
        assert_eq!(
            kept_names(&cells, REGION),
            HashSet::from(["RING_COARSE", "BOX_FINE"]),
            "a claim that is only a bounding box may not silence the cell \
             that declared where it actually charts"
        );
    }

    /// Box against box still masks: a producer that declares only rectangles still has a
    /// scale ladder.
    #[test]
    fn a_bare_extent_box_still_silences_another_bare_extent_box() {
        let cells = [
            cell(
                "BOX_COARSE",
                180_000,
                12,
                Some(cov(vec![boxr(100, 100, 400, 400)])),
            ),
            cell(
                "BOX_FINE",
                90_000,
                13,
                Some(cov(vec![boxr(0, 0, 900, 900)])),
            ),
        ];
        assert_eq!(kept_names(&cells, REGION), HashSet::from(["BOX_FINE"]));
    }

    /// Two cells of the same tier chart adjacent ground, so neither may silence the
    /// other, whichever way the name tiebreak sorts them.
    #[test]
    fn an_equally_detailed_peer_never_silences_another() {
        for over_name in ["A_OVERCLAIM", "Z_OVERCLAIM"] {
            let cells = [
                cell(
                    over_name,
                    180_000,
                    12,
                    Some(cov(vec![boxr(0, 0, 1000, 1000)])),
                ),
                cell(
                    "PEER",
                    180_000,
                    12,
                    Some(cov(vec![boxr(100, 100, 400, 400)])),
                ),
            ];
            assert_eq!(
                kept_names(&cells, REGION),
                HashSet::from([over_name, "PEER"]),
                "{over_name} shares a tier with PEER and cannot silence it"
            );
        }
    }

    /// A cell without coverage is kept and cannot silence anyone.
    #[test]
    fn a_coverage_none_cell_is_kept_and_silences_nobody() {
        let cells = [
            cell("COARSE", 180_000, 12, Some(cov(vec![boxr(0, 0, 900, 900)]))),
            cell("NOCOV", 22_000, 15, None),
        ];
        assert_eq!(
            kept_names(&cells, REGION),
            HashSet::from(["COARSE", "NOCOV"])
        );
    }

    /// A cell that charts nothing inside the region cannot silence one that does.
    #[test]
    fn a_finer_cell_elsewhere_silences_nothing_here() {
        let cells = [
            cell("HERE", 180_000, 12, Some(cov(vec![boxr(0, 0, 900, 900)]))),
            cell(
                "FAR",
                22_000,
                15,
                Some(cov(vec![boxr(100_000, 100_000, 200_000, 200_000)])),
            ),
        ];
        assert_eq!(kept_names(&cells, REGION), HashSet::from(["HERE", "FAR"]));
    }

    /// Coverages either side of the ±180° seam are unwrapped into their own frames; the
    /// pass still sees that they cover the same water.
    #[test]
    fn coverages_in_opposite_seam_frames_are_compared_in_one_frame() {
        let w = WORLD_SHIFT;
        let coarse = cov(vec![boxr(w - 400, 100, w - 100, 400)]);
        // the identical ground, written a whole world to the left
        let fine = cov(vec![boxr(-400 - 1, 0, -1, 500)]);
        let region = Extent::new(w - 500, w - 50, 0, 500);
        let cells = [
            cell("COARSE", 180_000, 12, Some(coarse)),
            cell("FINE", 22_000, 15, Some(fine)),
        ];
        assert_eq!(
            kept_names(&cells, region),
            HashSet::from(["FINE"]),
            "the finer cell charts the same ground, one world over"
        );
    }

    /// A degenerate or absent region proves nothing, so everything is kept.
    #[test]
    fn a_degenerate_region_keeps_everything() {
        let cells = [
            cell("COARSE", 180_000, 12, Some(cov(vec![boxr(0, 0, 900, 900)]))),
            cell("FINE", 22_000, 15, Some(cov(vec![boxr(0, 0, 900, 900)]))),
        ];
        assert_eq!(
            kept_names(&cells, Extent::invalid()),
            HashSet::from(["COARSE", "FINE"])
        );
        assert_eq!(
            kept_names(&cells, Extent::new(10, 10, 10, 10)),
            HashSet::from(["COARSE", "FINE"])
        );
    }

    /// The artifact's tier key must be the tiler's: `RegionCell` derives the same
    /// `max_zoom` as `zoom_range_for_scale`, on fixture metadata and across the scale
    /// ladder.
    #[test]
    fn the_tier_key_is_the_tilers() {
        let header = de6ostim_header();
        assert_eq!(
            RegionCell::from_meta(&header.meta, header.coverage.clone()).max_zoom,
            crate::mvt::zoom_range_for_scale(header.meta.compilation_scale).1,
        );
        for scale in [1u32, 4_000, 12_000, 22_000, 90_000, 180_000, 1_500_000] {
            let meta = CellMeta {
                name: "X".into(),
                compilation_scale: scale,
                ..CellMeta::default()
            };
            assert_eq!(
                RegionCell::from_meta(&meta, None).max_zoom,
                crate::mvt::zoom_range_for_scale(scale).1,
                "scale 1:{scale}"
            );
        }
    }

    fn de6ostim_header() -> crate::osenc::CellHeader {
        let path = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../backend/data/fnc/DE6OSTIM.S57");
        let file = std::fs::File::open(&path).expect("DE6OSTIM fixture reads");
        crate::osenc::read_header(file).expect("DE6OSTIM fixture header decodes")
    }

    /// A real cell's coverage against synthetic neighbours placed from its own extent.
    /// `DE6OSTIM.S57` declares only its extent rectangle (`Coverage::is_extent_box`).
    #[test]
    fn de6ostim_resolves_against_its_neighbours() {
        let header = de6ostim_header();
        let cov = header
            .coverage
            .clone()
            .expect("the fixture declares coverage");
        let e = cov.extent;
        assert!(e.valid);
        assert!(
            cov.is_extent_box(),
            "a freenauticalchart cell declares exactly one extent rectangle"
        );
        let real = RegionCell::from_meta(&header.meta, Some(cov));
        let mid = e.midpoint();
        let inner = Extent::new(mid.x - 100, mid.x + 100, mid.y - 100, mid.y + 100);
        let outside = Extent::new(e.xmax + 200, e.xmax + 800, e.ymin, e.ymin + 600);

        let coarse = |name: &str, coverage: Coverage| {
            RegionCell::from_meta(
                &CellMeta {
                    name: name.into(),
                    compilation_scale: real.scale.saturating_mul(10).max(1_500_000),
                    ..CellMeta::default()
                },
                Some(coverage),
            )
        };
        let blanket = vec![
            WorldXy::new(e.xmin - 1000, e.ymin - 1000),
            WorldXy::new(e.xmax + 1000, e.ymin - 1000),
            WorldXy::new(e.xmax + 1000, e.ymax + 1000),
            WorldXy::new(e.xmin - 1000, e.ymax + 1000),
        ];

        // (a) A coarser neighbour that declared real rings. The fixture is finer and
        // blankets it, but its claim is only a box, so it may not silence the neighbour.
        let mut ringed = blanket.clone();
        ringed.insert(1, WorldXy::new(e.xmax, e.ymin - 500));
        let ringed = cov_of(ringed);
        assert!(!ringed.is_extent_box());
        let cells = [coarse("RING_OVERVIEW", ringed), real.clone()];
        assert!(
            cells[0].max_zoom < cells[1].max_zoom,
            "the synthetic neighbour must be a coarser tier"
        );
        assert_eq!(
            kept_names(&cells, inner),
            HashSet::from(["RING_OVERVIEW", real.name.as_str()]),
            "the fixture's bare extent box may not delete a ring declaration"
        );

        // (b) The same neighbour declaring only its box: inside the fixture's coverage
        // it is superseded...
        let cells = [coarse("BOX_OVERVIEW", cov_of(blanket)), real.clone()];
        assert_eq!(
            kept_names(&cells, inner),
            HashSet::from([real.name.as_str()]),
            "the harbour cell is authoritative over its own water"
        );
        // ...and beyond that coverage it is authoritative again.
        assert!(
            kept_names(&cells, outside).contains("BOX_OVERVIEW"),
            "outside the fixture's coverage the overview charts the water"
        );
    }

    fn cov_of(ring: Vec<WorldXy>) -> Coverage {
        Coverage::from_rings(vec![ring], vec![]).expect("a positive ring")
    }
}
