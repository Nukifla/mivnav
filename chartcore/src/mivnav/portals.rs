// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! Portals: the navigable crossings between tiles, and how much each can carry.
//!
//! A portal is a maximal contiguous sub-run of a [`super::stitch::StitchRun`] where both
//! sides are navigable at the given band. Both sides always share one
//! [`super::topology::Components`] label. One run gives zero or more portals, and each
//! seam gives two, one per direction.
//!
//! `max_draft` is the deepest point of the crossing, the maximum over member pairs of
//! `min(depth_max)`. That is the figure the band labelling uses, so components connected
//! at a band are usable at it; the fine search verifies the real depth.
//!
//! # `min_horizontal_width`
//!
//! The diameter of the largest disc of navigable water centred on the crossing, from a
//! distance transform over a local window. Portals are never dropped on it.
//!
//! 1. It is the maximum over the crossing: the end cells sit against the bank and would
//!    always read about zero.
//! 2. It is read on the two cell lines either side of the seam only. A channel that
//!    bends just past the seam would otherwise read as zero width.
//! 3. The window reaches `along_cells.clamp(8, 32)` fine cells past the crossing. The
//!    value saturates at the distance within which the window contains every blocked
//!    cell; there it means "at least this wide".
//! 4. The window uses the finer of the two tiles' cell size, because a coarser one could
//!    overstate the channel.
//! 5. A window cell is free only if it carries this portal's own component label. Ground
//!    outside both tiles is blocked, which understates the width.

use rayon::prelude::*;

use crate::coords::WorldXy;
use crate::routing::artifact::cost::{heuristic_mm, MIN_MULTIPLIER};
use crate::routing::artifact::search::diagonal_step_allowed;
use crate::routing::distance_field::DistanceField;

use super::build::BuiltRegion;
use super::field::TileEntry;
use super::format::{BandTag, BAND_TAG_LEN, DEPTH_UNIT_DM_PER_M, FLAG_FAIRWAY, FLAG_TSS};
use super::stitch::{resolve_run_pair, Side, StitchRun};
use super::topology::{Components, NO_COMPONENT};

/// One tile-boundary crossing, entirely within one [`Components`]
/// labelling.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Portal {
    /// Canonical id, assigned by ascending lowest-member flat cell index, as in
    /// [`super::topology::Components`].
    pub id: u32,
    /// The component both sides belong to.
    pub component: u32,
    pub tile: u32,
    pub tile_start: u16,
    pub tile_end: u16,
    pub neighbour_tile: u32,
    pub neighbour_start: u16,
    pub neighbour_end: u16,
    /// Decimetres; see the module docs. Never `u16::MAX`
    /// ([`super::format::DEPTH_NO_COVERAGE`]), because every member cell is navigable.
    pub max_draft_dm: u16,
    /// Decimetres: the diameter of the widest disc of band-navigable water that can be
    /// centred on this crossing. See the module docs.
    ///
    /// * It saturates: a value at the window's cap, or `u16::MAX`, means "at least this
    ///   wide". `u16::MAX` is not a no-data value here.
    /// * `0` means "not measurable", which only a broken tile entry can produce.
    /// * [`detect_portals`] never rejects a portal on it.
    pub min_horizontal_width_dm: u16,
    /// Does any member cell on either side of this crossing carry
    /// [`super::format::FLAG_FAIRWAY`]? Used by [`super::query::topology_route_with`]'s
    /// soft-preference cost.
    pub touches_fairway: bool,
    /// Same as [`Self::touches_fairway`], for [`super::format::FLAG_TSS`]: a soft
    /// avoidance. The directional rule is in [`super::directional`].
    pub touches_tss: bool,
    /// Which connected piece of this tile's band-navigable water the crossing touches,
    /// numbered per tile (`0..`). The topology search's node is `(tile, piece)`, so a
    /// route cannot enter a tile that is split inside on one side and leave on the
    /// other. A tile with too many pieces for [`MAX_PIECE`] counts as one.
    pub piece: u16,
    /// [`Self::piece`] for the neighbour tile's side of the crossing.
    pub neighbour_piece: u16,
    /// Lower bound on the cost of crossing this portal, in fixed-point millimetres:
    /// `heuristic_mm` at `MIN_MULTIPLIER` (`routing::artifact::cost`) over
    /// [`super::field::TileEntry::centre_distance_m`], the same formula as
    /// [`super::shortcuts::Shortcut::lower_bound_mm`]. It holds for any
    /// [`super::query::TopologyWeights`], because the multiplier is floored at
    /// `MIN_MULTIPLIER`.
    pub lower_bound_cost_mm: i64,
}

/// Every portal in `built` for the band `components` was labelled at
/// ([`super::topology::label_band`]). A `Components` from another band gives wrong
/// portals without an error.
///
/// Ids are assigned after sorting by each portal's lowest-member flat cell index.
pub fn detect_portals(built: &BuiltRegion, components: &Components) -> Vec<Portal> {
    // `components` is indexed in the same flat order as `built`'s columns. A length
    // mismatch would silently narrow the portals near the end, so catch it in debug
    // builds.
    debug_assert_eq!(components.label.len(), built.depth_min.len());
    let view = |tile: &TileEntry| ColumnCells {
        base: tile.payload_offset as usize,
        label: &components.label,
        depth_max: &built.depth_max,
        flags: &built.flags,
    };
    let raw = walk_runs(&built.tiles, &built.stitch, 0, &|_, tile| view(tile));
    finish_portals(&built.tiles, raw, &|_, tile, refs| {
        tile_pieces(tile, &view(tile), refs)
    })
}

/// The per-cell reads [`detect_portals`] makes for one tile, by the cell's local index
/// (`tile.index(col, row)`). Out of range reads as [`NO_COMPONENT`] / `0`.
///
/// The in-memory build reads the region's columns ([`ColumnCells`]); the bounded build
/// ([`super::bounded`]) materialises one tile at a time.
pub(crate) trait TileCells: Sync {
    /// The cell's canonical component at this band, or [`NO_COMPONENT`].
    fn label(&self, local: usize) -> u32;
    /// `depth_max`, decimetres. Only ever asked for a cell on the tile's
    /// border (a stitch-run member).
    fn depth_max(&self, local: usize) -> u16;
    /// `FLAG_*` bits; only [`FLAG_FAIRWAY`]/[`FLAG_TSS`] are read, and only
    /// on the tile's border.
    fn flags(&self, local: usize) -> u8;
}

impl<T: TileCells + ?Sized> TileCells for &T {
    fn label(&self, local: usize) -> u32 {
        (**self).label(local)
    }
    fn depth_max(&self, local: usize) -> u16 {
        (**self).depth_max(local)
    }
    fn flags(&self, local: usize) -> u8 {
        (**self).flags(local)
    }
}

/// [`TileCells`] over a whole region's in-memory columns.
struct ColumnCells<'a> {
    base: usize,
    label: &'a [u32],
    depth_max: &'a [u16],
    flags: &'a [u8],
}

impl TileCells for ColumnCells<'_> {
    fn label(&self, local: usize) -> u32 {
        self.label
            .get(self.base + local)
            .copied()
            .unwrap_or(NO_COMPONENT)
    }
    fn depth_max(&self, local: usize) -> u16 {
        self.depth_max.get(self.base + local).copied().unwrap_or(0)
    }
    fn flags(&self, local: usize) -> u8 {
        self.flags.get(self.base + local).copied().unwrap_or(0)
    }
}

/// One walked portal before canonical numbering: the portal, its
/// lowest-member flat cell index, its stitch run's index, and its first
/// `[tile-side, neighbour-side]` member cell.
pub(crate) type RawPortal = (Portal, usize, u32, [usize; 2]);

/// Walk `runs` (whose first element is stitch run `run_ix0`) into raw portals.
/// `view(tile_ix, tile)` supplies each run's two tiles' cells.
///
/// The lowest-member cell index is the sort key. A corner cell shared by two seams can
/// be the lowest member of a portal on each, so the run index breaks the tie and the
/// order is total whichever worker finishes first. Runs are independent, so walking them
/// in parallel or in consecutive slices gives the same list.
pub(crate) fn walk_runs<V, F>(
    tiles: &[TileEntry],
    runs: &[StitchRun],
    run_ix0: u32,
    view: &F,
) -> Vec<RawPortal>
where
    V: TileCells,
    F: Fn(u32, &TileEntry) -> V + Sync,
{
    runs.par_iter()
        .enumerate()
        .flat_map_iter(|(i, run)| {
            let run_ix = run_ix0 + i as u32;
            let mut out: Vec<(Portal, usize, [usize; 2])> = Vec::new();
            let (Some(tile), Some(neighbour)) = (
                tiles.get(run.tile as usize),
                tiles.get(run.neighbour_tile as usize),
            ) else {
                return with_run_ix(out, run_ix);
            };
            let tile_cells = view(run.tile, tile);
            let neighbour_cells = view(run.neighbour_tile, neighbour);
            let ctx = RunCtx {
                tile_cells: &tile_cells,
                neighbour_cells: &neighbour_cells,
                run,
                tile,
                neighbour,
                neighbour_side: run.side.opposite(),
            };
            let neighbour_side = ctx.neighbour_side;
            let (tile_base, neighbour_base) = (
                tile.payload_offset as usize,
                neighbour.payload_offset as usize,
            );

            // One open group at a time, flushed when the walk hits a non-navigable,
            // different-component or out-of-range pair, or the run's end.
            let mut open: Option<OpenGroup> = None;

            for (a_idx, b_idx) in run.expand() {
                // A corrupted file must not panic here; see `resolve_run_pair`.
                let Some((a, b)) =
                    resolve_run_pair(tile, run.side, neighbour, neighbour_side, a_idx, b_idx)
                else {
                    flush(open.take(), &ctx, &mut out);
                    continue;
                };
                let (a_local, b_local) = (a - tile_base, b - neighbour_base);
                let a_label = tile_cells.label(a_local);
                let b_label = neighbour_cells.label(b_local);
                let joined = a_label != NO_COMPONENT && a_label == b_label;

                if !joined {
                    flush(open.take(), &ctx, &mut out);
                    continue;
                }
                let draft = tile_cells
                    .depth_max(a_local)
                    .min(neighbour_cells.depth_max(b_local));
                let lowest = a.min(b);
                let fairway = has_flag(
                    &tile_cells,
                    &neighbour_cells,
                    a_local,
                    b_local,
                    FLAG_FAIRWAY,
                );
                let tss = has_flag(&tile_cells, &neighbour_cells, a_local, b_local, FLAG_TSS);
                match &mut open {
                    // This pair continues the current group. The coarse side can repeat
                    // across several fine steps, so only one of the two sides needs to
                    // advance.
                    Some(g) if g.tile_end == a_idx || g.neighbour_end == b_idx => {
                        g.tile_end = a_idx + 1;
                        g.neighbour_end = g.neighbour_end.max(b_idx + 1);
                        g.max_draft_dm = g.max_draft_dm.max(draft);
                        g.lowest_member = g.lowest_member.min(lowest);
                        g.touches_fairway |= fairway;
                        g.touches_tss |= tss;
                    }
                    _ => {
                        flush(open.take(), &ctx, &mut out);
                        open = Some(OpenGroup {
                            tile_start: a_idx,
                            tile_end: a_idx + 1,
                            neighbour_start: b_idx,
                            neighbour_end: b_idx + 1,
                            component: a_label,
                            max_draft_dm: draft,
                            lowest_member: lowest,
                            members: [a, b],
                            touches_fairway: fairway,
                            touches_tss: tss,
                        });
                    }
                }
            }
            flush(open.take(), &ctx, &mut out);
            with_run_ix(out, run_ix)
        })
        .collect()
}

/// Put the portals in canonical order (lowest member, then run index), then assign ids
/// and pieces. `pieces(tile_ix, tile, refs)` is [`tile_pieces`] or an equivalent (see
/// [`assign_pieces`]).
pub(crate) fn finish_portals<P>(
    tiles: &[TileEntry],
    mut raw: Vec<RawPortal>,
    pieces: &P,
) -> Vec<Portal>
where
    P: Fn(u32, &TileEntry, &[(usize, usize, bool)]) -> Vec<u16> + Sync,
{
    raw.sort_by_key(|&(_, low, run_ix, _)| (low, run_ix));
    let members: Vec<[usize; 2]> = raw.iter().map(|r| r.3).collect();
    let mut portals: Vec<Portal> = raw
        .into_iter()
        .enumerate()
        .map(|(id, (mut p, _, _, _))| {
            p.id = id as u32;
            p
        })
        .collect();
    assign_pieces(tiles, &mut portals, &members, pieces);
    portals
}

/// Fill every portal's [`Portal::piece`] / [`Portal::neighbour_piece`]:
/// per tile, 8-connect the band-navigable cells (a cell is navigable at
/// this band exactly when `components` labels it; corner-cutting refused
/// like `topology::union_within_tile`) and number the pieces the tile's
/// portals touch in ascending root order. `members[i]` is portal `i`'s
/// first `[tile-side, neighbour-side]` member cell.
///
/// `pieces(tile_ix, tile, refs)` numbers one tile's refs (called only for
/// a tile with more than one): [`tile_pieces`] over the tile's labelling,
/// or — the bounded build — the same ranking read off a per-tile piece
/// labelling it already has.
fn assign_pieces<P>(tiles: &[TileEntry], portals: &mut [Portal], members: &[[usize; 2]], pieces: &P)
where
    P: Fn(u32, &TileEntry, &[(usize, usize, bool)]) -> Vec<u16> + Sync,
{
    // tile -> [(member cell, portal index, neighbour side?)]
    let mut refs: std::collections::BTreeMap<u32, Vec<(usize, usize, bool)>> =
        std::collections::BTreeMap::new();
    for (i, (p, m)) in portals.iter().zip(members).enumerate() {
        refs.entry(p.tile).or_default().push((m[0], i, false));
        refs.entry(p.neighbour_tile)
            .or_default()
            .push((m[1], i, true));
    }
    let refs: Vec<(u32, Vec<(usize, usize, bool)>)> = refs.into_iter().collect();
    let assigned: Vec<(usize, bool, u16)> = refs
        .par_iter()
        .flat_map_iter(|(tile_ix, rs)| {
            let numbered = match tiles.get(*tile_ix as usize) {
                Some(tile) if rs.len() > 1 => pieces(*tile_ix, tile, rs),
                _ => vec![0; rs.len()],
            };
            rs.iter()
                .zip(numbered)
                .map(|(&(_, i, nb), piece)| (i, nb, piece))
                .collect::<Vec<_>>()
        })
        .collect();
    for (i, nb, piece) in assigned {
        if nb {
            portals[i].neighbour_piece = piece;
        } else {
            portals[i].piece = piece;
        }
    }
}

/// Largest [`Portal::piece`] the record holds (12 bits).
pub const MAX_PIECE: u16 = 0xFFF;

/// The piece number of each `refs` member cell within `tile` — see [`assign_pieces`].
/// All zeros when the pieces would not fit [`MAX_PIECE`] (the tile then acts as one
/// node).
fn tile_pieces(tile: &TileEntry, cells: &dyn TileCells, refs: &[(usize, usize, bool)]) -> Vec<u16> {
    let (cols, rows) = (tile.cols as usize, tile.rows as usize);
    let base = tile.payload_offset as usize;
    let nav = |c: i64, r: i64| -> bool {
        c >= 0
            && r >= 0
            && (c as usize) < cols
            && (r as usize) < rows
            && cells.label(tile.index(c as u32, r as u32)) != NO_COMPONENT
    };
    let mut uf = crate::union_find::UnionFind::new(cols * rows);
    for r in 0..rows as i64 {
        for c in 0..cols as i64 {
            if !nav(c, r) {
                continue;
            }
            for (dx, dy) in [(1i64, 0i64), (0, 1), (1, 1), (-1, 1)] {
                let (nc, nr) = (c + dx, r + dy);
                if !nav(nc, nr)
                    || !diagonal_step_allowed(dx != 0 && dy != 0, nav(c + dx, r), nav(c, r + dy))
                {
                    continue;
                }
                uf.union(
                    tile.index(c as u32, r as u32),
                    tile.index(nc as u32, nr as u32),
                );
            }
        }
    }
    let roots: Vec<usize> = refs
        .iter()
        .map(|&(cell, _, _)| uf.find(cell.saturating_sub(base).min(cols * rows - 1)))
        .collect();
    rank_pieces(&roots)
}

/// Number `keys` (one per ref; equal key = same piece, and key order =
/// piece-root order) by rank among the distinct keys — all zeros when
/// there are more than [`MAX_PIECE`]` + 1` of them.
pub(crate) fn rank_pieces(keys: &[usize]) -> Vec<u16> {
    let mut distinct = keys.to_vec();
    distinct.sort_unstable();
    distinct.dedup();
    if distinct.len() > usize::from(MAX_PIECE) + 1 {
        return vec![0; keys.len()];
    }
    keys.iter()
        .map(|r| distinct.binary_search(r).unwrap() as u16)
        .collect()
}

/// Tag each of a run's `(portal, low)` results with the run's index, so
/// `detect_portals`' final sort has a total order.
fn with_run_ix(
    v: Vec<(Portal, usize, [usize; 2])>,
    run_ix: u32,
) -> impl Iterator<Item = (Portal, usize, u32, [usize; 2])> {
    v.into_iter().map(move |(p, low, m)| (p, low, run_ix, m))
}

/// One in-progress portal, mid-walk.
struct OpenGroup {
    tile_start: u16,
    tile_end: u16,
    neighbour_start: u16,
    neighbour_end: u16,
    component: u32,
    max_draft_dm: u16,
    lowest_member: usize,
    /// The first member pair `[tile-side cell, neighbour-side cell]` —
    /// which piece each side is in ([`assign_pieces`]).
    members: [usize; 2],
    touches_fairway: bool,
    touches_tss: bool,
}

/// What [`flush`] needs about the [`StitchRun`] being walked, resolved once per run.
struct RunCtx<'a> {
    /// `tile`'s and `neighbour`'s cells — the width window samples both.
    tile_cells: &'a dyn TileCells,
    neighbour_cells: &'a dyn TileCells,
    run: &'a StitchRun,
    tile: &'a TileEntry,
    neighbour: &'a TileEntry,
    /// `run.side.opposite()` — which of `neighbour`'s own edges this run lands on.
    neighbour_side: Side,
}

fn flush(group: Option<OpenGroup>, ctx: &RunCtx, out: &mut Vec<(Portal, usize, [usize; 2])>) {
    if let Some(g) = group {
        out.push((
            Portal {
                id: 0, // assigned by the caller's final canonicalization pass
                component: g.component,
                tile: ctx.run.tile,
                tile_start: g.tile_start,
                tile_end: g.tile_end,
                neighbour_tile: ctx.run.neighbour_tile,
                neighbour_start: g.neighbour_start,
                neighbour_end: g.neighbour_end,
                max_draft_dm: g.max_draft_dm,
                min_horizontal_width_dm: portal_width_dm(ctx, &g),
                touches_fairway: g.touches_fairway,
                touches_tss: g.touches_tss,
                piece: 0, // assigned by `assign_pieces`
                neighbour_piece: 0,
                lower_bound_cost_mm: heuristic_mm(
                    ctx.tile.centre_distance_m(ctx.neighbour),
                    MIN_MULTIPLIER,
                ),
            },
            g.lowest_member,
            g.members,
        ));
    }
}

// ---------------------------------------------------------------------------
// `min_horizontal_width`: the portal-local clearance transform, see the module docs
// ---------------------------------------------------------------------------

/// Window margin either side of the crossing, in fine cells: the floor and ceiling on
/// the crossing's along-seam length. The ceiling is what makes
/// [`Portal::min_horizontal_width_dm`] saturate.
const WIDTH_MARGIN_MIN_CELLS: i64 = 8;
const WIDTH_MARGIN_MAX_CELLS: i64 = 32;

/// Ceiling on one window's cell count. Only a corrupted tile index can reach it (a real
/// window is at most 320x64), and it must not turn into a gigabyte allocation.
const WIDTH_WINDOW_MAX_CELLS: i64 = 1 << 20;

/// Half the diagonal of one raster cell, in cells.
///
/// [`DistanceField`] measures centre-to-centre, but a blocked cell's ground reaches up
/// to `sqrt(2)/2` from its centre, so that much is subtracted to keep the width from
/// being too generous.
const CELL_HALF_DIAGONAL: f64 = std::f64::consts::SQRT_2 / 2.0;

/// Which world axis runs across a seam, and which runs along it. For a West/East seam,
/// across is world x and along is world y; North/South is the transpose. One window
/// builder serves both.
#[derive(Clone, Copy, PartialEq, Eq)]
enum SeamAxis {
    /// West/East seam: across = world x, along = world y.
    AcrossX,
    /// North/South seam: across = world y, along = world x.
    AcrossY,
}

impl SeamAxis {
    fn of(side: Side) -> SeamAxis {
        match side {
            Side::West | Side::East => SeamAxis::AcrossX,
            Side::North | Side::South => SeamAxis::AcrossY,
        }
    }

    /// A tile-local `(across, along)` index pair as `(col, row)`.
    fn col_row(self, across: i64, along: i64) -> (i64, i64) {
        match self {
            SeamAxis::AcrossX => (across, along),
            SeamAxis::AcrossY => (along, across),
        }
    }

    /// `tile`'s own world bounds as
    /// `(across_min, across_max, along_min, along_max)`.
    fn tile_bounds(self, tile: &TileEntry) -> (i64, i64, i64, i64) {
        let cw = i64::from(tile.cell_world);
        let x0 = i64::from(tile.origin_x);
        let y0 = i64::from(tile.origin_y);
        let x1 = x0 + i64::from(tile.cols) * cw;
        let y1 = y0 + i64::from(tile.rows) * cw;
        match self {
            SeamAxis::AcrossX => (x0, x1, y0, y1),
            SeamAxis::AcrossY => (y0, y1, x0, x1),
        }
    }
}

/// The world coordinate of `tile`'s own `side` edge, i.e. the seam line. Both directions
/// of a seam give the same number.
fn seam_coord(tile: &TileEntry, side: Side) -> i64 {
    let cw = i64::from(tile.cell_world);
    match side {
        Side::West => i64::from(tile.origin_x),
        Side::East => i64::from(tile.origin_x) + i64::from(tile.cols) * cw,
        Side::North => i64::from(tile.origin_y),
        Side::South => i64::from(tile.origin_y) + i64::from(tile.rows) * cw,
    }
}

/// The world-unit along range `[lo, hi)` that `tile`'s own edge cells
/// `start..end` cover.
fn along_range(tile: &TileEntry, side: Side, start: u16, end: u16) -> (i64, i64) {
    let cw = i64::from(tile.cell_world);
    let origin = match SeamAxis::of(side) {
        SeamAxis::AcrossX => i64::from(tile.origin_y),
        SeamAxis::AcrossY => i64::from(tile.origin_x),
    };
    (origin + i64::from(start) * cw, origin + i64::from(end) * cw)
}

/// Which of `tile`'s four edges `neighbour` sits across, or `None` when the two are not
/// edge-adjacent. Adjacent tiles' edges coincide exactly on the lattice, so comparing
/// bounds is enough.
fn seam_side(tile: &TileEntry, neighbour: &TileEntry) -> Option<Side> {
    let t = tile.extent();
    let n = neighbour.extent();
    // A shared edge needs the other axis's ranges to overlap; tiles that touch only at a
    // corner have no seam.
    let y_overlap = n.ymin < t.ymax && n.ymax > t.ymin;
    let x_overlap = n.xmin < t.xmax && n.xmax > t.xmin;
    if n.xmin >= t.xmax && y_overlap {
        Some(Side::East)
    } else if n.xmax <= t.xmin && y_overlap {
        Some(Side::West)
    } else if n.ymin >= t.ymax && x_overlap {
        // `Extent`'s y grows SOUTH — the larger-y edge is the South one
        // (`Side`'s own docs).
        Some(Side::South)
    } else if n.ymax <= t.ymin && x_overlap {
        Some(Side::North)
    } else {
        None
    }
}

/// `n` (≥ 2) points spread evenly along `portal`'s crossing on the
/// shared seam, end cells' centres included — the whole span, where
/// [`portal_crossing_point`] is only its middle. `None` as for that.
pub fn portal_crossing_samples(
    built: &BuiltRegion,
    portal: &Portal,
    n: usize,
) -> Option<Vec<WorldXy>> {
    let tile = built.tiles.get(portal.tile as usize)?;
    let neighbour = built.tiles.get(portal.neighbour_tile as usize)?;
    let side = seam_side(tile, neighbour)?;
    let across = seam_coord(tile, side);
    let (lo, hi) = along_range(tile, side, portal.tile_start, portal.tile_end);
    let half_cell = i64::from(tile.cell_world) / 2;
    let (lo, hi) = if hi - lo > 2 * half_cell {
        (lo + half_cell, hi - half_cell)
    } else {
        ((lo + hi) / 2, (lo + hi) / 2)
    };
    let n = n.max(2);
    let clamp = |v: i64| v.clamp(i32::MIN as i64, i32::MAX as i64) as i32;
    Some(
        (0..n)
            .map(|k| {
                let along = lo + (hi - lo) * k as i64 / (n as i64 - 1);
                let (x, y) = SeamAxis::of(side).col_row(across, along);
                WorldXy::new(clamp(x), clamp(y))
            })
            .collect(),
    )
}

/// A representative world point for `portal`'s crossing: the midpoint of its along-seam
/// extent, on the seam line between [`Portal::tile`] and [`Portal::neighbour_tile`].
///
/// [`super::refine::refine_demoted_route`] uses it to find which leg of a route crosses
/// the portal. `None` when either tile index is out of range or the tiles are not
/// edge-adjacent (see [`seam_side`]).
pub fn portal_crossing_point(built: &BuiltRegion, portal: &Portal) -> Option<WorldXy> {
    let tile = built.tiles.get(portal.tile as usize)?;
    let neighbour = built.tiles.get(portal.neighbour_tile as usize)?;
    let side = seam_side(tile, neighbour)?;
    let across = seam_coord(tile, side);
    let (lo, hi) = along_range(tile, side, portal.tile_start, portal.tile_end);
    let along = (lo + hi) / 2;
    let (x, y) = SeamAxis::of(side).col_row(across, along);
    let clamp = |v: i64| v.clamp(i32::MIN as i64, i32::MAX as i64) as i32;
    Some(WorldXy::new(clamp(x), clamp(y)))
}

/// Where on its seam a route should cross `portal`: the middle of the longest run of its
/// deepest member cells (tile side, by `depth_min`, read through `depth_min_at`). The
/// middle of the whole crossing can lie in the shallows beside a dredged channel. Falls
/// back to [`portal_crossing_point`] when no member depth can be read.
pub fn portal_deep_point(
    built: &BuiltRegion,
    portal: &Portal,
    depth_min_at: &impl Fn(usize) -> Option<u16>,
) -> Option<WorldXy> {
    let tile = built.tiles.get(portal.tile as usize)?;
    let neighbour = built.tiles.get(portal.neighbour_tile as usize)?;
    let side = seam_side(tile, neighbour)?;
    let (cols, rows) = (u32::from(tile.cols), u32::from(tile.rows));
    let cell = |a: u32| -> Option<(u32, u32)> {
        let (c, r) = match side {
            Side::East => (cols.checked_sub(1)?, a),
            Side::West => (0, a),
            Side::North => (a, 0),
            Side::South => (a, rows.checked_sub(1)?),
        };
        (c < cols && r < rows).then_some((c, r))
    };
    let depths: Vec<Option<u16>> = (portal.tile_start..portal.tile_end)
        .map(|a| {
            let (c, r) = cell(u32::from(a))?;
            depth_min_at(super::bands::global_index(tile, c, r))
                .filter(|&d| d != super::format::DEPTH_NO_COVERAGE)
        })
        .collect();
    let Some(best) = depths.iter().flatten().copied().max() else {
        return portal_crossing_point(built, portal);
    };
    // Longest run at `best`; first one on a tie (deterministic).
    let (mut run_start, mut run_len, mut cur_start, mut cur_len) = (0usize, 0usize, 0usize, 0usize);
    for (i, d) in depths.iter().enumerate() {
        if *d == Some(best) {
            if cur_len == 0 {
                cur_start = i;
            }
            cur_len += 1;
            if cur_len > run_len {
                run_start = cur_start;
                run_len = cur_len;
            }
        } else {
            cur_len = 0;
        }
    }
    let a = portal.tile_start + (run_start + run_len / 2) as u16;
    let (lo, hi) = along_range(tile, side, a, a + 1);
    let (x, y) = SeamAxis::of(side).col_row(seam_coord(tile, side), (lo + hi) / 2);
    let clamp = |v: i64| v.clamp(i32::MIN as i64, i32::MAX as i64) as i32;
    Some(WorldXy::new(clamp(x), clamp(y)))
}

/// One portal's own local raster: `blocked` at the finer of the two
/// tiles' cell sizes, indexed `along * across_n + across`.
struct WidthWindow {
    axis: SeamAxis,
    /// World coordinate of the window's first cell, per axis role.
    across0: i64,
    along0: i64,
    /// World units per window cell — the finer tile's `cell_world`.
    cell_world: i64,
    across_n: i64,
    along_n: i64,
    blocked: Vec<bool>,
}

impl WidthWindow {
    /// Everything blocked to start with; only a tile that covers a window cell and calls
    /// it navigable opens it.
    fn new(
        axis: SeamAxis,
        across0: i64,
        along0: i64,
        cell_world: i64,
        across_n: i64,
        along_n: i64,
    ) -> WidthWindow {
        WidthWindow {
            axis,
            across0,
            along0,
            cell_world,
            across_n,
            along_n,
            blocked: vec![true; (across_n * along_n) as usize],
        }
    }

    /// Free every window cell that `tile` covers wholly and labels with `component`.
    ///
    /// Exact, not resampled: on the shared lattice a fine window cell nests inside
    /// exactly one of `tile`'s cells. The `span_lo`/`span_hi` ceil/floor pair keeps a
    /// partially covered cell, which only a corrupt file can produce, blocked.
    fn mark_navigable(&mut self, tile: &TileEntry, cells: &dyn TileCells, component: u32) {
        let cw = i64::from(tile.cell_world);
        if cw <= 0 || component == NO_COMPONENT {
            return;
        }
        let (a_min, a_max, l_min, l_max) = self.axis.tile_bounds(tile);
        let i_lo = span_lo(a_min - self.across0, self.cell_world).clamp(0, self.across_n);
        let i_hi = span_hi(a_max - self.across0, self.cell_world).clamp(0, self.across_n);
        let j_lo = span_lo(l_min - self.along0, self.cell_world).clamp(0, self.along_n);
        let j_hi = span_hi(l_max - self.along0, self.cell_world).clamp(0, self.along_n);
        if i_lo >= i_hi || j_lo >= j_hi {
            return;
        }
        // The across index into `tile` is the same for every row, so it is resolved once
        // per column here.
        let across_idx: Vec<i64> = (i_lo..i_hi)
            .map(|i| (self.across0 + i * self.cell_world - a_min).div_euclid(cw))
            .collect();
        for j in j_lo..j_hi {
            let along_idx = (self.along0 + j * self.cell_world - l_min).div_euclid(cw);
            for (k, i) in (i_lo..i_hi).enumerate() {
                let (col, row) = self.axis.col_row(across_idx[k], along_idx);
                if !tile.in_range(col, row) {
                    continue;
                }
                if cells.label(tile.index(col as u32, row as u32)) == component {
                    self.blocked[(j * self.across_n + i) as usize] = false;
                }
            }
        }
    }
}

/// First window cell index whose own cell lies entirely at or past
/// `delta` world units (ceiling division).
fn span_lo(delta: i64, cell: i64) -> i64 {
    delta.div_euclid(cell) + i64::from(delta.rem_euclid(cell) != 0)
}

/// One past the last window cell index whose own cell ends at or before
/// `delta` world units (floor division).
fn span_hi(delta: i64, cell: i64) -> i64 {
    delta.div_euclid(cell)
}

/// [`Portal::min_horizontal_width_dm`] for one group; the module docs have the design.
fn portal_width_dm(ctx: &RunCtx, g: &OpenGroup) -> u16 {
    let (tile, neighbour) = (ctx.tile, ctx.neighbour);
    // The finer of the two tiles sets the window's resolution (design point 4).
    let (finer, coarser) = if tile.cell_world <= neighbour.cell_world {
        (tile, neighbour)
    } else {
        (neighbour, tile)
    };
    let fine_cw = i64::from(finer.cell_world);
    // `rung` comes unvalidated from the file, so use the checked lookup. Both tiles are
    // checked, or a seam's two directions would disagree on the same corrupt file.
    let (Some(cell_m), Some(_)) = (finer.cell_size_m_checked(), coarser.cell_size_m_checked())
    else {
        return 0;
    };
    if fine_cw <= 0 || !cell_m.is_finite() || cell_m <= 0.0 {
        return 0;
    }

    let axis = SeamAxis::of(ctx.run.side);
    let seam = seam_coord(tile, ctx.run.side);
    // The crossing's extent is what both sides' member cells cover, the same ground
    // whichever direction this portal is. It gives both directions the same
    // `along_cells`, and so the same margin and cap.
    let (t_lo, t_hi) = along_range(tile, ctx.run.side, g.tile_start, g.tile_end);
    let (n_lo, n_hi) = along_range(
        neighbour,
        ctx.neighbour_side,
        g.neighbour_start,
        g.neighbour_end,
    );
    let lo = t_lo.max(n_lo);
    let hi = t_hi.min(n_hi);
    let along_cells = (hi - lo).div_euclid(fine_cw);
    if along_cells <= 0 {
        return 0;
    }

    let margin = along_cells.clamp(WIDTH_MARGIN_MIN_CELLS, WIDTH_MARGIN_MAX_CELLS);
    let across_n = 2 * margin;
    let along_n = along_cells + 2 * margin;
    if across_n.saturating_mul(along_n) > WIDTH_WINDOW_MAX_CELLS {
        return 0;
    }
    let mut window = WidthWindow::new(
        axis,
        seam - margin * fine_cw,
        lo - margin * fine_cw,
        fine_cw,
        across_n,
        along_n,
    );
    window.mark_navigable(tile, ctx.tile_cells, g.component);
    window.mark_navigable(neighbour, ctx.neighbour_cells, g.component);

    // The truncated clearance, in metres. The window contains every blocked cell within
    // `reach` cells of a crossing cell (one cell is lost because it is centred on the
    // seam), so capping there keeps the reading a true lower bound.
    //
    // Derived from `across_n`, not from `margin`, so changing the window's size changes
    // the cap with it.
    let reach = (across_n / 2 - 1) as f64;
    let cap_m = (reach - CELL_HALF_DIAGONAL).max(0.0) * cell_m;
    let radius_m = match DistanceField::from_blocked(
        window.across_n as u32,
        window.along_n as u32,
        &window.blocked,
    ) {
        // Nothing blocked in the whole window: at least the cap.
        None => cap_m,
        Some(field) => {
            let mut best = 0.0f64;
            for along in margin..(margin + along_cells) {
                // Both cell lines either side of the seam, so the seam's two directional
                // portals read the same.
                for across in [margin - 1, margin] {
                    let d = field.dist_m(across as i32, along as i32, cell_m);
                    let r = (d - CELL_HALF_DIAGONAL * cell_m).clamp(0.0, cap_m);
                    if r > best {
                        best = r;
                    }
                }
            }
            best
        }
    };

    // Diameter, not radius: the disc's width is what a hull has to fit through.
    // Saturates at `u16::MAX`, and is floored rather than rounded so it is never too
    // generous.
    let width_dm = 2.0 * radius_m * f64::from(DEPTH_UNIT_DM_PER_M);
    width_dm.floor().clamp(0.0, f64::from(u16::MAX)) as u16
}

/// Does either side of a crossing pair carry `bit`? Out of range reads as absent (see
/// [`TileCells::flags`]).
fn has_flag(a: &dyn TileCells, b: &dyn TileCells, a_local: usize, b_local: usize, bit: u8) -> bool {
    a.flags(a_local) & bit != 0 || b.flags(b_local) & bit != 0
}

// ---------------------------------------------------------------------------
// The on-disk form: SectionKind::Portals, one section per band
// ---------------------------------------------------------------------------

/// Portal record flag bit 0 — [`Portal::touches_fairway`].
const PORTAL_FLAG_FAIRWAY: u8 = 1 << 0;
/// Portal record flag bit 1 — [`Portal::touches_tss`].
const PORTAL_FLAG_TSS: u8 = 1 << 1;

/// Serialized size of one [`Portal`], bytes.
///
/// ```text
/// off  len  field
/// 0    4  id                       u32
/// 4    4  component                u32
/// 8    4  tile                     u32
/// 12    4  neighbour_tile           u32
/// 16    2  tile_start               u16
/// 18    2  tile_end                 u16
/// 20    2  neighbour_start          u16
/// 22    2  neighbour_end            u16
/// 24    2  max_draft_dm             u16
/// 26    2  min_horizontal_width_dm  u16
/// 28    1  portal_flags             u8   touches_fairway / touches_tss
/// 29    3  piece | neighbour_piece << 12    two 12-bit fields
/// 32    8  lower_bound_cost_mm      i64
/// ```
///
/// Fields are grouped by width so each is naturally aligned. Adding a field is a
/// [`super::format::ArtifactVersions::schema_version`] bump;
/// `a_portal_record_covers_every_field_of_the_struct` fails if it is left out here.
pub const PORTAL_RECORD_LEN: usize = 40;

/// Fixed header length of a [`super::format::SectionKind::Portals`]
/// payload — [`BandTag`], then the record table's own `(count, stride)`
/// header, exactly [`super::field::encode_tile_index`]'s shape.
const PORTALS_HEADER_LEN: usize = BAND_TAG_LEN + 8;

impl Portal {
    fn to_bytes(self) -> [u8; PORTAL_RECORD_LEN] {
        let mut b = [0u8; PORTAL_RECORD_LEN];
        b[0..4].copy_from_slice(&self.id.to_le_bytes());
        b[4..8].copy_from_slice(&self.component.to_le_bytes());
        b[8..12].copy_from_slice(&self.tile.to_le_bytes());
        b[12..16].copy_from_slice(&self.neighbour_tile.to_le_bytes());
        b[16..18].copy_from_slice(&self.tile_start.to_le_bytes());
        b[18..20].copy_from_slice(&self.tile_end.to_le_bytes());
        b[20..22].copy_from_slice(&self.neighbour_start.to_le_bytes());
        b[22..24].copy_from_slice(&self.neighbour_end.to_le_bytes());
        b[24..26].copy_from_slice(&self.max_draft_dm.to_le_bytes());
        b[26..28].copy_from_slice(&self.min_horizontal_width_dm.to_le_bytes());
        let mut portal_flags = 0u8;
        if self.touches_fairway {
            portal_flags |= PORTAL_FLAG_FAIRWAY;
        }
        if self.touches_tss {
            portal_flags |= PORTAL_FLAG_TSS;
        }
        b[28] = portal_flags;
        // 29..32: piece and neighbour_piece, 12 bits each, little-endian.
        let pieces =
            u32::from(self.piece & MAX_PIECE) | (u32::from(self.neighbour_piece & MAX_PIECE) << 12);
        b[29..32].copy_from_slice(&pieces.to_le_bytes()[..3]);
        b[32..40].copy_from_slice(&self.lower_bound_cost_mm.to_le_bytes());
        b
    }

    /// Parse one record. `None` only on a short slice. Unknown `portal_flags` bits are
    /// ignored, so a newer build's file stays readable.
    fn parse(b: &[u8]) -> Option<Portal> {
        let b = b.get(..PORTAL_RECORD_LEN)?;
        let u32_at = |o: usize| u32::from_le_bytes(b[o..o + 4].try_into().unwrap());
        let u16_at = |o: usize| u16::from_le_bytes(b[o..o + 2].try_into().unwrap());
        Some(Portal {
            id: u32_at(0),
            component: u32_at(4),
            tile: u32_at(8),
            neighbour_tile: u32_at(12),
            tile_start: u16_at(16),
            tile_end: u16_at(18),
            neighbour_start: u16_at(20),
            neighbour_end: u16_at(22),
            max_draft_dm: u16_at(24),
            min_horizontal_width_dm: u16_at(26),
            touches_fairway: b[28] & PORTAL_FLAG_FAIRWAY != 0,
            touches_tss: b[28] & PORTAL_FLAG_TSS != 0,
            piece: ((u32::from(b[29]) | (u32::from(b[30]) << 8) | (u32::from(b[31]) << 16)) & 0xFFF)
                as u16,
            neighbour_piece: ((u32::from(b[30]) >> 4) | (u32::from(b[31]) << 4)) as u16,
            lower_bound_cost_mm: i64::from_le_bytes(b[32..40].try_into().unwrap()),
        })
    }
}

/// Serialize `portals` as the per-band [`super::format::SectionKind::Portals`] payload
/// for `tag`'s band, in `portals`' own (canonical, id-ascending) order.
///
/// ```text
/// off  len  field
///   0    8  BandTag
///   8    4  count   u32  portal records
///  12    4  stride  u32  bytes per record (PORTAL_RECORD_LEN today)
///  16  ...  records: count * stride
/// ```
///
/// The stride lets a reader with an older [`PORTAL_RECORD_LEN`] walk a newer file's
/// table.
pub fn encode_portals(tag: BandTag, portals: &[Portal]) -> Vec<u8> {
    let mut out = Vec::with_capacity(PORTALS_HEADER_LEN + portals.len() * PORTAL_RECORD_LEN);
    out.extend_from_slice(&tag.to_bytes());
    out.extend_from_slice(&(portals.len() as u32).to_le_bytes());
    out.extend_from_slice(&(PORTAL_RECORD_LEN as u32).to_le_bytes());
    for p in portals {
        out.extend_from_slice(&p.to_bytes());
    }
    out
}

/// Parse a per-band [`SectionKind::Portals`] payload.
///
/// `None` on a structurally impossible payload: short header, a stride below
/// [`PORTAL_RECORD_LEN`], or a truncated record table. An out-of-range `tile` or
/// `component` decodes fine and is caught where it is used
/// ([`super::query::topology_route_with`]).
///
/// [`SectionKind::Portals`]: super::format::SectionKind::Portals
pub fn decode_portals(bytes: &[u8]) -> Option<Vec<Portal>> {
    let head = bytes.get(..PORTALS_HEADER_LEN)?;
    let count = u32::from_le_bytes(head[8..12].try_into().unwrap()) as usize;
    let stride = u32::from_le_bytes(head[12..16].try_into().unwrap()) as usize;
    if stride < PORTAL_RECORD_LEN {
        return None;
    }
    let need = count.checked_mul(stride)?.checked_add(PORTALS_HEADER_LEN)?;
    if bytes.len() < need {
        return None;
    }
    let mut out = Vec::with_capacity(count);
    for i in 0..count {
        let at = PORTALS_HEADER_LEN + i * stride;
        out.push(Portal::parse(&bytes[at..at + stride])?);
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::coords::lat_lon_to_world;
    use crate::mivnav::bands::global_index;
    use crate::mivnav::field::{RegionLattice, TileEntry, TILE_CELLS};
    use crate::mivnav::stitch::compute_stitch;
    use crate::mivnav::topology::label_band;

    const LAT: f64 = 54.0;
    const LON: f64 = 11.0;

    fn lattice() -> RegionLattice {
        RegionLattice::for_region(crate::coords::Extent::new(
            lat_lon_to_world(LAT, LON - 0.05).x,
            lat_lon_to_world(LAT, LON + 0.05).x,
            lat_lon_to_world(LAT + 0.05, LON).y,
            lat_lon_to_world(LAT - 0.05, LON).y,
        ))
    }

    /// Two same-rung tiles, west/east, `n` cells each; `blocked_rows`
    /// (rows, 0-indexed) are `FLAG_LAND` in both tiles at the seam
    /// column, splitting the boundary into navigable runs.
    fn two_tiles_with_gaps(blocked_rows: &[u16]) -> BuiltRegion {
        use super::super::format::FLAG_LAND;
        let l = lattice();
        let p = lat_lon_to_world(LAT, LON);
        let west = l.tile_at(3, p.x, p.y);
        let east = TileEntry {
            origin_x: west.origin_x + i32::from(west.cols) * west.cell_world,
            ..west
        };
        let n = west.cell_count();
        let cells = TILE_CELLS;
        assert_eq!(cells, west.cols as u32);

        let mut west_t = west;
        west_t.payload_offset = 0;
        let mut east_t = east;
        east_t.payload_offset = n as u64;

        let mut flags = vec![0u8; n * 2];
        for &row in blocked_rows {
            let wi = global_index(&west_t, u32::from(west_t.cols) - 1, u32::from(row));
            let ei = global_index(&east_t, 0, u32::from(row));
            flags[wi] = FLAG_LAND;
            flags[ei] = FLAG_LAND;
        }
        let depth_min = vec![50u16; n * 2];
        let depth_max = vec![100u16; n * 2];
        let stitch = compute_stitch(&[west_t, east_t]);

        BuiltRegion {
            tiles: vec![west_t, east_t],
            depth_min,
            depth_max,
            flags,
            stitch,
            report: Default::default(),
        }
    }

    #[test]
    fn a_route_crosses_a_portal_at_its_deepest_cells_not_its_middle() {
        // A channel along one side of the seam, shallow margins elsewhere: the crossing
        // point must be the channel's middle, not the seam's.
        let b = two_tiles_with_gaps(&[]);
        let comps = label_band(&b, 0.1);
        let portals = detect_portals(&b, &comps);
        let p = portals.iter().find(|p| p.tile == 0).unwrap();
        let west = b.tiles[0];
        let deep_rows = 20u32..30;
        let depth = |g: usize| -> Option<u16> {
            let row = (g - west.payload_offset as usize) as u32 / u32::from(west.cols);
            Some(if deep_rows.contains(&row) { 80 } else { 10 })
        };
        let at = portal_deep_point(&b, p, &depth).unwrap();
        let (_, row) = west.cell_of(WorldXy::new(at.x - 1, at.y)).unwrap();
        assert!(
            deep_rows.contains(&row),
            "crossing at row {row}, channel is rows 20..30"
        );
        let mid = portal_crossing_point(&b, p).unwrap();
        let (_, mid_row) = west.cell_of(WorldXy::new(mid.x - 1, mid.y)).unwrap();
        assert!(
            !deep_rows.contains(&mid_row),
            "fixture: the plain middle is NOT in the channel"
        );
    }

    #[test]
    fn a_tile_split_by_land_gives_its_crossings_different_pieces() {
        // A full-width land row across the WEST tile only: its seam
        // crossing splits in two (above / below), and those sit in two
        // pieces of the west tile, but one piece of the open east tile.
        use super::super::format::FLAG_LAND;
        let wall = 100u32;
        let mut b = two_tiles_with_gaps(&[wall as u16]);
        let west = b.tiles[0];
        for col in 0..u32::from(west.cols) {
            b.flags[global_index(&west, col, wall)] = FLAG_LAND;
        }
        let comps = label_band(&b, 0.1);
        let portals = detect_portals(&b, &comps);
        let west_side: Vec<_> = portals.iter().filter(|p| p.tile == 0).collect();
        assert_eq!(west_side.len(), 2, "the seam splits at the wall");
        assert_ne!(
            west_side[0].piece, west_side[1].piece,
            "the wall splits the west tile"
        );
        assert_eq!(
            west_side[0].neighbour_piece, west_side[1].neighbour_piece,
            "the east tile is one piece"
        );
    }

    #[test]
    fn a_fully_open_seam_is_one_portal_spanning_the_whole_edge() {
        let built = two_tiles_with_gaps(&[]);
        let comps = label_band(&built, 5.0);
        let portals = detect_portals(&built, &comps);
        // Bidirectional, exactly like `built.stitch` itself — one seam,
        // one portal per direction.
        assert_eq!(portals.len(), 2);
        let west_side: Vec<_> = portals.iter().filter(|p| p.tile == 0).collect();
        assert_eq!(west_side.len(), 1);
        let p = west_side[0];
        assert_eq!((p.tile_start, p.tile_end), (0, built.tiles[0].rows));
        assert_eq!(p.max_draft_dm, 100);
        assert!(p.lower_bound_cost_mm > 0);
    }

    #[test]
    fn portal_crossing_point_sits_on_the_shared_seam_within_the_crossing_span() {
        // Blocked rows 20..23 split the seam into two navigable runs, so there is more
        // than one crossing with a midpoint to place.
        let built = two_tiles_with_gaps(&[20, 21, 22]);
        let comps = label_band(&built, 5.0);
        let portals = detect_portals(&built, &comps);
        assert!(portals.len() >= 2, "the split seam must yield >1 crossing");
        let seam_x =
            built.tiles[0].origin_x + i32::from(built.tiles[0].cols) * built.tiles[0].cell_world;
        for p in &portals {
            let cx = portal_crossing_point(&built, p)
                .expect("edge-adjacent tiles always have a seam point");
            // West/East seam: the crossing sits exactly on the shared x.
            assert_eq!(cx.x, seam_x, "portal {} not on the seam line", p.id);
            // ...and its y is inside the crossing's own cell span.
            let tile = &built.tiles[p.tile as usize];
            let cw = i64::from(tile.cell_world);
            let lo = i64::from(tile.origin_y) + i64::from(p.tile_start) * cw;
            let hi = i64::from(tile.origin_y) + i64::from(p.tile_end) * cw;
            assert!(
                (lo..=hi).contains(&i64::from(cx.y)),
                "portal {} midpoint y {} outside its span [{lo}, {hi}]",
                p.id,
                cx.y
            );
        }
    }

    #[test]
    fn seam_side_returns_none_for_a_corner_touching_pair() {
        // A neighbour shifted a full tile both east and south shares only the SE corner
        // point with `west`, so `seam_side` must return `None`.
        let built = two_tiles_with_gaps(&[]);
        let west = built.tiles[0];
        let diag = TileEntry {
            origin_x: west.origin_x + i32::from(west.cols) * west.cell_world,
            origin_y: west.origin_y + i32::from(west.rows) * west.cell_world,
            ..west
        };
        assert_eq!(seam_side(&west, &diag), None);
        // The real east neighbour (edge-adjacent) still resolves.
        let east = TileEntry {
            origin_x: west.origin_x + i32::from(west.cols) * west.cell_world,
            ..west
        };
        assert_eq!(seam_side(&west, &east), Some(Side::East));
    }

    #[test]
    fn lower_bound_cost_mm_matches_the_shared_heuristic_formula_exactly() {
        use crate::routing::artifact::cost::{heuristic_mm, MIN_MULTIPLIER};
        let built = two_tiles_with_gaps(&[]);
        let comps = label_band(&built, 5.0);
        let portals = detect_portals(&built, &comps);
        let p = portals.iter().find(|p| p.tile == 0).unwrap();
        let a = &built.tiles[p.tile as usize];
        let b = &built.tiles[p.neighbour_tile as usize];
        let expected = heuristic_mm(a.centre_distance_m(b), MIN_MULTIPLIER);
        assert_eq!(
            p.lower_bound_cost_mm, expected,
            "must be the exact same formula shortcuts.rs's own lower_bound_mm uses, not an \
             approximation of it"
        );
    }

    #[test]
    fn lower_bound_cost_mm_is_symmetric_across_both_directions() {
        // Both directions of one seam must report the same lower bound.
        let built = two_tiles_with_gaps(&[]);
        let comps = label_band(&built, 5.0);
        let portals = detect_portals(&built, &comps);
        let forward = portals.iter().find(|p| p.tile == 0).unwrap();
        let backward = portals.iter().find(|p| p.tile == 1).unwrap();
        assert_eq!(forward.lower_bound_cost_mm, backward.lower_bound_cost_mm);
    }

    /// Three tiles of three different rungs in a row (finest, coarsest, medium), so the
    /// two seams have different lengths. On a two-tile or same-rung fixture a stale or
    /// transposed `(tile, neighbour)` pair would give the right number by accident.
    fn three_tiles_of_differing_rungs() -> BuiltRegion {
        let l = lattice();
        let p = lat_lon_to_world(LAT, LON);
        let cells = TILE_CELLS as u16;
        let middle = l.tile_at(4, p.x, p.y); // coarsest, centre
        let west_cell_world = l.cell_world(2); // finest
        let east_cell_world = l.cell_world(3); // medium

        let west = TileEntry {
            origin_x: middle.origin_x - i32::from(cells) * west_cell_world,
            origin_y: middle.origin_y,
            cell_world: west_cell_world,
            rung: 2,
            tile_flags: 0,
            cols: cells,
            rows: cells,
            triggers: 0,
            payload_offset: 0,
        };
        let n_west = west.cell_count();
        let middle = TileEntry {
            payload_offset: n_west as u64,
            ..middle
        };
        let n_middle = middle.cell_count();
        let east = TileEntry {
            origin_x: middle.origin_x + i32::from(middle.cols) * middle.cell_world,
            origin_y: middle.origin_y,
            cell_world: east_cell_world,
            rung: 3,
            tile_flags: 0,
            cols: cells,
            rows: cells,
            triggers: 0,
            payload_offset: (n_west + n_middle) as u64,
        };
        let n_east = east.cell_count();

        let n = n_west + n_middle + n_east;
        let tiles = vec![west, middle, east];
        let stitch = compute_stitch(&tiles);
        BuiltRegion {
            tiles,
            depth_min: vec![50u16; n],
            depth_max: vec![100u16; n],
            flags: vec![0u8; n],
            stitch,
            report: Default::default(),
        }
    }

    #[test]
    fn each_portal_gets_its_own_tile_pairs_distance_not_a_neighbours() {
        use crate::routing::artifact::cost::{heuristic_mm, MIN_MULTIPLIER};
        let built = three_tiles_of_differing_rungs();
        let comps = label_band(&built, 1.0);
        let portals = detect_portals(&built, &comps);

        let west_middle = portals
            .iter()
            .find(|p| p.tile == 0 && p.neighbour_tile == 1)
            .expect("west-middle portal must exist");
        let middle_east = portals
            .iter()
            .find(|p| p.tile == 1 && p.neighbour_tile == 2)
            .expect("middle-east portal must exist");

        let expected_wm = heuristic_mm(
            built.tiles[0].centre_distance_m(&built.tiles[1]),
            MIN_MULTIPLIER,
        );
        let expected_me = heuristic_mm(
            built.tiles[1].centre_distance_m(&built.tiles[2]),
            MIN_MULTIPLIER,
        );
        assert_ne!(
            expected_wm, expected_me,
            "sanity: this fixture's own two seams must have different real \
             distances, or this test cannot distinguish anything at all"
        );

        // Each portal must carry its own seam's distance, not the other one's.
        assert_eq!(west_middle.lower_bound_cost_mm, expected_wm);
        assert_eq!(middle_east.lower_bound_cost_mm, expected_me);
        assert_ne!(
            west_middle.lower_bound_cost_mm,
            middle_east.lower_bound_cost_mm
        );
    }

    #[test]
    fn a_blocked_row_splits_the_seam_into_two_portals() {
        let mid = (TILE_CELLS / 2) as u16;
        let built = two_tiles_with_gaps(&[mid]);
        let comps = label_band(&built, 5.0);
        let portals = detect_portals(&built, &comps);
        let west_side: Vec<_> = portals.iter().filter(|p| p.tile == 0).collect();
        assert_eq!(west_side.len(), 2, "one blocked row splits the seam in two");
        let total: u32 = west_side
            .iter()
            .map(|p| u32::from(p.tile_end - p.tile_start))
            .sum();
        assert_eq!(
            total,
            TILE_CELLS - 1,
            "every open row accounted for, the blocked one excluded"
        );
        for p in &west_side {
            assert!(!(p.tile_start..p.tile_end).contains(&mid));
        }
    }

    #[test]
    fn max_draft_is_the_deepest_crossing_point_not_the_shallowest() {
        // A channel with shallow margins: only one seam cell is deep. The portal must
        // report that cell, or a band that labels the channel connected could never use
        // it.
        let mut b = two_tiles_with_gaps(&[]);
        let (west, east) = (b.tiles[0], b.tiles[1]);
        for row in 0..u32::from(west.rows) {
            b.depth_max[global_index(&west, u32::from(west.cols) - 1, row)] = 15;
            b.depth_max[global_index(&east, 0, row)] = 15;
        }
        b.depth_max[global_index(&west, u32::from(west.cols) - 1, 3)] = 60;
        b.depth_max[global_index(&east, 0, 3)] = 60;
        let comps = label_band(&b, 0.1);
        let portals = detect_portals(&b, &comps);
        let west_side: Vec<_> = portals.iter().filter(|p| p.tile == 0).collect();
        assert_eq!(west_side.len(), 1);
        assert_eq!(
            west_side[0].max_draft_dm, 60,
            "the deep cell sets the ceiling"
        );
    }

    /// Two same-rung tiles, west/east, with one east-west channel of `open_rows` cut
    /// through solid land across the full width of both tiles. Unlike
    /// [`two_tiles_with_gaps`], which blocks only the seam column, this gives the
    /// channel real banks to measure a width against.
    fn two_tiles_with_a_channel(open_rows: std::ops::Range<u16>) -> BuiltRegion {
        two_tiles_with_channels(&[open_rows])
    }

    /// [`two_tiles_with_a_channel`] with several parallel channels
    /// through the same land.
    fn two_tiles_with_channels(open_rows: &[std::ops::Range<u16>]) -> BuiltRegion {
        two_tiles_with_channels_through_a_spit(open_rows, u16::MAX)
    }

    /// [`two_tiles_with_channels`], but the land between the channels reaches only
    /// `spit_cols` either side of the seam.
    ///
    /// With land across both tiles each channel is its own component, and the component
    /// label alone keeps them apart. Around a spit they are one component, so only the
    /// crossing's own extent does; that is what
    /// `a_wider_channel_nearby_never_leaks_into_this_crossings_own_width` checks.
    fn two_tiles_with_channels_through_a_spit(
        open_rows: &[std::ops::Range<u16>],
        spit_cols: u16,
    ) -> BuiltRegion {
        use super::super::format::FLAG_LAND;
        let l = lattice();
        let p = lat_lon_to_world(LAT, LON);
        let west = l.tile_at(3, p.x, p.y);
        let east = TileEntry {
            origin_x: west.origin_x + i32::from(west.cols) * west.cell_world,
            ..west
        };
        let n = west.cell_count();
        let mut west_t = west;
        west_t.payload_offset = 0;
        let mut east_t = east;
        east_t.payload_offset = n as u64;

        let mut flags = vec![0u8; n * 2];
        for (t, west_side) in [(&west_t, true), (&east_t, false)] {
            let reach = u32::from(spit_cols).min(u32::from(t.cols));
            for row in 0..u32::from(t.rows) {
                if open_rows.iter().any(|r| r.contains(&(row as u16))) {
                    continue;
                }
                // Land only within `reach` of the shared seam: the west tile's last
                // columns, the east tile's first ones.
                let cols = if west_side {
                    (u32::from(t.cols) - reach)..u32::from(t.cols)
                } else {
                    0..reach
                };
                for col in cols {
                    flags[global_index(t, col, row)] = FLAG_LAND;
                }
            }
        }
        let stitch = compute_stitch(&[west_t, east_t]);
        BuiltRegion {
            tiles: vec![west_t, east_t],
            depth_min: vec![50u16; n * 2],
            depth_max: vec![100u16; n * 2],
            flags,
            stitch,
            report: Default::default(),
        }
    }

    /// Metres per cell of the same rung-3 tiles every same-rung fixture
    /// in this file uses.
    fn fixture_cell_m() -> f64 {
        lattice().tile_at(3, 0, 0).cell_size_m()
    }

    #[test]
    fn a_wide_open_seam_measures_the_window_saturated_width() {
        let built = two_tiles_with_gaps(&[]);
        let comps = label_band(&built, 5.0);
        let portals = detect_portals(&built, &comps);
        let p = portals.iter().find(|p| p.tile == 0).unwrap();
        // Nothing narrows this seam, so the measurement saturates. Asserted as the exact
        // saturation value, so a window-size change shows up here. The `- 1 -
        // CELL_HALF_DIAGONAL` is explained in the module docs.
        let expected_dm = 2.0
            * (WIDTH_MARGIN_MAX_CELLS as f64 - 1.0 - CELL_HALF_DIAGONAL)
            * fixture_cell_m()
            * 10.0;
        assert!(
            (f64::from(p.min_horizontal_width_dm) - expected_dm).abs() <= 1.0,
            "an unobstructed seam must report the saturated window width (~{expected_dm} dm), \
             got {} dm",
            p.min_horizontal_width_dm
        );
        assert!(
            p.min_horizontal_width_dm
                < (2.0 * WIDTH_MARGIN_MAX_CELLS as f64 * fixture_cell_m() * 10.0) as u16,
            "even saturated, the reading must stay under the window's own raw margin — a \
             saturated value is a LOWER bound on the real width, not the window's size"
        );
    }

    #[test]
    fn a_channel_between_two_banks_measures_about_its_real_charted_width() {
        let cell_m = fixture_cell_m();
        for rows in [5u16, 15] {
            let mid = (TILE_CELLS / 2) as u16;
            let built = two_tiles_with_a_channel(mid..mid + rows);
            let comps = label_band(&built, 5.0);
            let portals = detect_portals(&built, &comps);
            let p = portals
                .iter()
                .find(|p| p.tile == 0)
                .expect("the channel crosses the seam");
            let real_m = f64::from(rows) * cell_m;
            let measured_m = f64::from(p.min_horizontal_width_dm) / 10.0;
            // Never too generous: the answer lands just under the charted width, by less
            // than one cell either side of the channel.
            assert!(
                measured_m <= real_m && measured_m >= real_m - 2.0 * cell_m,
                "{rows}-cell channel ({real_m} m) measured {measured_m} m — must be just \
                 under the real width, never over it"
            );
        }
    }

    #[test]
    fn a_narrow_channel_measures_far_narrower_than_a_wide_open_seam() {
        // A wider channel must give a larger number.
        let mid = (TILE_CELLS / 2) as u16;
        let narrow = {
            let built = two_tiles_with_a_channel(mid..mid + 3);
            let comps = label_band(&built, 5.0);
            detect_portals(&built, &comps)
                .into_iter()
                .find(|p| p.tile == 0)
                .unwrap()
                .min_horizontal_width_dm
        };
        let open = {
            let built = two_tiles_with_gaps(&[]);
            let comps = label_band(&built, 5.0);
            detect_portals(&built, &comps)
                .into_iter()
                .find(|p| p.tile == 0)
                .unwrap()
                .min_horizontal_width_dm
        };
        assert!(
            u32::from(narrow) * 10 < u32::from(open),
            "a 3-cell channel ({narrow} dm) must measure an order of magnitude narrower \
             than an unobstructed seam ({open} dm)"
        );
    }

    #[test]
    fn a_marginal_width_portal_is_still_emitted_never_dropped() {
        // A one-cell crossing must still be a portal, with a measured width: marginal
        // widths are flagged for refinement, not rejected.
        let mid = (TILE_CELLS / 2) as u16;
        let built = two_tiles_with_a_channel(mid..mid + 1);
        let comps = label_band(&built, 5.0);
        let portals = detect_portals(&built, &comps);
        let p = portals
            .iter()
            .find(|p| p.tile == 0)
            .expect("a one-cell channel is still a real crossing");
        assert_eq!((p.tile_start, p.tile_end), (mid, mid + 1));
        assert!(
            p.min_horizontal_width_dm < (fixture_cell_m() * 10.0) as u16,
            "a one-cell channel must measure under one cell wide, not be filtered out or \
             rounded up: got {} dm",
            p.min_horizontal_width_dm
        );
    }

    /// [`two_tiles_with_a_channel`], transposed: two same-rung tiles stacked
    /// north/south, with a north-south channel of `open_cols` cut through solid land.
    fn stacked_tiles_with_a_channel(open_cols: std::ops::Range<u16>) -> BuiltRegion {
        use super::super::format::FLAG_LAND;
        let l = lattice();
        let p = lat_lon_to_world(LAT, LON);
        let north = l.tile_at(3, p.x, p.y);
        // World y grows southward, so the southern tile's origin is the northern one's
        // plus its height.
        let south = TileEntry {
            origin_y: north.origin_y + i32::from(north.rows) * north.cell_world,
            ..north
        };
        let n = north.cell_count();
        let mut north_t = north;
        north_t.payload_offset = 0;
        let mut south_t = south;
        south_t.payload_offset = n as u64;

        let mut flags = vec![0u8; n * 2];
        for t in [&north_t, &south_t] {
            for col in 0..u32::from(t.cols) {
                if open_cols.contains(&(col as u16)) {
                    continue;
                }
                for row in 0..u32::from(t.rows) {
                    flags[global_index(t, col, row)] = FLAG_LAND;
                }
            }
        }
        let stitch = compute_stitch(&[north_t, south_t]);
        BuiltRegion {
            tiles: vec![north_t, south_t],
            depth_min: vec![50u16; n * 2],
            depth_max: vec![100u16; n * 2],
            flags,
            stitch,
            report: Default::default(),
        }
    }

    #[test]
    fn a_north_south_seam_measures_the_same_channel_identically() {
        // Covers `SeamAxis::AcrossY`: the same channel measured on a vertical and on a
        // horizontal seam must give the identical number.
        let mid = (TILE_CELLS / 2) as u16;
        for width in [3u16, 9] {
            let east_west = {
                let built = two_tiles_with_a_channel(mid..mid + width);
                let comps = label_band(&built, 5.0);
                detect_portals(&built, &comps)
                    .into_iter()
                    .find(|p| p.tile == 0)
                    .expect("the east-west channel crosses its seam")
                    .min_horizontal_width_dm
            };
            let north_south = {
                let built = stacked_tiles_with_a_channel(mid..mid + width);
                let comps = label_band(&built, 5.0);
                detect_portals(&built, &comps)
                    .into_iter()
                    .find(|p| p.tile == 0)
                    .expect("the north-south channel crosses its seam")
                    .min_horizontal_width_dm
            };
            assert_eq!(
                east_west, north_south,
                "a {width}-cell channel must measure the same across a North/South seam as \
                 across a West/East one"
            );
            assert!(north_south > 0);
        }
    }

    #[test]
    fn the_width_is_read_at_the_seam_not_a_cell_deeper_into_a_tile() {
        use super::super::format::FLAG_LAND;
        // A quay wall parallel to the seam, one cell inside the western tile. The whole
        // seam stays navigable, but the widest disc on the crossing is bounded by that
        // wall two cells away. Pins which cell lines are read (design point 2); every
        // other fixture here is symmetric about its seam.
        let mut built = two_tiles_with_gaps(&[]);
        let west = built.tiles[0];
        let wall_col = u32::from(west.cols) - 2;
        for row in 0..u32::from(west.rows) {
            built.flags[global_index(&west, wall_col, row)] = FLAG_LAND;
        }
        let comps = label_band(&built, 5.0);
        let portals = detect_portals(&built, &comps);
        let p = portals
            .iter()
            .find(|p| p.tile == 0)
            .expect("a one-cell-wide strip along the seam is still a real crossing");
        assert_eq!((p.tile_start, p.tile_end), (0, west.rows));

        let cell_m = fixture_cell_m();
        let at_the_seam_dm = 2.0 * (2.0 - CELL_HALF_DIAGONAL) * cell_m * 10.0;
        let one_cell_deeper_dm = 2.0 * (3.0 - CELL_HALF_DIAGONAL) * cell_m * 10.0;
        assert!(
            (f64::from(p.min_horizontal_width_dm) - at_the_seam_dm).abs() <= 1.0,
            "expected the crossing's own clearance (~{at_the_seam_dm} dm), got {} dm — \
             ~{one_cell_deeper_dm} dm would mean the read moved a cell off the seam",
            p.min_horizontal_width_dm
        );
    }

    #[test]
    fn a_wider_channel_nearby_never_leaks_into_this_crossings_own_width() {
        // Two parallel channels close enough that the narrow one's window reaches into
        // the wide one's water. Each portal must report its own crossing.
        let narrow_rows = 100u16..103;
        let wide_rows = 106u16..120;
        // A spit, not a full-width coast: see `two_tiles_with_channels_through_a_spit`.
        // 16 columns is twice the window's margin, so the window sees solid land either
        // side of the crossing.
        let built =
            two_tiles_with_channels_through_a_spit(&[narrow_rows.clone(), wide_rows.clone()], 16);
        let comps = label_band(&built, 5.0);
        let portals = detect_portals(&built, &comps);
        let west: Vec<_> = portals.iter().filter(|p| p.tile == 0).collect();
        assert_eq!(west.len(), 2, "two channels, two crossings");

        let narrow = west
            .iter()
            .find(|p| p.tile_start == narrow_rows.start)
            .expect("the narrow crossing");
        let wide = west
            .iter()
            .find(|p| p.tile_start == wide_rows.start)
            .expect("the wide crossing");
        let cell_m = fixture_cell_m();
        let narrow_expect_dm = 2.0 * (2.0 - CELL_HALF_DIAGONAL) * cell_m * 10.0;
        assert!(
            (f64::from(narrow.min_horizontal_width_dm) - narrow_expect_dm).abs() <= 1.0,
            "the 3-cell crossing must measure its own ~{narrow_expect_dm} dm, not borrow the \
             14-cell channel {} cells away: got {} dm",
            wide_rows.start - narrow_rows.end,
            narrow.min_horizontal_width_dm
        );
        assert!(
            wide.min_horizontal_width_dm > narrow.min_horizontal_width_dm * 2,
            "and the wide crossing, measured from the same fixture, must still read wide"
        );
    }

    #[test]
    fn span_lo_and_span_hi_are_ceil_and_floor_including_below_the_window_origin() {
        // These keep a partially covered window cell blocked. Tested directly, because
        // only a corrupted file could produce one.
        assert_eq!(span_lo(0, 10), 0);
        assert_eq!(span_lo(1, 10), 1, "a cell starting mid-tile is not covered");
        assert_eq!(span_lo(10, 10), 1);
        assert_eq!(span_lo(11, 10), 2);
        // Negative deltas: a tile whose bounds start before the window's origin, the
        // ordinary case for the near side of a seam.
        assert_eq!(span_lo(-10, 10), -1);
        assert_eq!(span_lo(-9, 10), 0, "ceil, not truncation toward zero");
        assert_eq!(span_hi(0, 10), 0);
        assert_eq!(span_hi(9, 10), 0, "a cell ending mid-tile is not covered");
        assert_eq!(span_hi(10, 10), 1);
        assert_eq!(span_hi(-1, 10), -1, "floor, not truncation toward zero");
    }

    #[test]
    fn a_rung_outside_the_resolution_ladder_measures_zero_instead_of_panicking() {
        // `TileEntry::parse` does not validate `rung`, so a corrupted tile index must
        // give "not measurable", not an out-of-bounds panic.
        let mut built = two_tiles_with_gaps(&[]);
        built.tiles[1].rung = 200;
        let comps = label_band(&built, 5.0);
        let portals = detect_portals(&built, &comps);
        assert_eq!(
            portals.len(),
            2,
            "the crossing itself is unaffected — only its width is unmeasurable"
        );
        for p in &portals {
            assert_eq!(
                p.min_horizontal_width_dm, 0,
                "both directions must report the same 'not measurable' answer: {p:?}"
            );
            assert_ne!(p.max_draft_dm, 0, "every other capacity field still works");
        }
    }

    #[test]
    fn both_directions_of_one_seam_measure_the_same_width() {
        // One physical channel, two directed portals: neither direction may read
        // differently.
        let mid = (TILE_CELLS / 2) as u16;
        for built in [
            two_tiles_with_a_channel(mid..mid + 7),
            two_tiles_with_gaps(&[]),
            // The two same-rung fixtures above are symmetric about their seam, so they
            // cannot tell which side is used. Here 3 fine rows are open against 2 coarse
            // ones, so the two sides cover different ground (fine 128..131, coarse
            // 128..132).
            fine_coarse_channel(128..131, 64..66),
        ] {
            let comps = label_band(&built, 5.0);
            let portals = detect_portals(&built, &comps);
            let forward = portals.iter().find(|p| p.tile == 0).unwrap();
            let backward = portals.iter().find(|p| p.tile == 1).unwrap();
            assert_eq!(
                forward.min_horizontal_width_dm,
                backward.min_horizontal_width_dm
            );
        }
    }

    /// A rung-3 (fine) tile west of a rung-4 (coarse) one, with an east-west channel cut
    /// through solid land: `open_fine` fine rows on one side, `open_coarse` coarse rows
    /// on the other. The ranges are independent, so the two sides can cover different
    /// ground.
    fn fine_coarse_channel(
        open_fine: std::ops::Range<u32>,
        open_coarse: std::ops::Range<u32>,
    ) -> BuiltRegion {
        use super::super::format::FLAG_LAND;
        let l = lattice();
        let p = lat_lon_to_world(LAT, LON);
        let cells = TILE_CELLS as u16;
        let coarse_t = l.tile_at(4, p.x, p.y);
        let fine_cell_world = l.cell_world(3);
        let mut fine = TileEntry {
            origin_x: coarse_t.origin_x - i32::from(cells) * fine_cell_world,
            origin_y: coarse_t.origin_y,
            cell_world: fine_cell_world,
            rung: 3,
            tile_flags: 0,
            cols: cells,
            rows: cells,
            triggers: 0,
            payload_offset: 0,
        };
        let mut coarse = coarse_t;
        fine.payload_offset = 0;
        coarse.payload_offset = fine.cell_count() as u64;

        let n = fine.cell_count() + coarse.cell_count();
        let mut flags = vec![0u8; n];
        for row in 0..u32::from(fine.rows) {
            if open_fine.contains(&row) {
                continue;
            }
            for col in 0..u32::from(fine.cols) {
                flags[global_index(&fine, col, row)] = FLAG_LAND;
            }
        }
        for row in 0..u32::from(coarse.rows) {
            if open_coarse.contains(&row) {
                continue;
            }
            for col in 0..u32::from(coarse.cols) {
                flags[global_index(&coarse, col, row)] = FLAG_LAND;
            }
        }
        let tiles = vec![fine, coarse];
        let stitch = compute_stitch(&tiles);
        BuiltRegion {
            tiles,
            depth_min: vec![50u16; n],
            depth_max: vec![100u16; n],
            flags,
            stitch,
            report: Default::default(),
        }
    }

    #[test]
    fn a_coarse_fine_seam_is_rasterized_at_the_finer_tiles_cell_size() {
        let open_fine: std::ops::Range<u32> = 128..132;
        let built = fine_coarse_channel(open_fine.clone(), 64..66);
        let comps = label_band(&built, 5.0);
        let portals = detect_portals(&built, &comps);
        let p = portals
            .iter()
            .find(|p| p.tile == 0)
            .expect("the channel crosses the seam");

        let fine_m = built.tiles[0].cell_size_m();
        let coarse_m = built.tiles[1].cell_size_m();
        let measured_m = f64::from(p.min_horizontal_width_dm) / 10.0;
        let real_m = f64::from(open_fine.end - open_fine.start) * fine_m;
        // The fine rasterization fits a disc of radius (2 - sqrt(2)/2) fine cells in
        // this channel; a coarse one only (1 - sqrt(2)/2) coarse cells, less than half
        // as wide.
        let fine_expect = 2.0 * (2.0 - std::f64::consts::SQRT_2 / 2.0) * fine_m;
        let coarse_expect = 2.0 * (1.0 - std::f64::consts::SQRT_2 / 2.0) * coarse_m;
        assert!(
            (measured_m - fine_expect).abs() < fine_m / 2.0,
            "expected the FINE tile's own {fine_m} m cells to set the window resolution \
             (~{fine_expect} m), got {measured_m} m"
        );
        assert!(
            measured_m > coarse_expect * 1.5,
            "a window rasterized at the COARSE {coarse_m} m cell would have reported \
             ~{coarse_expect} m — understating a fine tile's own hazard geometry is the \
             one direction this must never go"
        );
        assert!(measured_m <= real_m);
    }

    #[test]
    fn a_portal_touching_no_fairway_or_tss_cell_reports_neither() {
        let built = two_tiles_with_gaps(&[]);
        let comps = label_band(&built, 5.0);
        let portals = detect_portals(&built, &comps);
        assert!(portals.iter().all(|p| !p.touches_fairway && !p.touches_tss));
    }

    #[test]
    fn touches_fairway_and_touches_tss_are_ord_across_the_whole_crossing() {
        use super::super::format::{FLAG_FAIRWAY, FLAG_TSS};
        let built = {
            let mut b = two_tiles_with_gaps(&[]);
            // FLAG_FAIRWAY on one western seam cell, FLAG_TSS on a different one: the
            // flags must be or'd across every member pair.
            let fairway_i = global_index(&b.tiles[0], u32::from(b.tiles[0].cols) - 1, 0);
            let tss_i = global_index(&b.tiles[0], u32::from(b.tiles[0].cols) - 1, 1);
            b.flags[fairway_i] |= FLAG_FAIRWAY;
            b.flags[tss_i] |= FLAG_TSS;
            b
        };
        let comps = label_band(&built, 5.0);
        let portals = detect_portals(&built, &comps);
        let west_side: Vec<_> = portals.iter().filter(|p| p.tile == 0).collect();
        assert_eq!(
            west_side.len(),
            1,
            "neither flag blocks navigability, so this is still one portal"
        );
        assert!(west_side[0].touches_fairway);
        assert!(west_side[0].touches_tss);
    }

    #[test]
    fn a_neighbouring_portal_the_flagged_cells_never_touch_reports_neither() {
        // A blocked row splits the seam into two portals; flagging a cell in one half
        // must not leak onto the other.
        use super::super::format::FLAG_FAIRWAY;
        let mid = (TILE_CELLS / 2) as u16;
        let built = {
            let mut b = two_tiles_with_gaps(&[mid]);
            let i = global_index(&b.tiles[0], u32::from(b.tiles[0].cols) - 1, 0);
            b.flags[i] |= FLAG_FAIRWAY;
            b
        };
        let comps = label_band(&built, 5.0);
        let portals = detect_portals(&built, &comps);
        let west_side: Vec<_> = portals.iter().filter(|p| p.tile == 0).collect();
        assert_eq!(west_side.len(), 2);
        let flagged = west_side
            .iter()
            .find(|p| p.tile_start == 0)
            .expect("the row-0 portal must exist");
        let other = west_side
            .iter()
            .find(|p| p.tile_start != 0)
            .expect("the other half's portal must exist");
        assert!(flagged.touches_fairway);
        assert!(!other.touches_fairway);
    }

    #[test]
    fn portals_never_bridge_different_components() {
        // A hand-built, inconsistent `Components` where the two halves of the boundary
        // disagree about their component, which `label_band` never produces but
        // corrupted input might. Only the half that agrees may be connected.
        let built = two_tiles_with_gaps(&[]);
        let west = &built.tiles[0];
        let mid = u32::from(west.rows) / 2;
        let n = built.depth_min.len();
        let mut label = vec![0u32; n];
        // West rows [mid, rows) disagree with east, which stays entirely component 0.
        for row in mid..u32::from(west.rows) {
            label[global_index(west, u32::from(west.cols) - 1, row)] = 1;
        }
        let comps = Components { label, count: 2 };
        let portals = detect_portals(&built, &comps);

        let west_side: Vec<_> = portals.iter().filter(|p| p.tile == 0).collect();
        assert_eq!(
            west_side.len(),
            1,
            "only the agreeing half must produce a portal"
        );
        assert_eq!(
            (west_side[0].tile_start, west_side[0].tile_end),
            (0, mid as u16)
        );
        assert_eq!(west_side[0].component, 0);
        // The mismatched half produced nothing under either side's label.
        assert!(!portals
            .iter()
            .any(|p| p.tile == 0 && p.tile_start >= mid as u16));
    }

    #[test]
    fn canonical_ids_are_deterministic_and_ordered_by_lowest_member() {
        let mid = (TILE_CELLS / 2) as u16;
        let built = two_tiles_with_gaps(&[mid]);
        let comps = label_band(&built, 5.0);
        let first = detect_portals(&built, &comps);
        for _ in 0..2 {
            assert_eq!(detect_portals(&built, &comps), first);
        }
        // The lower-numbered portal must be the one starting at row 0.
        let lowest = first.iter().min_by_key(|p| p.tile_start).unwrap();
        assert_eq!(lowest.id, 0);
    }

    #[test]
    fn no_portals_at_all_when_the_whole_seam_is_blocked() {
        let all_rows: Vec<u16> = (0..TILE_CELLS as u16).collect();
        let built = two_tiles_with_gaps(&all_rows);
        let comps = label_band(&built, 5.0);
        let portals = detect_portals(&built, &comps);
        assert!(portals.is_empty());
    }

    /// A fine (rung 3) tile immediately west of a coarse (rung 4) one, exercising
    /// `expand()`'s grouped pairing (several fine cells per coarse cell).
    #[test]
    fn a_mid_run_block_splits_a_coarse_fine_seam_correctly() {
        use super::super::format::FLAG_LAND;
        let l = lattice();
        let p = lat_lon_to_world(LAT, LON);
        let coarse = l.tile_at(4, p.x, p.y);
        let fine_cell_world = l.cell_world(3);
        let cells = TILE_CELLS as u16;
        let mut fine = TileEntry {
            origin_x: coarse.origin_x - i32::from(cells) * fine_cell_world,
            origin_y: coarse.origin_y,
            cell_world: fine_cell_world,
            rung: 3,
            tile_flags: 0,
            cols: cells,
            rows: cells,
            triggers: 0,
            payload_offset: 0,
        };
        let mut coarse = coarse;
        coarse.payload_offset = fine.cell_count() as u64;
        let ratio = (coarse.cell_world / fine.cell_world) as u16;
        fine.payload_offset = 0;

        let n_fine = fine.cell_count();
        let n_coarse = coarse.cell_count();
        let mut flags = vec![0u8; n_fine + n_coarse];
        // Block one fine row in the middle of the seam, on both sides of the crossing it
        // falls in — the fine side directly, and the coarse cell it maps into (so the
        // coarse side loses navigability there too).
        let blocked_fine_row = fine.rows / 2;
        let blocked_coarse_row = blocked_fine_row / ratio;
        flags[global_index(&fine, u32::from(fine.cols) - 1, u32::from(blocked_fine_row))] =
            FLAG_LAND;
        flags[global_index(&coarse, 0, u32::from(blocked_coarse_row))] = FLAG_LAND;

        let depth_min = vec![50u16; n_fine + n_coarse];
        let depth_max = vec![100u16; n_fine + n_coarse];
        let stitch = compute_stitch(&[fine, coarse]);
        let built = BuiltRegion {
            tiles: vec![fine, coarse],
            depth_min,
            depth_max,
            flags,
            stitch,
            report: Default::default(),
        };
        let comps = label_band(&built, 5.0);
        let portals = detect_portals(&built, &comps);
        let fine_side: Vec<_> = portals.iter().filter(|p| p.tile == 0).collect();

        // The blocked coarse cell takes out `ratio` consecutive fine
        // rows' worth of crossing (every fine row mapping to that one
        // coarse cell loses its partner), splitting the seam into (at
        // most) two portals either side of that gap.
        assert!(
            fine_side.len() == 2 || fine_side.len() == 1,
            "expected one or two portals depending on where the block falls, got {}: {fine_side:?}",
            fine_side.len()
        );
        let blocked_coarse_start = blocked_coarse_row * ratio;
        let blocked_coarse_end = blocked_coarse_start + ratio;
        for p in &fine_side {
            let overlaps_block =
                p.tile_start < blocked_coarse_end && blocked_coarse_start < p.tile_end;
            assert!(
                !overlaps_block,
                "no portal may span the blocked coarse cell's own fine range: {p:?}"
            );
        }
        // Every fine row outside the blocked coarse cell's range must be
        // covered by exactly one portal — none dropped, none doubled.
        let mut covered = vec![false; fine.rows as usize];
        for p in &fine_side {
            for row in p.tile_start..p.tile_end {
                assert!(!covered[row as usize], "row {row} covered twice");
                covered[row as usize] = true;
            }
        }
        for row in 0..fine.rows {
            let in_block = row >= blocked_coarse_start && row < blocked_coarse_end;
            assert_eq!(covered[row as usize], !in_block, "row {row}");
        }
    }

    // -----------------------------------------------------------------
    // The on-disk form
    // -----------------------------------------------------------------

    fn band_tag() -> BandTag {
        BandTag {
            band_index: 2,
            band_dm: 20,
        }
    }

    /// A portal with a distinct value in every field, so a layout that swaps two
    /// same-width fields shows up.
    fn distinct_portal() -> Portal {
        Portal {
            id: 0x1111_1111,
            component: 0x2222_2222,
            tile: 0x3333_3333,
            tile_start: 0x4444,
            tile_end: 0x5555,
            neighbour_tile: 0x6666_6666,
            neighbour_start: 0x7777,
            neighbour_end: 0x0888,
            max_draft_dm: 0x0999,
            min_horizontal_width_dm: 0x0AAA,
            touches_fairway: true,
            touches_tss: false,
            piece: 0x0ABC,
            neighbour_piece: 0x0DEF,
            lower_bound_cost_mm: -0x0BBB_CCCC_DDDD_EEEE,
        }
    }

    #[test]
    fn a_portal_record_covers_every_field_of_the_struct() {
        // The exhaustive destructuring makes this test stop compiling when a field is
        // added to `Portal`, so it cannot be forgotten in `to_bytes`/`parse`. Each
        // binding is then compared against the decoded record.
        let p = distinct_portal();
        let Portal {
            id,
            component,
            tile,
            tile_start,
            tile_end,
            neighbour_tile,
            neighbour_start,
            neighbour_end,
            max_draft_dm,
            min_horizontal_width_dm,
            touches_fairway,
            touches_tss,
            piece,
            neighbour_piece,
            lower_bound_cost_mm,
        } = p;
        let back = Portal::parse(&p.to_bytes()).expect("a whole record parses");
        assert_eq!(back.id, id);
        assert_eq!(back.component, component);
        assert_eq!(back.tile, tile);
        assert_eq!(back.tile_start, tile_start);
        assert_eq!(back.tile_end, tile_end);
        assert_eq!(back.neighbour_tile, neighbour_tile);
        assert_eq!(back.neighbour_start, neighbour_start);
        assert_eq!(back.neighbour_end, neighbour_end);
        assert_eq!(back.max_draft_dm, max_draft_dm);
        assert_eq!(back.min_horizontal_width_dm, min_horizontal_width_dm);
        assert_eq!(back.touches_fairway, touches_fairway);
        assert_eq!(back.touches_tss, touches_tss);
        assert_eq!(back.piece, piece);
        assert_eq!(back.neighbour_piece, neighbour_piece);
        assert_eq!(back.lower_bound_cost_mm, lower_bound_cost_mm);
        assert_eq!(back, p);
    }

    #[test]
    fn portals_round_trip_through_their_section_payload() {
        let both = Portal {
            touches_fairway: true,
            touches_tss: true,
            ..distinct_portal()
        };
        let neither = Portal {
            touches_fairway: false,
            touches_tss: false,
            lower_bound_cost_mm: i64::MAX,
            ..distinct_portal()
        };
        let tss_only = Portal {
            touches_fairway: false,
            touches_tss: true,
            max_draft_dm: u16::MAX,
            min_horizontal_width_dm: 0,
            ..distinct_portal()
        };
        // All four flag combinations, so neither bit can stand in for
        // the other.
        let portals = vec![distinct_portal(), both, neither, tss_only];
        let bytes = encode_portals(band_tag(), &portals);
        assert_eq!(BandTag::parse(&bytes), Some(band_tag()));
        assert_eq!(
            bytes.len(),
            PORTALS_HEADER_LEN + portals.len() * PORTAL_RECORD_LEN
        );
        assert_eq!(decode_portals(&bytes), Some(portals));

        // An empty band is a real answer, not a missing section.
        let empty = encode_portals(band_tag(), &[]);
        assert_eq!(decode_portals(&empty), Some(Vec::new()));
    }

    #[test]
    fn a_malformed_portals_payload_is_refused_and_never_panics() {
        let good = encode_portals(band_tag(), &[distinct_portal(), distinct_portal()]);
        assert!(decode_portals(&good).is_some());

        // Every truncation, byte by byte: no panic, and no short payload
        // may decode as if it carried both records.
        for len in 0..good.len() {
            let got = decode_portals(&good[..len]);
            assert!(
                got.is_none(),
                "a payload truncated to {len} of {} bytes decoded as {got:?}",
                good.len()
            );
        }

        // A count that claims more records than the bytes hold.
        let mut over = good.clone();
        over[8..12].copy_from_slice(&1000u32.to_le_bytes());
        assert_eq!(decode_portals(&over), None);
        // ...and one whose count * stride overflows outright.
        let mut overflow = good.clone();
        overflow[8..12].copy_from_slice(&u32::MAX.to_le_bytes());
        overflow[12..16].copy_from_slice(&u32::MAX.to_le_bytes());
        assert_eq!(decode_portals(&overflow), None);

        // A stride below one record could not address the table at all.
        let mut short_stride = good.clone();
        short_stride[12..16].copy_from_slice(&8u32.to_le_bytes());
        assert_eq!(decode_portals(&short_stride), None);

        for len in [0usize, 1, 8, 15, 16, 39, 55, 4096] {
            assert_eq!(decode_portals(&vec![0xFF; len]), None, "0xFF len {len}");
        }
    }

    #[test]
    fn a_newer_builds_wider_portal_record_still_decodes() {
        // An older reader walks a newer file's table by its declared stride and reads
        // the prefix it knows.
        let p = distinct_portal();
        let wide = PORTAL_RECORD_LEN + 16;
        let mut bytes = Vec::new();
        bytes.extend_from_slice(&band_tag().to_bytes());
        bytes.extend_from_slice(&1u32.to_le_bytes());
        bytes.extend_from_slice(&(wide as u32).to_le_bytes());
        let mut record = vec![0u8; wide];
        record[..PORTAL_RECORD_LEN].copy_from_slice(&p.to_bytes());
        record[PORTAL_RECORD_LEN..].copy_from_slice(&[0xA5; 16]);
        bytes.extend_from_slice(&record);
        assert_eq!(decode_portals(&bytes), Some(vec![p]));

        // Unknown flag bits are likewise ignored, not rejected.
        let mut future_flags = encode_portals(band_tag(), &[p]);
        future_flags[PORTALS_HEADER_LEN + 28] |= 0b1111_1100;
        let back = decode_portals(&future_flags).expect("unknown flag bits must not reject");
        assert_eq!(back, vec![p]);
    }
}
