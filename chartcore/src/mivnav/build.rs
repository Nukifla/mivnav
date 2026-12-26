// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! The build pipeline: region-wide authority, per-tile resolution choice, rasterization
//! and stitching over a whole region.
//!
//! [`super::field::choose_tile_resolution`] says how fine an extent should be, but a
//! tile's extent depends on that answer. [`build_region`] resolves this with a top-down
//! quadtree refine:
//!
//! 1. Cover the region with candidate tiles at the ladder's coarsest rung (1024 m).
//! 2. Ask `choose_tile_resolution` over each candidate's own extent. If the answer is no
//!    finer than its current rung, it is a leaf: rasterize it.
//! 3. Otherwise split it into `(ratio)²` children at the next finer rung (`ratio` is 2,
//!    except 4 for the 256→1024 m step) and recurse.
//!
//! A child is never merged back into something coarser, even when only its sibling
//! needed the refinement; that costs at most one unneeded step at the border of a
//! detailed region.
//!
//! Constraint geometry dominates the cost, so it is reused in ways that never change the
//! output, all keyed on the ordered `kept` cell set: candidates run in parallel and
//! [`finish`] sorts them, each cell is decoded once ([`constraints::build_one_cell`]), a
//! child with its parent's `kept` set reuses the parent's constraints, and
//! [`memoed_combine`] shares the unions between all other nodes.
//!
//! [`super::field::TRIGGER_TOPOLOGY_BOTTLENECK`] is not evaluated here; this module
//! refines on [`TRIGGERS_IMPLEMENTED`] only.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use rayon::prelude::*;

use crate::coords::Extent;
use crate::model::Cell;
use crate::routing::artifact::constraints;
use crate::routing::artifact::ladder::RESOLUTION_LADDER_M;
use crate::routing::artifact::{CatzocMode, ConstraintParams};

use super::authority::{cell_descs, region_authority, RegionCell};
use super::field::{
    choose_tile_resolution_with, rasterize_tile_with, RegionLattice, TileEntry, TileRaster,
    TileReport, TILE_CELLS, TILE_FLAG_VECTOR_REQUIRED, TRIGGER_INHERITED_FROM_SPLIT,
};
use super::stitch::{compute_stitch, StitchRun};
use crate::coverage::Coverage;
use crate::mvt::select::CellDesc;

/// Coarse build-phase progress, for a caller that wants to show what the build is doing.
///
/// Called a few dozen times per build (between refine passes, per band, around the file
/// write), never per tile, so an implementation may take a lock or the Python GIL.
/// `total == 0` means the size is unknown. A `note` is a one-line log message that only
/// some calls carry. It must not panic or block for long.
pub trait BuildProgress: Sync {
    fn report(&self, phase: &str, done: u64, total: u64, note: Option<&str>);
}

/// Fire `p.report(...)` if a progress sink is present. `note` is a closure so its
/// `format!` never runs without one.
fn progress(
    p: Option<&dyn BuildProgress>,
    phase: &str,
    done: u64,
    total: u64,
    note: impl FnOnce() -> Option<String>,
) {
    if let Some(p) = p {
        p.report(phase, done, total, note().as_deref());
    }
}

/// The ladder's own coarsest rung — every [`build_region`] run starts
/// candidates here. See [`super::field::OPEN_WATER_CELL_M`], which is
/// this same rung's metre value.
const COARSEST_RUNG: u8 = (RESOLUTION_LADDER_M.len() - 1) as u8;

/// Everything [`build_region`] produces: the finished tile index, the
/// concatenated SoA payload columns (indexed by each tile's own
/// `payload_offset`), and the boundary-stitch table over the finished
/// tiles.
#[derive(Debug, Clone, Default)]
pub struct BuiltRegion {
    /// Sorted `(origin_y, origin_x)`, the on-disk order of
    /// [`super::field::encode_tile_index`] — `StitchRun::tile`/`neighbour_tile` and
    /// every `payload_offset` are positions into this order.
    pub tiles: Vec<TileEntry>,
    pub depth_min: Vec<u16>,
    pub depth_max: Vec<u16>,
    pub flags: Vec<u8>,
    pub stitch: Vec<StitchRun>,
    pub report: BuildReport,
}

/// The numbers a build should print, not just the bytes it writes.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct BuildReport {
    pub tile_count: u32,
    pub vector_required_tiles: u32,
    pub total_cells: u64,
    pub blocked_cells: u64,
    pub no_coverage_cells: u64,
    pub charted_depth_cells: u64,
    /// Tiles at each rung, indexed by rung (`[0]` is 2 m, `[8]` is 1024 m). Every tile
    /// has the same cell count ([`TILE_CELLS`]).
    pub tiles_per_rung: [u32; RESOLUTION_LADDER_M.len()],
}

/// Build a region's spatial field (authority, resolution, rasterization, stitching) over
/// every chart cell in `cells` that reaches `region_extent`. Overlapping charts are
/// fine: authority is resolved per candidate tile.
///
/// `catzoc_mode` is a survey-confidence policy fixed for the whole artifact. The other
/// [`ConstraintParams`] fields belong to a vessel or a query, and the build must not
/// depend on them, so this takes a bare `CatzocMode` and builds neutral params itself.
pub fn build_region(cells: &[Cell], region_extent: Extent, catzoc_mode: CatzocMode) -> BuiltRegion {
    build_region_impl(cells, region_extent, catzoc_mode, true, None)
}

/// [`build_region`] with constraint reuse forced off, so a test can prove the reuse path
/// is byte-identical (`a_reused_constraint_set_is_byte_identical_to_a_rebuilt_one`).
#[cfg(test)]
pub(crate) fn build_region_no_reuse(
    cells: &[Cell],
    region_extent: Extent,
    catzoc_mode: CatzocMode,
) -> BuiltRegion {
    build_region_impl(cells, region_extent, catzoc_mode, false, None)
}

pub(super) fn build_region_impl(
    cells: &[Cell],
    region_extent: Extent,
    catzoc_mode: CatzocMode,
    reuse_constraints: bool,
    prog: Option<&dyn BuildProgress>,
) -> BuiltRegion {
    let refs: Vec<&Cell> = cells.iter().collect();
    let mut built: Vec<(TileEntry, TileRaster)> = Vec::new();
    refine_region(
        &refs,
        region_extent,
        catzoc_mode,
        reuse_constraints,
        prog,
        64,
        &|tile, raster| (tile, raster),
        &mut |leaf| {
            built.push(leaf);
            Ok(())
        },
    )
    .expect("an in-memory leaf sink never fails");
    finish(built)
}

/// The quadtree refine itself, handing each finished leaf through `prepare` (on the
/// worker that built it) to `sink` (on the calling thread). [`build_region_impl`]
/// collects them all; the bounded build ([`super::bounded`]) spills each raster as it
/// arrives, so at most `in_flight` prepared leaves (plus one per busy worker) are
/// resident.
///
/// Leaves arrive in no fixed order; every consumer sorts them. Must not be called from
/// inside a `rayon` pool: this thread blocks on the channel while the pool fills it.
#[allow(clippy::too_many_arguments)]
pub(super) fn refine_region<T: Send>(
    cells: &[&Cell],
    region_extent: Extent,
    catzoc_mode: CatzocMode,
    reuse_constraints: bool,
    prog: Option<&dyn BuildProgress>,
    in_flight: usize,
    prepare: &(dyn Fn(TileEntry, TileRaster) -> T + Sync),
    sink: &mut dyn FnMut(T) -> std::io::Result<()>,
) -> std::io::Result<()> {
    let in_flight = in_flight.max(1);
    let params = ConstraintParams {
        required_depth_m: 0.0,
        // The build stores raw depth, not a draft verdict, so the query-time soft-depth
        // tiers are off.
        avoid_depth_m: 0.0,
        soft_prefer_depth_m: 0.0,
        required_air_draft_m: 0.0,
        lateral_margin_m: 0.0,
        catzoc_mode,
        allow_restricted_entry: false,
        // The build never reads `charted_depth`, and unioning every DEPARE a second time
        // is expensive. Only the fine search sets this.
        build_charted_depth: false,
        split_depth_band: false,
    };
    let params = &params;

    let lattice = RegionLattice::for_region(region_extent);
    let region_cells: Vec<RegionCell> = cells.iter().map(|c| RegionCell::from_cell(c)).collect();
    let descs = cell_descs(&region_cells);
    let all_idx: Vec<usize> = (0..cells.len()).collect();

    // Decode + per-feature buffer each cell's constraint geometry once, ring-clipped
    // against every finer overlapping cell's coverage (the fine search's
    // partial-authority rule, applied set-wide). A tile's constraints are then
    // `constraints::combine` over just the cells its own authority resolution kept, and
    // neither the decode nor the clip ever repeats.
    let cell_constraints = constraints::build_cells_ring_clipped(cells, params);

    // Level-synchronous breadth-first refine, one ladder rung per pass. Every candidate
    // depends only on its own extent and inherited cell scope, so a frontier runs in
    // parallel, and `finish` sorts the leaves so the output does not depend on order.
    //
    // Each candidate carries its parent's `kept` cell set and constraints.
    // `constraints::build` is a pure function of its cells, so a child with the same
    // `kept` reuses them. The build-wide memo keyed on the ordered `kept` set does the
    // same for all other repeats. A racing double compute is harmless: the results are
    // identical.
    let combine_memo: CombineMemo = Mutex::new(MemoMap::default());
    let mut frontier: Vec<(TileEntry, Option<Arc<Inherited>>)> =
        root_tiles(&lattice, region_extent)
            .into_iter()
            .map(|t| (t, None))
            .collect();
    let mut finished = 0usize;

    // One pass per ladder rung, coarsest first — a bounded, always-forward
    // denominator for the progress bar (`pass` never exceeds the ladder
    // length; a shallow region just finishes several passes early).
    let max_passes = RESOLUTION_LADDER_M.len() as u64;
    let mut pass = 0u64;
    while !frontier.is_empty() {
        progress(
            prog,
            "refining tiles",
            pass.min(max_passes),
            max_passes,
            || {
                Some(format!(
                    "refine pass {pass}: {} candidate tile(s), {} finished",
                    frontier.len(),
                    finished
                ))
            },
        );
        // The candidates fan out over `rayon` from a scoped thread; each
        // finished leaf goes through `prepare` on its worker and then a
        // `sync_channel` of `in_flight` slots to `sink` on this thread. A
        // full channel blocks the workers, which is what bounds how many
        // leaves exist at once — without a barrier per slice, so a slow
        // candidate never idles the rest of the pool.
        let (tx, rx) = std::sync::mpsc::sync_channel::<T>(in_flight);
        let mut sink_err: Option<std::io::Error> = None;
        let mut splits: Vec<(usize, Vec<Candidate>)> = std::thread::scope(|s| {
            let frontier = &frontier;
            let worker = s.spawn(|| {
                frontier
                    .par_iter()
                    .enumerate()
                    .map_with(tx, |tx, (i, (candidate, inherited))| {
                        match refine_candidate(
                            candidate,
                            inherited.as_deref(),
                            cells,
                            &descs,
                            &lattice,
                            &all_idx,
                            &cell_constraints,
                            &combine_memo,
                            reuse_constraints,
                        ) {
                            TileOutcome::Leaf(leaf, raster) => {
                                // A closed channel means the sink
                                // failed; the build is already lost.
                                let _ = tx.send(prepare(leaf, raster));
                                None
                            }
                            TileOutcome::Split(children) => Some((i, children)),
                        }
                    })
                    .flatten()
                    .collect::<Vec<_>>()
            });
            for leaf in rx.iter() {
                finished += 1;
                if sink_err.is_none() {
                    if let Err(e) = sink(leaf) {
                        sink_err = Some(e);
                    }
                }
            }
            match worker.join() {
                Ok(v) => v,
                Err(panic) => std::panic::resume_unwind(panic),
            }
        });
        if let Some(e) = sink_err {
            return Err(e);
        }
        splits.sort_unstable_by_key(|(i, _)| *i);
        let next: Vec<(TileEntry, Option<Arc<Inherited>>)> =
            splits.into_iter().flat_map(|(_, c)| c).collect();
        frontier = next;
        pass += 1;
        combine_memo.lock().unwrap().next_pass(pass);
    }

    progress(prog, "refining tiles", max_passes, max_passes, || {
        Some(format!("{finished} leaf tiles rasterized"))
    });
    Ok(())
}

/// A frontier candidate and what it inherits from its parent.
type Candidate = (TileEntry, Option<Arc<Inherited>>);

/// What a quadtree candidate inherits from its parent: the parent's own
/// candidate cell set (`scope_idx`, the search space for this child's
/// extent-intersection filter), the parent's authority-resolved `kept`
/// set, and the `ArtifactConstraints` built from it. Shared by all four
/// children of a split via `Arc`.
struct Inherited {
    scope_idx: Vec<usize>,
    kept: Vec<usize>,
    constraints: Arc<constraints::ArtifactConstraints>,
}

/// One frontier candidate's fate: either a finished leaf, or the child
/// candidates it splits into (each carrying this node's own
/// [`Inherited`]).
enum TileOutcome {
    Leaf(TileEntry, TileRaster),
    Split(Vec<(TileEntry, Option<Arc<Inherited>>)>),
}

/// Build-wide `constraints::combine` memo, keyed on the ordered `kept` cell-index set,
/// forgetting unions unused for more than [`MEMO_KEEP_PASSES`] refine passes.
type CombineMemo = Mutex<MemoMap>;

/// The memo's map: each union plus the refine pass that last used it.
#[derive(Default)]
struct MemoMap {
    map: HashMap<Vec<usize>, (Arc<constraints::ArtifactConstraints>, u64)>,
    pass: u64,
}

impl MemoMap {
    /// Start refine pass `pass`, forgetting every union no node used in
    /// this pass or the [`MEMO_KEEP_PASSES`] before it.
    fn next_pass(&mut self, pass: u64) {
        self.pass = pass;
        self.map
            .retain(|_, (_, used)| *used + MEMO_KEEP_PASSES >= pass);
    }
}

/// How many refine passes a memoised union is kept after its last use. Nearly every
/// reuse is a sibling or cousin in the same or next pass: one pass keeps the memo small
/// and costs ~1 s of a 43 s refine, while zero costs 11 s.
const MEMO_KEEP_PASSES: u64 = 1;

/// `constraints::combine` over `kept`'s per-cell precompute, memoised in `memo`. The
/// lock is held only for the lookup and the insert, never across `combine`, so threads
/// can compute in parallel.
fn memoed_combine(
    memo: &CombineMemo,
    kept: &[usize],
    cell_constraints: &[constraints::CellConstraints],
) -> Arc<constraints::ArtifactConstraints> {
    let hit = {
        let mut m = memo.lock().unwrap();
        let pass = m.pass;
        m.map.get_mut(kept).map(|(c, used)| {
            *used = pass;
            Arc::clone(c)
        })
    };
    if let Some(hit) = hit {
        return hit;
    }
    let built = Arc::new(constraints::combine(
        kept.iter().map(|&i| &cell_constraints[i]),
    ));
    let mut m = memo.lock().unwrap();
    let pass = m.pass;
    // A racing thread may have inserted first; keep whichever landed, so every node
    // shares one `Arc`.
    Arc::clone(&m.map.entry(kept.to_vec()).or_insert((built, pass)).0)
}

/// The per-candidate work of [`build_region`]'s refine — a pure function
/// of the candidate, its inherited context, and the immutable region
/// inputs, so a whole frontier of these runs in parallel.
#[allow(clippy::too_many_arguments)]
fn refine_candidate(
    candidate: &TileEntry,
    inherited: Option<&Inherited>,
    cells: &[&Cell],
    descs: &[CellDesc<'_, Coverage>],
    lattice: &RegionLattice,
    all_idx: &[usize],
    cell_constraints: &[constraints::CellConstraints],
    combine_memo: &CombineMemo,
    reuse_constraints: bool,
) -> TileOutcome {
    let extent = candidate.extent();
    // Every cell that reaches this extent also reached the parent's, so scanning the
    // parent's candidate set is exact. A root has no parent and scans everything.
    let scope: &[usize] = inherited.map_or(all_idx, |i| &i.scope_idx);
    let candidate_idx: Vec<usize> = scope
        .iter()
        .copied()
        .filter(|&i| cells[i].extent.intersects(&extent))
        .collect();
    let (kept, _redundant) = region_authority(descs, &candidate_idx, extent);
    let kept_cells: Vec<&Cell> = kept.iter().map(|&i| cells[i]).collect();

    // Ways to get this node's constraints, cheapest first:
    // 1. the parent's, when this node resolved to the same cells;
    // 2. the `combine_memo`;
    // 3. `combine` over the per-cell precompute, stored in the memo;
    // 4. the reference path (`!reuse_constraints`), a fresh `combine` for every node, so
    //    a test can prove the others identical.
    let constraints: Arc<constraints::ArtifactConstraints> = if !reuse_constraints {
        Arc::new(constraints::combine(
            kept.iter().map(|&i| &cell_constraints[i]),
        ))
    } else if let Some(p) = inherited.filter(|p| p.kept == kept) {
        Arc::clone(&p.constraints)
    } else {
        memoed_combine(combine_memo, &kept, cell_constraints)
    };
    let resolution = choose_tile_resolution_with(&kept_cells, extent, &constraints);

    if candidate.rung == 0 || resolution.rung >= candidate.rung {
        let raster = rasterize_tile_with(candidate, &kept_cells, &constraints);
        let mut leaf = *candidate;
        leaf.triggers = resolution.triggers;
        if resolution.triggers == 0 && candidate.rung < COARSEST_RUNG {
            // Nothing in this leaf asked for a finer grid; it is only finer than
            // COARSEST_RUNG because a sibling in the same split needed it. Record that,
            // so the tile's rung stays explained.
            leaf.triggers |= TRIGGER_INHERITED_FROM_SPLIT;
        }
        leaf.tile_flags = if raster.report.vector_required {
            TILE_FLAG_VECTOR_REQUIRED
        } else {
            0
        };
        TileOutcome::Leaf(leaf, raster)
    } else {
        // Every child of this split inherits this node's own resolved
        // context: its candidate set (the child's scan space), its
        // `kept`, and its constraints (reused directly when the child
        // resolves the same cells).
        let child_ctx = Arc::new(Inherited {
            scope_idx: candidate_idx,
            kept,
            constraints,
        });
        TileOutcome::Split(
            quadtree_children(lattice, candidate)
                .into_iter()
                .map(|child| (child, Some(Arc::clone(&child_ctx))))
                .collect(),
        )
    }
}

/// Sort the built leaves into the on-disk order, assign `payload_offset`
/// in that order, concatenate the SoA columns, compute the stitch table
/// over the finished positions, and roll up [`BuildReport`].
fn finish(mut built: Vec<(TileEntry, TileRaster)>) -> BuiltRegion {
    built.sort_by_key(|(t, _)| (t.origin_y, t.origin_x));

    let mut tiles = Vec::with_capacity(built.len());
    let mut depth_min = Vec::new();
    let mut depth_max = Vec::new();
    let mut flags = Vec::new();
    let mut report = BuildReport {
        tile_count: built.len() as u32,
        ..BuildReport::default()
    };

    for (mut tile, raster) in built {
        tile.payload_offset = depth_min.len() as u64;
        depth_min.extend_from_slice(&raster.depth_min);
        depth_max.extend_from_slice(&raster.depth_max);
        flags.extend_from_slice(&raster.flags);
        accumulate(&mut report, &tile, &raster.report);
        tiles.push(tile);
    }

    let stitch = compute_stitch(&tiles);
    BuiltRegion {
        tiles,
        depth_min,
        depth_max,
        flags,
        stitch,
        report,
    }
}

pub(super) fn accumulate(report: &mut BuildReport, tile: &TileEntry, tr: &TileReport) {
    if tr.vector_required {
        report.vector_required_tiles += 1;
    }
    report.total_cells += tile.cell_count() as u64;
    report.blocked_cells += u64::from(tr.blocked_cells);
    report.no_coverage_cells += u64::from(tr.no_coverage_cells);
    report.charted_depth_cells += u64::from(tr.charted_depth_cells);
    if let Some(slot) = report.tiles_per_rung.get_mut(tile.rung as usize) {
        *slot += 1;
    }
}

/// Cover `region_extent` with candidate tiles at [`COARSEST_RUNG`], anchored to
/// `lattice`'s own grid, so overlapping build regions produce identical root tiles where
/// they overlap.
fn root_tiles(lattice: &RegionLattice, region_extent: Extent) -> Vec<TileEntry> {
    let tw = lattice.tile_world(COARSEST_RUNG);
    if tw <= 0 || !region_extent.valid {
        return Vec::new();
    }
    let cw = lattice.cell_world(COARSEST_RUNG);
    let cells = TILE_CELLS as u16;

    let first_ox = i64::from(region_extent.xmin).div_euclid(tw) * tw;
    let first_oy = i64::from(region_extent.ymin).div_euclid(tw) * tw;

    let mut out = Vec::new();
    let mut oy = first_oy;
    while oy < i64::from(region_extent.ymax) {
        let mut ox = first_ox;
        while ox < i64::from(region_extent.xmax) {
            out.push(TileEntry {
                origin_x: ox as i32,
                origin_y: oy as i32,
                cell_world: cw,
                rung: COARSEST_RUNG,
                tile_flags: 0,
                cols: cells,
                rows: cells,
                triggers: 0,
                payload_offset: 0,
            });
            ox += tw;
        }
        oy += tw;
    }
    out
}

/// Split `parent` into the `(ratio)²` children one ladder step finer. `ratio` comes from
/// the cell sizes, never from a rung-index difference (see
/// [`super::field::RegionLattice`]).
fn quadtree_children(lattice: &RegionLattice, parent: &TileEntry) -> Vec<TileEntry> {
    debug_assert!(parent.rung > 0);
    let child_rung = parent.rung - 1;
    let child_tw = lattice.tile_world(child_rung);
    let parent_tw = lattice.tile_world(parent.rung);
    if child_tw <= 0 {
        return Vec::new();
    }
    let ratio = (parent_tw / child_tw).max(1);
    let cw = lattice.cell_world(child_rung);
    let cells = TILE_CELLS as u16;

    let mut out = Vec::with_capacity((ratio * ratio) as usize);
    for j in 0..ratio {
        for i in 0..ratio {
            out.push(TileEntry {
                origin_x: parent.origin_x + (i * child_tw) as i32,
                origin_y: parent.origin_y + (j * child_tw) as i32,
                cell_world: cw,
                rung: child_rung,
                tile_flags: 0,
                cols: cells,
                rows: cells,
                triggers: 0,
                payload_offset: 0,
            });
        }
    }
    out
}

/// Byte-serialize a `u16` SoA column, little-endian — the raw
/// [`super::format::SectionKind::DepthMin`]/`DepthMax` payload shape.
pub fn encode_u16_column(values: &[u16]) -> Vec<u8> {
    let mut out = Vec::with_capacity(values.len() * 2);
    for &v in values {
        out.extend_from_slice(&v.to_le_bytes());
    }
    out
}

/// Parse a `u16` SoA column back out of a section payload, [`encode_u16_column`]'s
/// inverse.
///
/// `expected` is the number of values the tile index says this column holds, and is
/// checked exactly. The columns share a flat index, so a column one value short would
/// silently return the next tile's depths.
pub fn decode_u16_column(bytes: &[u8], expected: usize) -> Option<Vec<u16>> {
    if bytes.len() != expected.checked_mul(2)? {
        return None;
    }
    Some(
        bytes
            .chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::coords::lat_lon_to_world;
    use crate::model::{AttrValue, CellMeta, Feature, Geometry, Polygon};
    use crate::routing::artifact::CatzocMode;
    use std::collections::BTreeMap;

    const LAT: f64 = 54.0;
    const LON: f64 = 11.0;

    fn square(lat: f64, lon: f64, half_side_m: f64) -> Vec<crate::coords::WorldXy> {
        let dlat = half_side_m / 111_320.0;
        let dlon = half_side_m / (111_320.0 * lat.to_radians().cos());
        vec![
            lat_lon_to_world(lat - dlat, lon - dlon),
            lat_lon_to_world(lat - dlat, lon + dlon),
            lat_lon_to_world(lat + dlat, lon + dlon),
            lat_lon_to_world(lat + dlat, lon - dlon),
        ]
    }

    fn feature(class: &str, attrs: &[(&str, AttrValue)], geom: Geometry) -> Feature {
        let mut map = BTreeMap::new();
        for (k, v) in attrs {
            map.insert((*k).to_string(), v.clone());
        }
        Feature::new(1, class.into(), map, Some(geom))
    }

    fn area(class: &str, lat: f64, lon: f64, half: f64, attrs: &[(&str, AttrValue)]) -> Feature {
        feature(
            class,
            attrs,
            Geometry::Areas(vec![Polygon {
                outer: square(lat, lon, half),
                holes: vec![],
            }]),
        )
    }

    fn cell_of(features: Vec<Feature>, scale: u32) -> Cell {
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

    fn small_region_extent() -> Extent {
        Extent::new(
            lat_lon_to_world(LAT, LON - 0.01).x,
            lat_lon_to_world(LAT, LON + 0.01).x,
            lat_lon_to_world(LAT + 0.01, LON).y,
            lat_lon_to_world(LAT - 0.01, LON).y,
        )
    }

    #[test]
    fn a_reused_constraint_set_is_byte_identical_to_a_rebuilt_one() {
        // Reuse must never change the output. Two cells far apart in a large region: the
        // empty ground between them makes every split inherit an unchanged (empty)
        // `kept`, and the ground around each cell exercises the same-single-cell reuse.
        let far_lat = LAT + 1.5;
        let far_lon = LON + 2.0;
        let harbour = |lat: f64, lon: f64| {
            cell_of(
                vec![
                    area("M_COVR", lat, lon, 900.0, &[("CATCOV", AttrValue::Int(1))]),
                    feature(
                        "SLCONS",
                        &[("CATSLC", AttrValue::Int(1))],
                        Geometry::Lines(vec![vec![
                            lat_lon_to_world(lat, lon - 0.001),
                            lat_lon_to_world(lat, lon + 0.001),
                        ]]),
                    ),
                    feature(
                        "UWTROC",
                        &[],
                        Geometry::Point(lat_lon_to_world(lat + 0.0008, lon)),
                    ),
                ],
                4_000,
            )
        };
        let cells = [harbour(LAT, LON), harbour(far_lat, far_lon)];
        let region = Extent::new(
            lat_lon_to_world(LAT, LON - 0.05).x,
            lat_lon_to_world(far_lat, far_lon + 0.05).x,
            lat_lon_to_world(far_lat + 0.05, far_lon).y,
            lat_lon_to_world(LAT - 0.05, LON).y,
        );

        for mode in [CatzocMode::Off, CatzocMode::Full] {
            let reused = build_region(&cells, region, mode);
            let rebuilt = build_region_no_reuse(&cells, region, mode);
            assert_eq!(reused.tiles, rebuilt.tiles, "{mode:?}: tiles differ");
            assert_eq!(reused.depth_min, rebuilt.depth_min, "{mode:?}: depth_min");
            assert_eq!(reused.depth_max, rebuilt.depth_max, "{mode:?}: depth_max");
            assert_eq!(reused.flags, rebuilt.flags, "{mode:?}: flags");
            assert_eq!(reused.stitch, rebuilt.stitch, "{mode:?}: stitch");
            assert_eq!(reused.report, rebuilt.report, "{mode:?}: report");
            // It must have refined, otherwise there was nothing to reuse.
            assert!(
                reused.tiles.len() > 4,
                "{mode:?}: region did not refine, test proves nothing"
            );
        }
    }

    #[test]
    fn the_build_wide_combine_memo_is_byte_identical_to_a_full_rebuild() {
        // The parent→child path only catches a node identical to its own parent; the
        // memo also catches siblings and cousins. Two large overlapping cells of
        // different scale, each with its own hazard, so the two-element `kept` recurs
        // across the tree, compared against `build_region_no_reuse`.
        let coarse = cell_of(
            vec![
                area(
                    "M_COVR",
                    LAT,
                    LON,
                    4_000.0,
                    &[("CATCOV", AttrValue::Int(1))],
                ),
                feature(
                    "SLCONS",
                    &[("CATSLC", AttrValue::Int(1))],
                    Geometry::Lines(vec![vec![
                        lat_lon_to_world(LAT + 0.01, LON - 0.02),
                        lat_lon_to_world(LAT + 0.01, LON + 0.02),
                    ]]),
                ),
            ],
            22_000,
        );
        let fine = cell_of(
            vec![
                area(
                    "M_COVR",
                    LAT,
                    LON,
                    4_000.0,
                    &[("CATCOV", AttrValue::Int(1))],
                ),
                feature(
                    "UWTROC",
                    &[],
                    Geometry::Point(lat_lon_to_world(LAT - 0.01, LON + 0.005)),
                ),
            ],
            4_000,
        );
        let cells = [coarse, fine];
        let region = Extent::new(
            lat_lon_to_world(LAT, LON - 0.06).x,
            lat_lon_to_world(LAT, LON + 0.06).x,
            lat_lon_to_world(LAT + 0.06, LON).y,
            lat_lon_to_world(LAT - 0.06, LON).y,
        );

        for mode in [CatzocMode::Off, CatzocMode::Full] {
            let memoed = build_region(&cells, region, mode);
            let rebuilt = build_region_no_reuse(&cells, region, mode);
            assert_eq!(memoed.tiles, rebuilt.tiles, "{mode:?}: tiles");
            assert_eq!(memoed.depth_min, rebuilt.depth_min, "{mode:?}: depth_min");
            assert_eq!(memoed.depth_max, rebuilt.depth_max, "{mode:?}: depth_max");
            assert_eq!(memoed.flags, rebuilt.flags, "{mode:?}: flags");
            assert_eq!(memoed.stitch, rebuilt.stitch, "{mode:?}: stitch");
            assert_eq!(memoed.report, rebuilt.report, "{mode:?}: report");
            assert!(
                memoed.tiles.len() > 4,
                "{mode:?}: region did not refine, test proves nothing"
            );
        }
    }

    #[test]
    fn an_empty_region_is_one_coarse_leaf_all_no_coverage() {
        let extent = small_region_extent();
        let built = build_region(&[], extent, CatzocMode::Off);
        assert_eq!(built.tiles.len(), 1);
        assert_eq!(built.tiles[0].rung, COARSEST_RUNG);
        assert!(built
            .depth_min
            .iter()
            .all(|&d| d == super::super::format::DEPTH_NO_COVERAGE));
        assert_eq!(built.report.tile_count, 1);
        assert_eq!(built.report.charted_depth_cells, 0);
    }

    #[test]
    fn a_harbour_amid_open_water_refines_locally_and_stitches_to_its_neighbours() {
        let extent = small_region_extent();
        let mid = extent.midpoint();
        let (lat, lon) = (
            crate::coords::worldy_to_lat(mid.y),
            crate::coords::worldx_to_lon(mid.x),
        );
        // A small breakwater near the centre, with open water around it.
        let c = cell_of(
            vec![
                area("M_COVR", lat, lon, 800.0, &[("CATCOV", AttrValue::Int(1))]),
                feature(
                    "SLCONS",
                    &[("CATSLC", AttrValue::Int(1))],
                    Geometry::Lines(vec![vec![
                        lat_lon_to_world(lat, lon - 0.001),
                        lat_lon_to_world(lat, lon + 0.001),
                    ]]),
                ),
            ],
            4_000,
        );
        let built = build_region(&[c], extent, CatzocMode::Off);

        // More than one tile: the region did not stay uniformly coarse.
        assert!(built.tiles.len() > 1, "must have refined somewhere");
        // At least one tile is fine enough to see the breakwater at all.
        assert!(built.tiles.iter().any(|t| t.rung < COARSEST_RUNG));
        // Refinement was local: some tiles end up strictly coarser than others. (The
        // whole region sits inside one ~262 km root tile, so no child lands back at
        // COARSEST_RUNG; variety is what matters.)
        let min_rung = built.tiles.iter().map(|t| t.rung).min().unwrap();
        let max_rung = built.tiles.iter().map(|t| t.rung).max().unwrap();
        assert!(
            max_rung > min_rung,
            "refinement must be local: got a uniform rung {min_rung} everywhere"
        );
        // At least one fine tile only refined because a sibling did, and that is
        // recorded.
        assert!(
            built
                .tiles
                .iter()
                .any(|t| t.rung < COARSEST_RUNG && t.triggers == TRIGGER_INHERITED_FROM_SPLIT),
            "at least one sibling of the refined tile must be inherited-only"
        );
        // Every SoA column is exactly as long as the tiles' own cell
        // counts sum to, and payload_offset is a valid, non-overlapping
        // partition of it.
        let total: usize = built.tiles.iter().map(|t| t.cell_count()).sum();
        assert_eq!(built.depth_min.len(), total);
        assert_eq!(built.depth_max.len(), total);
        assert_eq!(built.flags.len(), total);
        let mut offsets: Vec<u64> = built.tiles.iter().map(|t| t.payload_offset).collect();
        offsets.sort_unstable();
        offsets.dedup();
        assert_eq!(offsets.len(), built.tiles.len(), "offsets must be unique");

        // The tile index is in the documented (origin_y, origin_x) order.
        let mut prev: Option<(i32, i32)> = None;
        for t in &built.tiles {
            let key = (t.origin_y, t.origin_x);
            if let Some(p) = prev {
                assert!(p <= key, "tiles must be sorted (origin_y, origin_x)");
            }
            prev = Some(key);
        }

        // Stitching found real contacts: with more than one tile, at
        // least the coarse/fine seam around the refined area must
        // produce runs.
        assert!(!built.stitch.is_empty());
        for run in &built.stitch {
            assert_ne!(run.tile, run.neighbour_tile);
            assert!((run.tile as usize) < built.tiles.len());
            assert!((run.neighbour_tile as usize) < built.tiles.len());
        }

        assert!(
            built.report.vector_required_tiles >= 1,
            "a bare SLCONS line must be thin"
        );
    }

    #[test]
    fn a_shallow_depare_never_hard_blocks_regardless_of_any_vessels_draft() {
        // The artifact stores physical facts, never a vessel's threshold: a charted 1 m
        // DEPARE must not show up as FLAG_HARD_HAZARD, only as a depth value for the
        // query layer.
        let extent = small_region_extent();
        let mid = extent.midpoint();
        let (lat, lon) = (
            crate::coords::worldy_to_lat(mid.y),
            crate::coords::worldx_to_lon(mid.x),
        );
        let c = cell_of(
            vec![
                area("M_COVR", lat, lon, 800.0, &[("CATCOV", AttrValue::Int(1))]),
                area(
                    "DEPARE",
                    lat,
                    lon,
                    300.0,
                    &[
                        ("drval1", AttrValue::Float(1.0)),
                        ("drval2", AttrValue::Float(1.0)),
                    ],
                ),
            ],
            4_000,
        );
        let built = build_region(&[c], extent, CatzocMode::Off);

        assert!(
            built.report.charted_depth_cells > 0,
            "the DEPARE must be charted"
        );
        assert!(
            built
                .depth_min
                .iter()
                .any(|&d| d != super::super::format::DEPTH_NO_COVERAGE && d < 20),
            "a real ~1 m depth value must be stored"
        );
        // Land/hard-hazard classes still block as normal — this is
        // specifically about a depth gate, not every hazard.
        assert_eq!(
            built.report.blocked_cells, 0,
            "a bare shallow DEPARE must not hard-block at build time"
        );
    }

    #[test]
    fn an_overview_cells_land_does_not_block_water_a_finer_cell_charts() {
        // A 1:180000 overview draws a sound as LNDARE while the 1:22000 cells chart it
        // as 6–10 m water. The finer cell covers only part of the region, so the
        // overview stays authoritative for the tile, but must not stamp its land over
        // the finer cell's water.
        let extent = small_region_extent();
        let mid = extent.midpoint();
        let (lat, lon) = (
            crate::coords::worldy_to_lat(mid.y),
            crate::coords::worldx_to_lon(mid.x),
        );
        let overview = cell_of(
            vec![
                area("M_COVR", lat, lon, 1500.0, &[("CATCOV", AttrValue::Int(1))]),
                area("LNDARE", lat, lon, 1400.0, &[]),
            ],
            180_000,
        );
        let harbour = cell_of(
            vec![
                area("M_COVR", lat, lon, 300.0, &[("CATCOV", AttrValue::Int(1))]),
                area(
                    "DEPARE",
                    lat,
                    lon,
                    300.0,
                    &[
                        ("drval1", AttrValue::Float(6.0)),
                        ("drval2", AttrValue::Float(10.0)),
                    ],
                ),
            ],
            22_000,
        );
        let built = build_region(&[overview, harbour], extent, CatzocMode::Off);
        let flags_at = |lat: f64, lon: f64| {
            let s = super::super::query::snap_point(&built, lat_lon_to_world(lat, lon)).unwrap();
            built.flags[s.global_index]
        };
        use super::super::format::{FLAG_HARD_HAZARD, FLAG_LAND};
        let blocking = FLAG_LAND | FLAG_HARD_HAZARD;
        assert_eq!(
            flags_at(lat, lon) & blocking,
            0,
            "the finer cell's charted water must not carry the overview's land"
        );
        let land_lat = lat + 1000.0 / 111_320.0;
        assert_eq!(
            flags_at(land_lat, lon) & blocking,
            blocking,
            "outside the finer cell the overview's land still blocks"
        );
    }

    #[test]
    fn build_is_deterministic() {
        let extent = small_region_extent();
        let mid = extent.midpoint();
        let (lat, lon) = (
            crate::coords::worldy_to_lat(mid.y),
            crate::coords::worldx_to_lon(mid.x),
        );
        let c = cell_of(
            vec![
                area("M_COVR", lat, lon, 800.0, &[("CATCOV", AttrValue::Int(1))]),
                area("LNDARE", lat, lon, 200.0, &[]),
            ],
            4_000,
        );
        let first = build_region(std::slice::from_ref(&c), extent, CatzocMode::Off);
        for _ in 0..2 {
            let again = build_region(std::slice::from_ref(&c), extent, CatzocMode::Off);
            assert_eq!(again.tiles, first.tiles);
            assert_eq!(again.depth_min, first.depth_min);
            assert_eq!(again.depth_max, first.depth_max);
            assert_eq!(again.flags, first.flags);
            assert_eq!(again.stitch, first.stitch);
        }
    }

    #[test]
    fn a_region_bigger_than_one_coarse_tile_gets_several_roots() {
        // COARSEST_RUNG's own tile is huge (1024 m * 256 cells ~ 262 km);
        // force multiple roots with a region several tiles wide instead.
        let l = RegionLattice::for_region(small_region_extent());
        let tw = l.tile_world(COARSEST_RUNG);
        // Grid-aligned bounds: an arbitrary start could straddle a tile boundary and
        // need one extra row or column, which would break the exact count below.
        let aligned_x = i64::from(small_region_extent().xmin).div_euclid(tw) * tw;
        let aligned_y = i64::from(small_region_extent().ymin).div_euclid(tw) * tw;
        let wide = Extent::new(
            aligned_x as i32,
            (aligned_x + 3 * tw) as i32,
            aligned_y as i32,
            (aligned_y + 2 * tw) as i32,
        );
        let roots = root_tiles(&l, wide);
        assert_eq!(roots.len(), 3 * 2);
        let mut seen = std::collections::HashSet::new();
        for r in &roots {
            assert!(
                seen.insert((r.origin_x, r.origin_y)),
                "roots must not repeat"
            );
        }
    }

    #[test]
    fn quadtree_children_exactly_tile_their_parent_with_no_gap_or_overlap() {
        let l = RegionLattice::for_region(small_region_extent());
        let p = lat_lon_to_world(LAT, LON);
        let parent = l.tile_at(COARSEST_RUNG, p.x, p.y);
        let children = quadtree_children(&l, &parent);
        // The anomalous 256->1024 step is a 4x ratio -> 16 children.
        assert_eq!(children.len(), 16);
        let parent_extent = parent.extent();
        let mut covered = Extent::invalid();
        for c in &children {
            assert_eq!(c.rung, parent.rung - 1);
            let ce = c.extent();
            assert!(ce.xmin >= parent_extent.xmin && ce.xmax <= parent_extent.xmax);
            assert!(ce.ymin >= parent_extent.ymin && ce.ymax <= parent_extent.ymax);
            covered.extend(&ce);
        }
        assert_eq!(covered, parent_extent);

        // A non-anomalous step is a clean 2x2 = 4.
        let mid_parent = l.tile_at(4, p.x, p.y);
        assert_eq!(quadtree_children(&l, &mid_parent).len(), 4);
    }

    #[test]
    fn u16_columns_round_trip_little_endian() {
        let bytes = encode_u16_column(&[0, 1, 65535, 300]);
        assert_eq!(bytes.len(), 8);
        let decoded: Vec<u16> = bytes
            .chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        assert_eq!(decoded, vec![0, 1, 65535, 300]);
        assert_eq!(decode_u16_column(&bytes, 4), Some(vec![0, 1, 65535, 300]));
    }

    #[test]
    fn a_u16_column_of_the_wrong_length_is_refused_in_both_directions() {
        let bytes = encode_u16_column(&[7, 8, 9]);
        assert_eq!(decode_u16_column(&bytes, 3), Some(vec![7, 8, 9]));
        // Short of what the tile index promised...
        assert_eq!(decode_u16_column(&bytes, 4), None);
        // ...and longer than it, which is just as wrong: every later index would be off.
        assert_eq!(decode_u16_column(&bytes, 2), None);
        // An odd byte count can never be a u16 column.
        assert_eq!(decode_u16_column(&bytes[..5], 3), None);
        assert_eq!(decode_u16_column(&[], 0), Some(Vec::new()));
        // A length that would overflow the byte count is refused, not
        // wrapped into an accidental match.
        assert_eq!(decode_u16_column(&bytes, usize::MAX), None);
    }
}
