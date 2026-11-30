// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! The bounded-memory `.mivnav` build: the same file as
//! [`super::persist::build_and_publish_region_reporting`], byte for byte,
//! without ever holding a whole-region per-cell column.
//!
//! # Why
//!
//! The in-memory build holds the region's SoA grid (5 bytes per cell:
//! `depth_min` + `depth_max` + `flags`) for its whole run, plus one band's
//! `u32` labelling column (4 bytes per cell) at a time — ~9 bytes per grid
//! cell at peak. National DK at CATZOC "off" is ~9.7×10⁸ cells: ~9.8 GB on
//! the dev box. The boat's Pi has 8 GB, and the o-charts licence rules out
//! letting the build swap (swap is chart-derived data unencrypted on
//! disk). Every term here is instead either bounded by a [`BuildBudget`]
//! or proportional to the tile / piece / portal count (≈ 10⁴–10⁶), never to
//! the cell count.
//!
//! # How
//!
//! 1. **Region.** [`super::build::refine_region`] runs the identical
//!    quadtree refine, a bounded slice of candidates at a time; each
//!    finished leaf's raster is appended to a sealed scratch file
//!    ([`super::spill`]) and dropped. Only the leaf's [`TileEntry`],
//!    [`TileReport`] and spill offset stay resident. Sorting those gives
//!    the tile index, payload offsets and stitch table exactly as
//!    [`super::build`]'s `finish` does.
//! 2. **Columns.** `DepthMin`, `DepthMax` and `Flags` are copied from the
//!    spill into the artifact in tile order, a batch of tiles at a time.
//!    The `Flags` pass also derives a second, 1-byte-per-cell spill — each
//!    cell's *navigable level* (how many rungs of [`BAND_LADDER_M`] it is
//!    navigable at; navigability is monotone down the ladder, so this one
//!    number answers every band) plus its fairway/TSS bits — and each
//!    tile's border `depth_max`, which is all the band pass reads.
//! 3. **Bands**, one at a time, as two-level connected components:
//!    - per tile, label its navigable cells into local *pieces* (the
//!      identical within-tile rule, [`super::topology::union_tile_grid`]),
//!      keeping only the piece count and the pieces on the tile's border;
//!    - union pieces across [`StitchRun`]s (exactly the cross-tile pairs
//!      [`super::topology::label_band`] unions), in a union-find over
//!      PIECES, not cells;
//!    - number components by ascending lowest member. Pieces are ordered
//!      by their lowest cell and tiles are disjoint ascending payload
//!      ranges, so ascending piece index IS ascending lowest flat cell —
//!      the canonical order [`super::topology::Components`] promises, so
//!      every cell's label is identical to `label_band`'s;
//!    - re-derive tiles' local pieces on demand, a bounded LRU of them,
//!      to run-length encode the `Components` section in flat order and to
//!      walk the stitch runs for portals through the SAME
//!      [`super::portals`] walker the in-memory path uses (only its
//!      per-cell reads are served differently — [`TileCells`]).
//!
//!    Shortcuts and landmarks read only tiles + portals and are unchanged.
//!
//! Everything spilled is sealed under a per-spill random key and unlinked
//! at creation ([`super::spill`]), so nothing outlives the build and
//! nothing on disk is readable without this process's memory.

use std::collections::HashMap;
use std::io;
use std::path::Path;
use std::sync::Arc;

use rayon::prelude::*;

use crate::coords::Extent;
use crate::model::Cell;
use crate::routing::artifact::CatzocMode;
use crate::union_find::UnionFind;

use super::bands::{band_to_dm, navigable_dm};
use super::build::{accumulate, refine_region, BuildProgress, BuildReport, BuiltRegion};
use super::directional::build_directional_semantics_refs;
use super::field::{encode_tile_index, TileEntry, TileRaster, TileReport, BAND_LADDER_M};
use super::format::{
    write_artifact_atomically_sealed, ArtifactSink, ArtifactVersions, ArtifactWriter,
    ChartSetIdentity, SectionKind, FLAG_FAIRWAY, FLAG_TSS,
};
use super::landmarks::build_band_landmarks;
use super::persist::{
    band_tag, region_hazard_rings_refs, write_band_sections_encoded, write_region_tail_sections,
    StreamedArtifactSummary,
};
use super::portals::{finish_portals, rank_pieces, walk_runs, RawPortal, TileCells};
use super::sealed::ArtifactKey;
use super::shortcuts::build_shortcuts;
use super::spill::{SpillReader, SpillWriter};
use super::stitch::{compute_stitch, Side, StitchRun};
use super::topology::{union_tile_grid, ComponentsRle, NO_COMPONENT};

/// Hand memory freed by the phase that just ended back to the kernel.
/// glibc keeps freed heap in its (per-thread) arenas, so without this the
/// refine's geometry scratch and the column batches stay resident through
/// the band pass even though nothing uses them. No-op off glibc.
fn release_free_heap() {
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    {
        extern "C" {
            fn malloc_trim(pad: usize) -> std::ffi::c_int;
        }
        // SAFETY: `malloc_trim` only returns free pages to the kernel; it
        // touches no live allocation and is thread-safe.
        unsafe {
            malloc_trim(0);
        }
    }
}

// ---------------------------------------------------------------------------
// Budget and estimate
// ---------------------------------------------------------------------------

/// The memory the bounded build may spend on its *budgeted* working sets:
/// rasters in flight during the refine, tile batches copied into the
/// columns, and the band pass's cache of per-tile labellings. None of
/// those scales with the region; the rest of a build's peak (the decoded
/// chart cells, their constraint geometry, and the per-tile / per-piece
/// tables) does not depend on this number — [`estimate_peak_bytes`] adds
/// it all up.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BuildBudget {
    pub working_bytes: u64,
}

impl BuildBudget {
    /// 512 MiB: comfortably inside a Pi's 8 GB next to the backend, and
    /// past the point where more cache buys measurable speed on FNC-DE.
    pub const DEFAULT_WORKING_BYTES: u64 = 512 << 20;

    pub fn new(working_bytes: u64) -> BuildBudget {
        BuildBudget {
            working_bytes: working_bytes.max(MIN_WORKING_BYTES),
        }
    }

    /// Candidates refined (and rasters held) per slice of a frontier.
    /// Encoded rasters queued between the refine's workers and the spill
    /// writer (each worker also holds the one it is building).
    fn refine_in_flight(&self) -> usize {
        ((self.working_bytes / 4) / REFINE_BYTES_IN_FLIGHT).clamp(4, 4096) as usize
    }

    /// Tiles per read batch when copying columns out of the raster spill.
    /// Never below the pool width: a tile in flight is well under 1 MiB,
    /// so a pool's worth is noise and fewer would serialise the copy.
    fn column_batch(&self) -> usize {
        let threads = rayon::current_num_threads().max(1) as u64;
        ((self.working_bytes / 8) / (5 * TILE_N)).clamp(threads.min(512), 512) as usize
    }

    /// Per-tile band labellings the band pass keeps cached.
    fn view_cache_tiles(&self) -> usize {
        ((self.working_bytes / 2) / VIEW_BYTES).max(2) as usize
    }
}

impl Default for BuildBudget {
    fn default() -> BuildBudget {
        BuildBudget::new(BuildBudget::DEFAULT_WORKING_BYTES)
    }
}

/// The floor [`BuildBudget::new`] clamps to — below this the band pass's
/// cache stops covering a stitch run's neighbours and the build mostly
/// recomputes.
pub const MIN_WORKING_BYTES: u64 = 64 << 20;

/// Cells in a full tile ([`super::field::TILE_CELLS`]²) — the unit the
/// budget is sized in.
const TILE_N: u64 = (super::field::TILE_CELLS as u64) * (super::field::TILE_CELLS as u64);

/// One queued leaf: its encoded raster (5 B/cell).
const REFINE_BYTES_IN_FLIGHT: u64 = 5 * TILE_N;

/// One cached [`TileView`]: a `u16` piece per cell plus border data.
const VIEW_BYTES: u64 = 2 * TILE_N + 4096;

/// Resident bytes per TILE the bounded build keeps for the whole build —
/// the tile index and leaf records, the stitch table (~4 runs per tile),
/// one band's border pieces, piece bases and spill offsets — rounded up.
const PER_TILE_BYTES: u64 = 4096;

/// Resident bytes per grid cell, from the per-PIECE union-find (one `u32`
/// per local piece, per band, one band at a time). A piece is a whole
/// connected run of navigable water inside one 256×256 tile; FNC-DE
/// measures ~2 200 per band over 5×10⁸ cells. Charged at a far more
/// generous 1 per 1024 cells × 4 bytes, for a fragmented coast.
const PER_CELL_BYTES_NUM: u64 = 4;
const PER_CELL_BYTES_DEN: u64 = 1024;

/// Projected peak resident bytes of a bounded build of a region with
/// `grid_cells` raster cells (a previous build's `total_cells`; the
/// `.mivnav`'s own size / 5 is a close stand-in), on top of
/// `fixed_bytes` — what does not depend on the grid at all: the decoded
/// chart cells the caller holds, plus the refine's constraint geometry
/// (per-cell decode, the pass-scoped union memo, each worker's union
/// scratch). Measured on FNC-DE (322 cells, default budget): whole-build
/// peak 1.32 GB on 16 threads, 0.95 GB on 4, of which ~0.27 GB is the
/// decoded cells — so ~0.6–1.0 GB of `fixed_bytes` for a national set.
/// Pass `0` to get the grid-dependent share alone.
///
/// The cell-proportional term is the per-piece union-find only (≈ 4 bytes
/// per 1024 cells); everything else is the budget or per tile. Compare the
/// in-memory build, at ≈ 9 bytes per cell.
pub fn estimate_peak_bytes(grid_cells: u64, budget: BuildBudget, fixed_bytes: u64) -> u64 {
    let tiles = grid_cells.div_ceil(TILE_N);
    fixed_bytes
        .saturating_add(budget.working_bytes)
        .saturating_add(tiles.saturating_mul(PER_TILE_BYTES))
        .saturating_add(grid_cells.saturating_mul(PER_CELL_BYTES_NUM) / PER_CELL_BYTES_DEN)
        .saturating_add(ALLOCATOR_SLACK_BYTES)
}

/// Bytes of scratch disk a bounded build of `grid_cells` cells needs next
/// to its output, at its high-water mark: the raster spill (5 B/cell)
/// and the level spill (1 B/cell) coexist during the `Flags` pass, while
/// the artifact itself (≈ 5 B/cell) is being written beside them.
pub fn estimate_spill_bytes(grid_cells: u64) -> u64 {
    grid_cells.saturating_mul(6)
}

/// Thread stacks, allocator fragmentation and the like.
const ALLOCATOR_SLACK_BYTES: u64 = 128 << 20;

// ---------------------------------------------------------------------------
// The build
// ---------------------------------------------------------------------------

/// Build the region from `cells` and publish the `.mivnav` at `path`,
/// within `budget` — byte-identical (plaintext) to
/// [`super::persist::build_and_publish_region_reporting`] over the same
/// cells. Scratch spills go in `path`'s directory.
#[allow(clippy::too_many_arguments)]
pub fn build_and_publish_region_bounded(
    path: &Path,
    chart_set: ChartSetIdentity,
    cells: &[&Cell],
    region_extent: Extent,
    catzoc_mode: CatzocMode,
    prog: Option<&dyn BuildProgress>,
    key: Option<&ArtifactKey>,
    budget: BuildBudget,
) -> io::Result<StreamedArtifactSummary> {
    let dir = match path.parent() {
        Some(p) if !p.as_os_str().is_empty() => p.to_path_buf(),
        _ => std::path::PathBuf::from("."),
    };
    let (region, raster) = spill_region(cells, region_extent, catzoc_mode, prog, &dir, budget)?;
    release_free_heap();
    let hazard_rings = region_hazard_rings_refs(cells, catzoc_mode);
    let directional = build_directional_semantics_refs(cells);
    release_free_heap();

    let total = BAND_LADDER_M.len() as u64;
    let mut summary = StreamedArtifactSummary {
        report: region.built.report,
        ..Default::default()
    };
    write_artifact_atomically_sealed(path, chart_set, ArtifactVersions::CURRENT, key, |w| {
        w.write_section(
            SectionKind::TileIndex,
            &encode_tile_index(&region.built.tiles),
        )?;
        let levels = write_columns(w, &region, raster, &dir, budget)?;
        release_free_heap();
        write_region_tail_sections(w, &region.built, &hazard_rings, &directional)?;
        if let Some(p) = prog {
            p.report(
                "band topology",
                0,
                total,
                Some(&format!(
                    "{total} depth bands, one at a time streamed to disk ({} cells/band)",
                    region.cells
                )),
            );
        }
        for band_index in 0..BAND_LADDER_M.len() as u8 {
            let band = build_band(&region, &levels, band_index, budget)?;
            release_free_heap();
            let tag = band_tag(band_index).expect("an index inside the ladder");
            write_band_sections_encoded(
                w,
                tag,
                &band.components,
                &band.portals,
                &band.shortcuts,
                &band.landmarks,
            )?;
            summary.bands += 1;
            summary.portals += band.portals.len() as u64;
            summary.shortcuts += band.shortcuts.len() as u64;
            if let Some(p) = prog {
                p.report(
                    "band topology",
                    u64::from(band_index) + 1,
                    total,
                    Some(&format!(
                        "band {} m: {} components, {} portals, {} shortcuts",
                        BAND_LADDER_M[band_index as usize],
                        band.count,
                        band.portals.len(),
                        band.shortcuts.len()
                    )),
                );
            }
        }
        if let Some(p) = prog {
            p.report("writing artifact", 0, 1, Some("writing .mivnav to disk"));
        }
        Ok(())
    })?;
    if let Some(p) = prog {
        p.report("writing artifact", 1, 1, None);
    }
    Ok(summary)
}

/// The region with no per-cell columns: tiles (in on-disk order, payload
/// offsets assigned), stitch and report, plus where each tile's raster
/// sits in the spill.
struct SpilledRegion {
    /// `depth_min`/`depth_max`/`flags` are EMPTY — shortcuts and landmarks
    /// read only `tiles`, and the portal walk reads cells through
    /// [`TileCells`].
    built: BuiltRegion,
    /// Raster spill offset per tile, same order as `built.tiles`.
    raster_at: Vec<u64>,
    cells: u64,
}

/// A leaf as the refine hands it over, its raster already spilled.
struct Leaf {
    tile: TileEntry,
    report: TileReport,
    offset: u64,
    cells: usize,
}

/// One raster as spilled: `depth_min` (u16 LE) ‖ `depth_max` (u16 LE) ‖
/// `flags` — each part byte-identical to its slice of the column section.
fn raster_blob(r: &TileRaster) -> Vec<u8> {
    let n = r.depth_min.len();
    let mut out = Vec::with_capacity(5 * n);
    for &v in &r.depth_min {
        out.extend_from_slice(&v.to_le_bytes());
    }
    for &v in &r.depth_max {
        out.extend_from_slice(&v.to_le_bytes());
    }
    out.extend_from_slice(&r.flags);
    out
}

fn spill_region(
    cells: &[&Cell],
    region_extent: Extent,
    catzoc_mode: CatzocMode,
    prog: Option<&dyn BuildProgress>,
    dir: &Path,
    budget: BuildBudget,
) -> io::Result<(SpilledRegion, SpillReader)> {
    let mut spill = SpillWriter::create(dir, "raster")?;
    let mut leaves: Vec<Leaf> = Vec::new();
    refine_region(
        cells,
        region_extent,
        catzoc_mode,
        true,
        prog,
        budget.refine_in_flight(),
        &|tile, raster| {
            debug_assert_eq!(raster.depth_max.len(), raster.depth_min.len());
            debug_assert_eq!(raster.flags.len(), raster.depth_min.len());
            let n = raster.depth_min.len();
            (tile, raster.report, n, raster_blob(&raster))
        },
        &mut |(tile, report, n, blob)| {
            let offset = spill.append(&blob)?;
            leaves.push(Leaf {
                tile,
                report,
                offset,
                cells: n,
            });
            Ok(())
        },
    )?;
    let reader = spill.finish()?;

    // `build::finish`, without the columns: canonical order, payload
    // offsets as the running raster length, the report, the stitch.
    leaves.sort_by_key(|l| (l.tile.origin_y, l.tile.origin_x));
    let mut report = BuildReport {
        tile_count: leaves.len() as u32,
        ..BuildReport::default()
    };
    let mut tiles = Vec::with_capacity(leaves.len());
    let mut raster_at = Vec::with_capacity(leaves.len());
    let mut at = 0u64;
    for leaf in leaves {
        let mut tile = leaf.tile;
        tile.payload_offset = at;
        at += leaf.cells as u64;
        accumulate(&mut report, &tile, &leaf.report);
        tiles.push(tile);
        raster_at.push(leaf.offset);
    }
    let stitch = compute_stitch(&tiles);
    Ok((
        SpilledRegion {
            built: BuiltRegion {
                tiles,
                stitch,
                report,
                ..BuiltRegion::default()
            },
            raster_at,
            cells: at,
        },
        reader,
    ))
}

/// The level spill: per tile, its cells' [`level_byte`]s then its border
/// `depth_max` ([`border_len`] `u16`s, [`border_slot`] layout).
struct Levels {
    reader: SpillReader,
    at: Vec<u64>,
}

impl Levels {
    fn record(&self, tile_ix: usize, tile: &TileEntry) -> io::Result<Vec<u8>> {
        let n = tile.cell_count();
        self.reader.read(self.at[tile_ix], n + 2 * border_len(tile))
    }
}

/// Low bits of a level byte: rungs of [`BAND_LADDER_M`] the cell is
/// navigable at (`0..=10`). A cell is navigable at band `b` iff its level
/// is `> b`.
const LEVEL_MASK: u8 = 0x0F;
/// The flag bits the portal walk reads, kept in their own positions.
const LEVEL_FLAG_BITS: u8 = FLAG_FAIRWAY | FLAG_TSS;
const _: () = assert!(LEVEL_FLAG_BITS & LEVEL_MASK == 0);
const _: () = assert!(BAND_LADDER_M.len() <= LEVEL_MASK as usize);

/// The band thresholds in decimetres, [`band_to_dm`] of each rung.
fn band_dms() -> [u16; BAND_LADDER_M.len()] {
    let mut out = [0u16; BAND_LADDER_M.len()];
    for (o, &m) in out.iter_mut().zip(BAND_LADDER_M.iter()) {
        *o = band_to_dm(m);
    }
    out
}

/// One cell's level byte: how many leading rungs [`navigable_dm`] passes
/// (the ladder ascends, and `navigable_dm` is monotone in the threshold,
/// so the navigable rungs are always a prefix), plus its fairway/TSS bits.
#[inline]
fn level_byte(flags: u8, depth_max: u16, dms: &[u16; BAND_LADDER_M.len()]) -> u8 {
    let mut level = 0u8;
    while (level as usize) < dms.len() && navigable_dm(flags, depth_max, dms[level as usize]) {
        level += 1;
    }
    level | (flags & LEVEL_FLAG_BITS)
}

/// Border cells stored per tile: West and East columns (`rows` each), then
/// North and South rows (`cols` each). Corners appear twice, harmlessly.
fn border_len(tile: &TileEntry) -> usize {
    2 * (tile.rows as usize + tile.cols as usize)
}

/// The border slot of `side`'s `idx`-th cell, `None` past the edge's end
/// (the same cells [`super::stitch::resolve_run_pair`] refuses).
fn border_slot(cols: usize, rows: usize, side: Side, idx: usize) -> Option<usize> {
    if cols == 0 || rows == 0 {
        return None;
    }
    match side {
        Side::West if idx < rows => Some(idx),
        Side::East if idx < rows => Some(rows + idx),
        Side::North if idx < cols => Some(2 * rows + idx),
        Side::South if idx < cols => Some(2 * rows + cols + idx),
        _ => None,
    }
}

/// The border slot of the cell at `local` (`row * cols + col`), `None` for
/// an interior cell.
fn border_slot_of(cols: usize, rows: usize, local: usize) -> Option<usize> {
    if cols == 0 || rows == 0 || local >= cols * rows {
        return None;
    }
    let (col, row) = (local % cols, local / cols);
    if col == 0 {
        border_slot(cols, rows, Side::West, row)
    } else if col == cols - 1 {
        border_slot(cols, rows, Side::East, row)
    } else if row == 0 {
        border_slot(cols, rows, Side::North, col)
    } else if row == rows - 1 {
        border_slot(cols, rows, Side::South, col)
    } else {
        None
    }
}

/// The local index of each border slot, in [`border_slot`] layout.
fn border_cells(cols: usize, rows: usize) -> impl Iterator<Item = usize> {
    let west = (0..rows).map(move |r| r * cols);
    let east = (0..rows).map(move |r| r * cols + cols - 1);
    let north = 0..cols;
    let south = (0..cols).map(move |c| (rows - 1) * cols + c);
    west.chain(east).chain(north).chain(south)
}

/// Copy the three SoA columns out of the raster spill, in tile order, and
/// derive the level spill on the way. Consumes (and so deletes) the raster
/// spill.
fn write_columns(
    w: &mut ArtifactWriter<ArtifactSink>,
    region: &SpilledRegion,
    raster: SpillReader,
    dir: &Path,
    budget: BuildBudget,
) -> io::Result<Levels> {
    let tiles = &region.built.tiles;
    let batch = budget.column_batch();
    let order: Vec<usize> = (0..tiles.len()).collect();

    // (byte offset within a tile's blob, bytes per cell) of each column.
    for (kind, part, width) in [
        (SectionKind::DepthMin, 0usize, 2usize),
        (SectionKind::DepthMax, 2, 2),
    ] {
        w.write_section_with(kind, |out| {
            for ixs in order.chunks(batch) {
                let bufs: Vec<io::Result<Vec<u8>>> = ixs
                    .par_iter()
                    .map(|&i| {
                        let n = tiles[i].cell_count();
                        raster.read(region.raster_at[i] + (part * n) as u64, width * n)
                    })
                    .collect();
                for b in bufs {
                    out.write_all(&b?)?;
                }
            }
            Ok(())
        })?;
    }

    let dms = band_dms();
    let mut levels = SpillWriter::create(dir, "levels")?;
    let mut level_at = Vec::with_capacity(tiles.len());
    w.write_section_with(SectionKind::Flags, |out| {
        for ixs in order.chunks(batch) {
            let bufs: Vec<io::Result<(Vec<u8>, Vec<u8>)>> = ixs
                .par_iter()
                .map(|&i| {
                    let tile = &tiles[i];
                    let n = tile.cell_count();
                    // depth_max ‖ flags, adjacent in the blob.
                    let b = raster.read(region.raster_at[i] + (2 * n) as u64, 3 * n)?;
                    let (dmax, flags) = b.split_at(2 * n);
                    let dm = |j: usize| u16::from_le_bytes([dmax[2 * j], dmax[2 * j + 1]]);
                    let mut rec = Vec::with_capacity(n + 2 * border_len(tile));
                    rec.extend((0..n).map(|j| level_byte(flags[j], dm(j), &dms)));
                    for j in border_cells(tile.cols as usize, tile.rows as usize) {
                        rec.extend_from_slice(&dm(j).to_le_bytes());
                    }
                    Ok((flags.to_vec(), rec))
                })
                .collect();
            for b in bufs {
                let (flags, rec) = b?;
                out.write_all(&flags)?;
                level_at.push(levels.append(&rec)?);
            }
        }
        Ok(())
    })?;
    drop(raster);
    Ok(Levels {
        reader: levels.finish()?,
        at: level_at,
    })
}

// ---------------------------------------------------------------------------
// One band
// ---------------------------------------------------------------------------

/// No piece: the cell is not navigable at this band.
const NO_PIECE: u16 = u16::MAX;

/// Most pieces a tile can have and still number them in a `u16` below
/// [`NO_PIECE`]: with corner-cut 8-connectivity a piece needs at least one
/// cell and no two pieces touch orthogonally, so a tile has at most
/// ⌈cells / 2⌉ of them — 32 768 for a 256×256 tile.
const MAX_TILE_CELLS: usize = 2 * (NO_PIECE as usize - 1);

/// `tile`'s navigable cells at `band_index`, labelled into local pieces
/// numbered by ascending lowest cell; `(piece per cell, piece count)`.
fn local_pieces(tile: &TileEntry, levels: &[u8], band_index: u8) -> io::Result<(Vec<u16>, u32)> {
    let n = tile.cell_count();
    if n > MAX_TILE_CELLS {
        return Err(io::Error::other(format!(
            "a {}x{} tile is too large for the bounded build",
            tile.cols, tile.rows
        )));
    }
    let grid: Vec<bool> = levels[..n]
        .iter()
        .map(|&l| (l & LEVEL_MASK) > band_index)
        .collect();
    let mut piece = vec![NO_PIECE; n];
    let mut count = 0u32;
    if !grid.contains(&true) {
        return Ok((piece, 0));
    }
    let mut uf = UnionFind::new(n);
    union_tile_grid(tile, &grid, |a, b| uf.union(a, b));
    // `UnionFind`'s root is its set's smallest member, so the first cell
    // of each piece met in ascending order is its root.
    for i in 0..n {
        if !grid[i] {
            continue;
        }
        let r = uf.find(i);
        if r == i {
            piece[i] = count as u16;
            count += 1;
        } else {
            piece[i] = piece[r];
        }
    }
    Ok((piece, count))
}

/// What one band hands the writer.
struct BandOut {
    components: Vec<u8>,
    count: u32,
    portals: Vec<super::portals::Portal>,
    shortcuts: Vec<super::shortcuts::Shortcut>,
    landmarks: super::landmarks::BandLandmarks,
}

/// One tile's band labelling, re-derived on demand for the encode / portal
/// walk.
struct TileView {
    cols: usize,
    rows: usize,
    /// First global piece index of this tile.
    base: u32,
    piece: Vec<u16>,
    /// Border cells' level bytes and `depth_max`, [`border_slot`] layout.
    border_level: Box<[u8]>,
    border_dmax: Box<[u16]>,
}

/// A [`TileView`] plus the band's piece → component map: the portal
/// walk's [`TileCells`].
struct BandTile<'a> {
    view: &'a TileView,
    canon: &'a [u32],
}

impl TileCells for BandTile<'_> {
    fn label(&self, local: usize) -> u32 {
        match self.view.piece.get(local) {
            Some(&p) if p != NO_PIECE => self.canon[self.view.base as usize + p as usize],
            _ => NO_COMPONENT,
        }
    }
    fn depth_max(&self, local: usize) -> u16 {
        border_slot_of(self.view.cols, self.view.rows, local)
            .map_or(0, |s| self.view.border_dmax[s])
    }
    fn flags(&self, local: usize) -> u8 {
        border_slot_of(self.view.cols, self.view.rows, local)
            .map_or(0, |s| self.view.border_level[s] & LEVEL_FLAG_BITS)
    }
}

/// A bounded LRU of [`TileView`]s.
struct ViewCache {
    map: HashMap<u32, (Arc<TileView>, u64)>,
    tick: u64,
    cap: usize,
}

impl ViewCache {
    /// Make every tile in `need` resident (computing the missing ones in
    /// parallel), mark them most recent, then evict down to `cap` — never
    /// evicting one of `need`, so the caller can read them all.
    fn ensure<F>(&mut self, need: &[u32], make: &F) -> io::Result<()>
    where
        F: Fn(u32) -> io::Result<TileView> + Sync,
    {
        let missing: Vec<u32> = need
            .iter()
            .copied()
            .filter(|ix| !self.map.contains_key(ix))
            .collect();
        let made: Vec<io::Result<(u32, TileView)>> = missing
            .par_iter()
            .map(|&ix| make(ix).map(|v| (ix, v)))
            .collect();
        self.tick += 1;
        let tick = self.tick;
        for m in made {
            let (ix, v) = m?;
            self.map.insert(ix, (Arc::new(v), tick));
        }
        for ix in need {
            if let Some(e) = self.map.get_mut(ix) {
                e.1 = tick;
            }
        }
        if self.map.len() > self.cap {
            let mut ages: Vec<(u64, u32)> = self
                .map
                .iter()
                .filter(|(_, (_, t))| *t != tick)
                .map(|(ix, (_, t))| (*t, *ix))
                .collect();
            ages.sort_unstable();
            let excess = self.map.len() - self.cap;
            for (_, ix) in ages.into_iter().take(excess) {
                self.map.remove(&ix);
            }
        }
        Ok(())
    }

    fn get(&self, ix: u32) -> &TileView {
        &self.map[&ix].0
    }
}

/// Stitch runs walked per step of the fused encode / portal pass.
fn run_chunk(cache_tiles: usize) -> usize {
    (cache_tiles / 4).max(1)
}

fn build_band(
    region: &SpilledRegion,
    levels: &Levels,
    band_index: u8,
    budget: BuildBudget,
) -> io::Result<BandOut> {
    let tiles = &region.built.tiles;
    let stitch = &region.built.stitch;
    let batch = budget.column_batch();

    // -- pass A: per-tile piece counts and border pieces ------------------
    let mut counts: Vec<u32> = Vec::with_capacity(tiles.len());
    let mut borders: Vec<Box<[u16]>> = Vec::with_capacity(tiles.len());
    let order: Vec<usize> = (0..tiles.len()).collect();
    for ixs in order.chunks(batch) {
        let res: Vec<io::Result<(u32, Box<[u16]>)>> = ixs
            .par_iter()
            .map(|&i| {
                let tile = &tiles[i];
                let rec = levels.record(i, tile)?;
                let (piece, count) = local_pieces(tile, &rec, band_index)?;
                let border: Box<[u16]> = border_cells(tile.cols as usize, tile.rows as usize)
                    .map(|j| piece[j])
                    .collect();
                Ok((count, border))
            })
            .collect();
        for r in res {
            let (c, b) = r?;
            counts.push(c);
            borders.push(b);
        }
    }
    let mut piece_base: Vec<u32> = Vec::with_capacity(tiles.len());
    let mut total: u64 = 0;
    for &c in &counts {
        piece_base.push(
            u32::try_from(total)
                .map_err(|_| io::Error::other("more pieces than a u32 union-find holds"))?,
        );
        total += u64::from(c);
    }
    drop(counts);
    let total = usize::try_from(total)
        .ok()
        .filter(|&t| t <= u32::MAX as usize)
        .ok_or_else(|| io::Error::other("more pieces than a u32 union-find holds"))?;

    // -- cross-tile unions, over pieces -----------------------------------
    // Exactly `topology::union_stitch_run`'s pairs: every expanded pair
    // `resolve_run_pair` accepts, unioned iff both cells are navigable.
    let border_piece = |t: usize, side: Side, idx: u16| -> Option<u32> {
        let tile = &tiles[t];
        let s = border_slot(tile.cols as usize, tile.rows as usize, side, idx as usize)?;
        let p = borders[t][s];
        (p != NO_PIECE).then(|| piece_base[t] + u32::from(p))
    };
    let mut uf = UnionFind::new(total);
    for run in stitch {
        let (t, nb) = (run.tile as usize, run.neighbour_tile as usize);
        if t >= tiles.len() || nb >= tiles.len() {
            continue;
        }
        let opposite = run.side.opposite();
        for (a_idx, b_idx) in run.expand() {
            if let (Some(a), Some(b)) = (
                border_piece(t, run.side, a_idx),
                border_piece(nb, opposite, b_idx),
            ) {
                uf.union(a as usize, b as usize);
            }
        }
    }

    // -- canonical ids, in place (see `topology::canonicalize`) -----------
    let mut canon = uf.into_parent();
    let mut count: u32 = 0;
    for i in 0..canon.len() {
        let p = canon[i] as usize;
        if p == i {
            canon[i] = count;
            count += 1;
        } else {
            debug_assert!(p < i);
            canon[i] = canon[p];
        }
    }
    let canon = &canon[..];

    // -- fused pass: components RLE in tile order + the portal walk -------
    let make = |ix: u32| -> io::Result<TileView> {
        let i = ix as usize;
        let tile = &tiles[i];
        let rec = levels.record(i, tile)?;
        let (piece, _) = local_pieces(tile, &rec, band_index)?;
        let (cols, rows) = (tile.cols as usize, tile.rows as usize);
        let n = tile.cell_count();
        let border_level: Box<[u8]> = border_cells(cols, rows).map(|j| rec[j]).collect();
        let border_dmax: Box<[u16]> = rec[n..]
            .chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        Ok(TileView {
            cols,
            rows,
            base: piece_base[i],
            piece,
            border_level,
            border_dmax,
        })
    };
    let mut cache = ViewCache {
        map: HashMap::new(),
        tick: 0,
        cap: budget.view_cache_tiles(),
    };
    let mut rle = ComponentsRle::default();
    let mut emitted = 0usize;
    let mut emit_to = |cache: &mut ViewCache, upto: usize, emitted: &mut usize| -> io::Result<()> {
        while *emitted < upto {
            let end = (*emitted + batch).min(upto);
            let need: Vec<u32> = (*emitted as u32..end as u32).collect();
            cache.ensure(&need, &make)?;
            // Each tile's own label runs in parallel; stitched in order.
            let c = &*cache;
            let runs: Vec<Vec<(u32, u32)>> = need
                .par_iter()
                .map(|&ix| {
                    let cells = BandTile {
                        view: c.get(ix),
                        canon,
                    };
                    let mut runs: Vec<(u32, u32)> = Vec::new();
                    for j in 0..tiles[ix as usize].cell_count() {
                        let l = cells.label(j);
                        match runs.last_mut() {
                            Some((label, len)) if *label == l => *len += 1,
                            _ => runs.push((l, 1)),
                        }
                    }
                    runs
                })
                .collect();
            for r in runs {
                for (label, len) in r {
                    rle.extend_run(label, len);
                }
            }
            *emitted = end;
        }
        Ok(())
    };

    // Lowest tile any run from `k` on still touches — tiles below it are
    // finished with and can be encoded (and left to age out of the cache).
    let run_min = |r: &StitchRun| r.tile.min(r.neighbour_tile) as usize;
    let step = run_chunk(cache.cap);
    let chunks: Vec<&[StitchRun]> = stitch.chunks(step).collect();
    let mut suffix_min = vec![tiles.len(); chunks.len() + 1];
    for k in (0..chunks.len()).rev() {
        let m = chunks[k].iter().map(run_min).min().unwrap_or(tiles.len());
        suffix_min[k] = suffix_min[k + 1].min(m);
    }
    let mut raw: Vec<RawPortal> = Vec::new();
    let mut run_ix0 = 0u32;
    for (k, chunk) in chunks.iter().enumerate() {
        let mut need: Vec<u32> = chunk
            .iter()
            .flat_map(|r| [r.tile, r.neighbour_tile])
            .filter(|&ix| (ix as usize) < tiles.len())
            .collect();
        need.sort_unstable();
        need.dedup();
        cache.ensure(&need, &make)?;
        let c = &cache;
        raw.extend(walk_runs(tiles, chunk, run_ix0, &|ix, _| BandTile {
            view: c.get(ix),
            canon,
        }));
        run_ix0 += chunk.len() as u32;
        emit_to(&mut cache, suffix_min[k + 1].min(tiles.len()), &mut emitted)?;
    }
    emit_to(&mut cache, tiles.len(), &mut emitted)?;
    drop(cache);
    let tag = band_tag(band_index).expect("an index inside the ladder");
    let components = rle.finish(tag, count);

    let portals = finish_portals(tiles, raw, &|ix, tile, refs| {
        let (cols, rows) = (tile.cols as usize, tile.rows as usize);
        let base = tile.payload_offset as usize;
        let border = &borders[ix as usize];
        let keys: Vec<usize> = refs
            .iter()
            .map(|&(cell, _, _)| {
                cell.checked_sub(base)
                    .and_then(|local| border_slot_of(cols, rows, local))
                    .map_or(usize::MAX, |s| usize::from(border[s]))
            })
            .collect();
        rank_pieces(&keys)
    });
    let shortcuts = build_shortcuts(&region.built, &portals);
    let landmarks = build_band_landmarks(&region.built, &portals);
    Ok(BandOut {
        components,
        count,
        portals,
        shortcuts,
        landmarks,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_ladder_ascends_so_navigable_rungs_are_a_prefix() {
        let dms = band_dms();
        assert!(dms.windows(2).all(|w| w[0] < w[1]), "{dms:?}");
        for d in [0u16, 9, 10, 14, 15, 99, 150, 151, 5000] {
            let lb = level_byte(0, d, &dms);
            for (b, &bd) in dms.iter().enumerate() {
                assert_eq!(
                    (lb & LEVEL_MASK) as usize > b,
                    navigable_dm(0, d, bd),
                    "depth {d} band {b}"
                );
            }
        }
    }

    #[test]
    fn border_slots_round_trip_through_local_indices() {
        let (cols, rows) = (5usize, 3usize);
        let cells: Vec<usize> = border_cells(cols, rows).collect();
        assert_eq!(cells.len(), 2 * (cols + rows));
        for (slot, &local) in cells.iter().enumerate() {
            // A corner sits in two slots; `border_slot_of` names one, and
            // both hold the same cell's data.
            let s = border_slot_of(cols, rows, local).unwrap();
            assert_eq!(cells[s], local, "slot {slot}");
        }
        assert_eq!(border_slot_of(cols, rows, cols + 2), None, "interior");
        assert_eq!(border_slot(cols, rows, Side::West, rows), None);
        assert_eq!(border_slot(cols, rows, Side::North, cols), None);
    }

    #[test]
    fn the_estimate_is_far_below_the_in_memory_builds_nine_bytes_per_cell() {
        // National DK at CATZOC off: ~9.67e8 cells.
        let dk = 967_000_000u64;
        let peak = estimate_peak_bytes(dk, BuildBudget::default(), 0);
        assert!(peak < dk * 9 / 3, "{peak}");
        assert!(peak > BuildBudget::default().working_bytes);
        assert_eq!(estimate_spill_bytes(dk), dk * 6);
    }
}
