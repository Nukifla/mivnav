// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! The boundary-cell table between adjacent tiles, which may differ by any number of
//! ladder rungs.
//!
//! [`super::field::RegionLattice`] makes every rung a power-of-two multiple of the
//! finest one with aligned origins, so across a boundary each coarse cell borders `ratio
//! = coarse.cell_world / fine.cell_world` consecutive fine cells; see
//! [`StitchRun::expand`]. [`compute_stitch`] finds every touching tile pair once and
//! records it as [`StitchRun`]s, so the per-band passes walk a flat list.
//!
//! - Adjacency is an O(n²) scan over the tiles, which is fast enough for the thousands a
//!   region has.
//! - A run is emitted in both directions, so a lookup by `tile` id alone works from
//!   either side.
//! - The scan only asks whether two axis-aligned extents share a positive-length edge;
//!   gaps in the tiling are fine.
//! - Tiles that touch only at a corner get no run: [`super::topology`]'s module docs
//!   show that edge stitching already gives the same connectivity.

use crate::coords::Extent;

use super::field::TileEntry;

/// Which edge of `tile` a [`StitchRun`] lies on.
///
/// World y grows southward, so `origin_y` (`ymin`) is North and `extent().ymax` is
/// South.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Side {
    /// `x == tile.origin_x`.
    West,
    /// `x == tile.extent().xmax`.
    East,
    /// `y == tile.origin_y` (`ymin`) — smaller y is NORTH.
    North,
    /// `y == tile.extent().ymax` — larger y is SOUTH.
    South,
}

impl Side {
    fn to_u8(self) -> u8 {
        match self {
            Side::West => 0,
            Side::East => 1,
            Side::North => 2,
            Side::South => 3,
        }
    }

    fn from_u8(b: u8) -> Option<Side> {
        match b {
            0 => Some(Side::West),
            1 => Some(Side::East),
            2 => Some(Side::North),
            3 => Some(Side::South),
            _ => None,
        }
    }

    /// The edge `neighbour_tile` sees the same contact on: `East` for `West`, `North`
    /// for `South`, and vice versa.
    pub fn opposite(self) -> Side {
        match self {
            Side::West => Side::East,
            Side::East => Side::West,
            Side::North => Side::South,
            Side::South => Side::North,
        }
    }
}

/// One directed boundary contact: a contiguous run of `tile`'s edge-cell indices
/// (`[start, end)`, rows for an East/West edge, columns for North/South) and the run of
/// `neighbour_tile`'s edge-cell indices on the other side of the same ground.
///
/// One length is always a power-of-two multiple of the other, and both can exceed one.
/// Use [`expand`](StitchRun::expand) to get the per-cell pairs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StitchRun {
    pub tile: u32,
    pub side: Side,
    pub start: u16,
    pub end: u16,
    pub neighbour_tile: u32,
    pub neighbour_start: u16,
    pub neighbour_end: u16,
}

/// Serialized size of one [`StitchRun`], bytes.
pub const STITCH_RUN_LEN: usize = 20;

impl StitchRun {
    fn to_bytes(self) -> [u8; STITCH_RUN_LEN] {
        let mut b = [0u8; STITCH_RUN_LEN];
        b[0..4].copy_from_slice(&self.tile.to_le_bytes());
        b[4..8].copy_from_slice(&self.neighbour_tile.to_le_bytes());
        b[8..10].copy_from_slice(&self.start.to_le_bytes());
        b[10..12].copy_from_slice(&self.end.to_le_bytes());
        b[12..14].copy_from_slice(&self.neighbour_start.to_le_bytes());
        b[14..16].copy_from_slice(&self.neighbour_end.to_le_bytes());
        b[16] = self.side.to_u8();
        // 17..20 reserved
        b
    }

    fn parse(b: &[u8]) -> Option<StitchRun> {
        if b.len() < STITCH_RUN_LEN {
            return None;
        }
        let u32_at = |o: usize| u32::from_le_bytes(b[o..o + 4].try_into().unwrap());
        let u16_at = |o: usize| u16::from_le_bytes(b[o..o + 2].try_into().unwrap());
        Some(StitchRun {
            tile: u32_at(0),
            neighbour_tile: u32_at(4),
            start: u16_at(8),
            end: u16_at(10),
            neighbour_start: u16_at(12),
            neighbour_end: u16_at(14),
            side: Side::from_u8(b[16])?,
        })
    }

    /// Expand this run into per-cell `(tile_local, neighbour_local)` pairs.
    ///
    /// Both lengths are the same ground divided by each side's cell size, so one is a
    /// whole multiple of the other. The shorter side's cell `i` borders the longer
    /// side's cells `[i*ratio, (i+1)*ratio)`.
    pub fn expand(&self) -> Vec<(u16, u16)> {
        let len_a = self.end.saturating_sub(self.start);
        let len_b = self.neighbour_end.saturating_sub(self.neighbour_start);
        if len_a == 0 || len_b == 0 {
            return Vec::new();
        }
        // Exact for every run on one `RegionLattice`. A remainder means the two sides
        // disagree about where cell boundaries fall.
        debug_assert!(
            len_a.is_multiple_of(len_b) || len_b.is_multiple_of(len_a),
            "StitchRun {self:?} has a non-power-of-two length ratio ({len_a}:{len_b}) — \
             the two tiles are not on the same RegionLattice"
        );
        let mut out = Vec::with_capacity(len_a.max(len_b) as usize);
        if len_a <= len_b {
            let ratio = len_b / len_a;
            for i in 0..len_a {
                for j in 0..ratio {
                    out.push((self.start + i, self.neighbour_start + i * ratio + j));
                }
            }
        } else {
            let ratio = len_a / len_b;
            for j in 0..len_b {
                for i in 0..ratio {
                    out.push((self.start + j * ratio + i, self.neighbour_start + j));
                }
            }
        }
        out
    }
}

const STITCH_TABLE_HEADER_LEN: usize = 8;

/// Serialize a stitch table: `count`, entry stride, then the runs. The stride lets an
/// older reader walk a newer file, as in [`super::field::encode_tile_index`].
pub fn encode_stitch(runs: &[StitchRun]) -> Vec<u8> {
    let mut out = Vec::with_capacity(STITCH_TABLE_HEADER_LEN + runs.len() * STITCH_RUN_LEN);
    out.extend_from_slice(&(runs.len() as u32).to_le_bytes());
    out.extend_from_slice(&(STITCH_RUN_LEN as u32).to_le_bytes());
    for r in runs {
        out.extend_from_slice(&r.to_bytes());
    }
    out
}

/// Parse a stitch table. `None` on a structurally impossible payload.
pub fn decode_stitch(bytes: &[u8]) -> Option<Vec<StitchRun>> {
    if bytes.len() < STITCH_TABLE_HEADER_LEN {
        return None;
    }
    let count = u32::from_le_bytes(bytes[0..4].try_into().unwrap()) as usize;
    let stride = u32::from_le_bytes(bytes[4..8].try_into().unwrap()) as usize;
    if stride < STITCH_RUN_LEN {
        return None;
    }
    let need = count
        .checked_mul(stride)?
        .checked_add(STITCH_TABLE_HEADER_LEN)?;
    if bytes.len() < need {
        return None;
    }
    let mut runs = Vec::with_capacity(count);
    for i in 0..count {
        let at = STITCH_TABLE_HEADER_LEN + i * stride;
        runs.push(StitchRun::parse(&bytes[at..at + stride])?);
    }
    Some(runs)
}

/// The `(col, row)` on `tile`'s own `side` at edge-local index `idx`, the inverse of
/// [`local_row_range`]/[`local_col_range`]. Shared by [`super::topology`] and
/// [`super::portals`].
pub fn edge_cell(tile: &TileEntry, side: Side, idx: u16) -> (u32, u32) {
    // `saturating_sub`: a corrupted file could hold a tile with zero `cols` or `rows`,
    // which must not underflow before [`resolve_run_pair`]'s bounds check.
    match side {
        Side::West => (0, u32::from(idx)),
        Side::East => (u32::from(tile.cols).saturating_sub(1), u32::from(idx)),
        Side::North => (u32::from(idx), 0),
        Side::South => (u32::from(idx), u32::from(tile.rows).saturating_sub(1)),
    }
}

/// Resolve one [`StitchRun::expand`] pair `(a_idx, b_idx)` into global SoA cell indices
/// `(global_a, global_b)`, or `None` if either index is outside its own tile, which only
/// a corrupted file can cause. Shared by [`super::topology::union_stitch_run`] and
/// [`super::portals::detect_portals`].
pub fn resolve_run_pair(
    tile: &TileEntry,
    side: Side,
    neighbour: &TileEntry,
    neighbour_side: Side,
    a_idx: u16,
    b_idx: u16,
) -> Option<(usize, usize)> {
    let (ac, ar) = edge_cell(tile, side, a_idx);
    let (bc, br) = edge_cell(neighbour, neighbour_side, b_idx);
    if ac >= u32::from(tile.cols) || ar >= u32::from(tile.rows) {
        return None;
    }
    if bc >= u32::from(neighbour.cols) || br >= u32::from(neighbour.rows) {
        return None;
    }
    Some((
        super::bands::global_index(tile, ac, ar),
        super::bands::global_index(neighbour, bc, br),
    ))
}

/// Every boundary contact between the tiles in `tiles`, in both directions.
///
/// `StitchRun::tile`/`neighbour_tile` are indices into this slice, so it must be in the
/// order the caller persists as the `TileIndex` section.
pub fn compute_stitch(tiles: &[TileEntry]) -> Vec<StitchRun> {
    let extents: Vec<Extent> = tiles.iter().map(TileEntry::extent).collect();
    let mut runs = Vec::new();

    for i in 0..tiles.len() {
        for j in (i + 1)..tiles.len() {
            contact(tiles, &extents, i, j, &mut runs);
        }
    }
    runs
}

/// Do tiles `i` and `j` share a positive-length edge segment? If so, push
/// both directions' [`StitchRun`]s.
fn contact(tiles: &[TileEntry], extents: &[Extent], i: usize, j: usize, out: &mut Vec<StitchRun>) {
    let (a, b) = (&extents[i], &extents[j]);

    // Vertical shared edge (one tile's east side against the other's
    // west): touching in x, overlapping in y.
    if a.xmax == b.xmin {
        push_vertical_contact(tiles, i, Side::East, j, Side::West, a, b, out);
    } else if b.xmax == a.xmin {
        push_vertical_contact(tiles, j, Side::East, i, Side::West, b, a, out);
    }

    // Horizontal shared edge: touching in y, overlapping in x. y grows southward, so
    // `a.ymax == b.ymin` means `a` sits north of `b`.
    if a.ymax == b.ymin {
        push_horizontal_contact(tiles, i, Side::South, j, Side::North, a, b, out);
    } else if b.ymax == a.ymin {
        push_horizontal_contact(tiles, j, Side::South, i, Side::North, b, a, out);
    }
}

/// `east_idx` is the tile whose EAST edge (`east_extent.xmax`) touches
/// `west_idx`'s WEST edge (`west_extent.xmin`). Builds the row-indexed
/// runs on both sides of that seam.
#[allow(clippy::too_many_arguments)]
fn push_vertical_contact(
    tiles: &[TileEntry],
    east_idx: usize,
    east_side: Side,
    west_idx: usize,
    west_side: Side,
    east_extent: &Extent,
    west_extent: &Extent,
    out: &mut Vec<StitchRun>,
) {
    let ov_lo = east_extent.ymin.max(west_extent.ymin);
    let ov_hi = east_extent.ymax.min(west_extent.ymax);
    if ov_hi <= ov_lo {
        return; // touching only at a corner point, not an edge
    }
    let et = &tiles[east_idx];
    let wt = &tiles[west_idx];
    let Some((e_start, e_end)) = local_row_range(et, ov_lo, ov_hi) else {
        return;
    };
    let Some((w_start, w_end)) = local_row_range(wt, ov_lo, ov_hi) else {
        return;
    };
    out.push(StitchRun {
        tile: east_idx as u32,
        side: east_side,
        start: e_start,
        end: e_end,
        neighbour_tile: west_idx as u32,
        neighbour_start: w_start,
        neighbour_end: w_end,
    });
    out.push(StitchRun {
        tile: west_idx as u32,
        side: west_side,
        start: w_start,
        end: w_end,
        neighbour_tile: east_idx as u32,
        neighbour_start: e_start,
        neighbour_end: e_end,
    });
}

/// The column-indexed equivalent of [`push_vertical_contact`]: `upper_idx` is the
/// northern tile (smaller y), whose South edge touches `lower_idx`'s North edge. The
/// contact sides are passed in, so `contact` is the only place that decides them.
#[allow(clippy::too_many_arguments)]
fn push_horizontal_contact(
    tiles: &[TileEntry],
    upper_idx: usize,
    upper_side: Side,
    lower_idx: usize,
    lower_side: Side,
    upper_extent: &Extent,
    lower_extent: &Extent,
    out: &mut Vec<StitchRun>,
) {
    let ov_lo = upper_extent.xmin.max(lower_extent.xmin);
    let ov_hi = upper_extent.xmax.min(lower_extent.xmax);
    if ov_hi <= ov_lo {
        return;
    }
    let ut = &tiles[upper_idx];
    let lt = &tiles[lower_idx];
    let Some((u_start, u_end)) = local_col_range(ut, ov_lo, ov_hi) else {
        return;
    };
    let Some((l_start, l_end)) = local_col_range(lt, ov_lo, ov_hi) else {
        return;
    };
    out.push(StitchRun {
        tile: upper_idx as u32,
        side: upper_side,
        start: u_start,
        end: u_end,
        neighbour_tile: lower_idx as u32,
        neighbour_start: l_start,
        neighbour_end: l_end,
    });
    out.push(StitchRun {
        tile: lower_idx as u32,
        side: lower_side,
        start: l_start,
        end: l_end,
        neighbour_tile: upper_idx as u32,
        neighbour_start: u_start,
        neighbour_end: u_end,
    });
}

/// World-y range `[lo, hi)` as `tile`-local row indices: every row the range touches any
/// part of.
///
/// Floor/ceil rather than an exact boundary match, because the ladder spans 512x, more
/// than `TILE_CELLS`: a rung-0 tile beside a rung-8 tile covers less than one of its
/// cells, so the range cannot land on coarse cell boundaries at both ends.
fn local_row_range(tile: &TileEntry, lo: i32, hi: i32) -> Option<(u16, u16)> {
    let cw = i64::from(tile.cell_world);
    if cw <= 0 {
        return None;
    }
    let oy = i64::from(tile.origin_y);
    let (lo, hi) = (i64::from(lo) - oy, i64::from(hi) - oy);
    if lo < 0 || hi <= lo {
        return None;
    }
    let start = lo.div_euclid(cw);
    let end = (hi - 1).div_euclid(cw) + 1;
    if start >= i64::from(tile.rows) || end > i64::from(tile.rows) {
        return None;
    }
    Some((start as u16, end as u16))
}

/// The column equivalent of [`local_row_range`].
fn local_col_range(tile: &TileEntry, lo: i32, hi: i32) -> Option<(u16, u16)> {
    let cw = i64::from(tile.cell_world);
    if cw <= 0 {
        return None;
    }
    let ox = i64::from(tile.origin_x);
    let (lo, hi) = (i64::from(lo) - ox, i64::from(hi) - ox);
    if lo < 0 || hi <= lo {
        return None;
    }
    let start = lo.div_euclid(cw);
    let end = (hi - 1).div_euclid(cw) + 1;
    if start >= i64::from(tile.cols) || end > i64::from(tile.cols) {
        return None;
    }
    Some((start as u16, end as u16))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::coords::lat_lon_to_world;
    use crate::mivnav::field::{RegionLattice, TILE_CELLS};

    const LAT: f64 = 54.0;
    const LON: f64 = 11.0;

    fn lattice() -> RegionLattice {
        RegionLattice::for_region(Extent::new(
            lat_lon_to_world(LAT, LON - 0.2).x,
            lat_lon_to_world(LAT, LON + 0.2).x,
            lat_lon_to_world(LAT + 0.2, LON).y,
            lat_lon_to_world(LAT - 0.2, LON).y,
        ))
    }

    #[test]
    fn opposite_is_its_own_inverse_and_pairs_the_real_axes() {
        assert_eq!(Side::West.opposite(), Side::East);
        assert_eq!(Side::East.opposite(), Side::West);
        assert_eq!(Side::North.opposite(), Side::South);
        assert_eq!(Side::South.opposite(), Side::North);
        for s in [Side::West, Side::East, Side::North, Side::South] {
            assert_eq!(s.opposite().opposite(), s);
        }
    }

    #[test]
    fn a_run_round_trips_through_bytes() {
        let r = StitchRun {
            tile: 3,
            side: Side::North,
            start: 10,
            end: 20,
            neighbour_tile: 7,
            neighbour_start: 100,
            neighbour_end: 101,
        };
        assert_eq!(StitchRun::parse(&r.to_bytes()), Some(r));
        let bytes = encode_stitch(&[r]);
        assert_eq!(decode_stitch(&bytes), Some(vec![r]));
        assert!(decode_stitch(&bytes[..bytes.len() - 1]).is_none());
        assert!(decode_stitch(&[]).is_none());
    }

    #[test]
    fn a_full_ladder_span_gap_still_stitches() {
        // rung 0 (finest) next to rung 8 (coarsest), ratio 512: the one pairing where a
        // whole fine tile (256 cells) spans less than one coarse cell, so the overlap
        // cannot land on exact cell boundaries. It must still give a run.
        let l = lattice();
        let p = lat_lon_to_world(LAT, LON);
        let fine = l.tile_at(0, p.x, p.y);
        // Hand-built, not `tile_at()`, which would snap the coarse tile to its own grid,
        // generally not touching `fine`'s edge.
        let coarse = TileEntry {
            origin_x: fine.origin_x + i32::from(fine.cols) * fine.cell_world,
            origin_y: fine.origin_y,
            cell_world: l.cell_world(8),
            rung: 8,
            tile_flags: 0,
            cols: TILE_CELLS as u16,
            rows: TILE_CELLS as u16,
            triggers: 0,
            payload_offset: 0,
        };
        let runs = compute_stitch(&[fine, coarse]);
        assert!(
            !runs.is_empty(),
            "a rung 0 / rung 8 adjacency must still stitch"
        );
        let f2c = runs.iter().find(|r| r.tile == 0).expect("fine->coarse run");
        assert_eq!(
            (f2c.start, f2c.end),
            (0, fine.rows),
            "the whole fine edge touches"
        );
        // The coarse side touches exactly one cell: the fine tile's whole height is half
        // of one coarse cell.
        assert_eq!(f2c.neighbour_end - f2c.neighbour_start, 1);
        let pairs = f2c.expand();
        assert_eq!(pairs.len(), fine.rows as usize);
        for &(fine_idx, coarse_idx) in &pairs {
            assert_eq!(
                coarse_idx, f2c.neighbour_start,
                "every fine row pairs with the one touched coarse cell, got fine {fine_idx}"
            );
        }
    }

    #[test]
    fn two_tiles_at_the_same_rung_stitch_one_to_one() {
        let l = lattice();
        let p = lat_lon_to_world(LAT, LON);
        let west = l.tile_at(3, p.x, p.y);
        let east_origin_x = west.origin_x + west.cols as i32 * west.cell_world;
        let east = l.tile_at(3, east_origin_x, p.y);
        assert_eq!(east.origin_x, east_origin_x, "adjacent, not overlapping");

        let runs = compute_stitch(&[west, east]);
        // One run each direction.
        assert_eq!(runs.len(), 2);
        let w2e = runs.iter().find(|r| r.tile == 0).unwrap();
        assert_eq!(w2e.side, Side::East);
        assert_eq!((w2e.start, w2e.end), (0, west.rows));
        assert_eq!(w2e.neighbour_tile, 1);
        assert_eq!((w2e.neighbour_start, w2e.neighbour_end), (0, east.rows));

        let e2w = runs.iter().find(|r| r.tile == 1).unwrap();
        assert_eq!(e2w.side, Side::West);
        assert_eq!(e2w.neighbour_tile, 0);
        assert_eq!((e2w.start, e2w.end), (0, east.rows));
    }

    #[test]
    fn north_south_sides_match_the_codebases_own_y_grows_south_convention() {
        // `north` is built independently via lat/lon, so this test does not just repeat
        // what `Side` encodes.
        let l = lattice();
        let north_pt = lat_lon_to_world(LAT + 0.05, LON);
        let north = l.tile_at(3, north_pt.x, north_pt.y);
        let south_origin_y = north.origin_y + i32::from(north.rows) * north.cell_world;
        let south_pt = lat_lon_to_world(LAT, LON);
        let south = l.tile_at(3, south_pt.x, south_origin_y);
        assert_eq!(south.origin_y, south_origin_y, "adjacent, not overlapping");
        assert!(
            crate::coords::worldy_to_lat(north.origin_y)
                > crate::coords::worldy_to_lat(south.origin_y),
            "fixture must actually be north of its neighbour"
        );

        let runs = compute_stitch(&[north, south]);
        assert_eq!(runs.len(), 2);
        // The northern tile's own contact edge is its SOUTH side — it is
        // touching the tile below it.
        let n2s = runs.iter().find(|r| r.tile == 0).unwrap();
        assert_eq!(n2s.side, Side::South);
        assert_eq!(n2s.neighbour_tile, 1);
        // And the southern tile's own contact edge is its NORTH side.
        let s2n = runs.iter().find(|r| r.tile == 1).unwrap();
        assert_eq!(s2n.side, Side::North);
        assert_eq!(s2n.neighbour_tile, 0);
    }

    #[test]
    fn a_coarse_tile_stitches_many_to_one_against_a_finer_neighbour() {
        let l = lattice();
        let p = lat_lon_to_world(LAT, LON);
        // The coarse tile is anchored normally, to its own grid...
        let coarse = l.tile_at(4, p.x, p.y);
        // ...and the fine tile is placed by hand immediately to its west; `tile_at`
        // would snap to the fine tile grid and generally miss `coarse.origin_x`. This is
        // the shape a quadtree build produces.
        let fine_cell_world = l.cell_world(3);
        let cells = TILE_CELLS as u16;
        let fine = TileEntry {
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
        assert_eq!(
            fine.origin_x + i32::from(fine.cols) * fine.cell_world,
            coarse.origin_x,
            "fixture must actually be touching"
        );

        let ratio = (coarse.cell_world / fine.cell_world) as u16;
        assert!(ratio >= 2, "fixture must actually differ in resolution");

        let runs = compute_stitch(&[fine, coarse]);
        let f2c = runs.iter().find(|r| r.tile == 0).unwrap();
        assert_eq!(f2c.side, Side::East);
        // The fine tile's own edge is untouched — always its own full
        // row range on its side, regardless of what is across the seam.
        assert_eq!((f2c.start, f2c.end), (0, fine.rows));

        let c2f = runs.iter().find(|r| r.tile == 1).unwrap();
        assert_eq!(c2f.side, Side::West);
        // The coarse tile's own row range, in its own cell units, is proportionally
        // narrower.
        assert_eq!(c2f.end - c2f.start, fine.rows / ratio);

        // And each side's neighbour range matches the other side's own
        // range exactly — same ground segment, described from both ends.
        assert_eq!(
            (f2c.neighbour_start, f2c.neighbour_end),
            (c2f.start, c2f.end)
        );
        assert_eq!(
            (c2f.neighbour_start, c2f.neighbour_end),
            (f2c.start, f2c.end)
        );
    }

    #[test]
    fn tiles_that_only_touch_at_a_corner_stitch_nothing() {
        let l = lattice();
        let p = lat_lon_to_world(LAT, LON);
        let sw = l.tile_at(3, p.x, p.y);
        let tw = sw.cols as i32 * sw.cell_world;
        // Diagonally adjacent: shares exactly the one corner point, no
        // edge segment.
        let ne = l.tile_at(3, sw.origin_x + tw, sw.origin_y + tw);
        assert!(compute_stitch(&[sw, ne]).is_empty());
    }

    #[test]
    fn tiles_that_do_not_touch_at_all_stitch_nothing() {
        let l = lattice();
        let p = lat_lon_to_world(LAT, LON);
        let a = l.tile_at(3, p.x, p.y);
        let far = l.tile_at(3, p.x + 100 * a.cell_world * a.cols as i32, p.y);
        assert!(compute_stitch(&[a, far]).is_empty());
    }

    #[test]
    fn three_tiles_produce_the_expected_run_count() {
        // west | mid | east, all the same rung: two seams, two runs each.
        let l = lattice();
        let p = lat_lon_to_world(LAT, LON);
        let west = l.tile_at(2, p.x, p.y);
        let tw = west.cols as i32 * west.cell_world;
        let mid = l.tile_at(2, west.origin_x + tw, p.y);
        let east = l.tile_at(2, west.origin_x + 2 * tw, p.y);
        let runs = compute_stitch(&[west, mid, east]);
        assert_eq!(runs.len(), 4, "west<->mid and mid<->east, both directions");
        assert!(runs.iter().all(|r| r.tile != r.neighbour_tile));
    }

    #[test]
    fn expand_pairs_a_same_rung_run_one_to_one_in_walk_order() {
        let l = lattice();
        let p = lat_lon_to_world(LAT, LON);
        let west = l.tile_at(3, p.x, p.y);
        let east = l.tile_at(3, west.origin_x + west.cols as i32 * west.cell_world, p.y);
        let runs = compute_stitch(&[west, east]);
        let w2e = runs.iter().find(|r| r.tile == 0).unwrap();
        let pairs = w2e.expand();
        assert_eq!(pairs.len(), west.rows as usize);
        for (i, &(a, b)) in pairs.iter().enumerate() {
            assert_eq!(a, i as u16);
            assert_eq!(b, i as u16, "same-rung seam must pair index-for-index");
        }
    }

    #[test]
    fn expand_groups_the_finer_sides_ratio_cells_under_each_coarser_one() {
        let l = lattice();
        let p = lat_lon_to_world(LAT, LON);
        let coarse = l.tile_at(4, p.x, p.y);
        let fine_cell_world = l.cell_world(3);
        let cells = TILE_CELLS as u16;
        let fine = TileEntry {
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
        let ratio = (coarse.cell_world / fine.cell_world) as u16;
        let runs = compute_stitch(&[fine, coarse]);
        let f2c = runs.iter().find(|r| r.tile == 0).unwrap();
        let pairs = f2c.expand();
        // Both sides have more than one cell here, the general case.
        assert!(f2c.end - f2c.start > 1);
        assert_eq!(
            pairs.len(),
            fine.rows as usize,
            "every fine cell gets exactly one pairing"
        );
        for &(fine_idx, coarse_idx) in &pairs {
            assert_eq!(
                coarse_idx,
                fine_idx / ratio,
                "fine cell {fine_idx} must pair with coarse cell {}, not {coarse_idx}",
                fine_idx / ratio
            );
        }
        // And the reverse direction groups the same way, the other way.
        let c2f = runs.iter().find(|r| r.tile == 1).unwrap();
        let rev = c2f.expand();
        assert_eq!(rev.len(), fine.rows as usize);
        let mut forward: Vec<(u16, u16)> = pairs.iter().map(|&(a, b)| (b, a)).collect();
        let mut reverse = rev.clone();
        forward.sort_unstable();
        reverse.sort_unstable();
        assert_eq!(forward, reverse, "expand() must agree in both directions");
    }

    #[test]
    fn a_coarse_tile_gets_two_separate_runs_against_two_finer_neighbours() {
        // One coarse tile, two different finer leaves each bordering half its edge.
        // compute_stitch must not merge these into one run or drop either.
        let l = lattice();
        let p = lat_lon_to_world(LAT, LON);
        let coarse = l.tile_at(4, p.x, p.y);
        let fine_cell_world = l.cell_world(3);
        let cells = TILE_CELLS as u16;
        let half_edge = fine_cell_world * i32::from(cells);
        let fine_a = TileEntry {
            origin_x: coarse.origin_x - half_edge,
            origin_y: coarse.origin_y,
            cell_world: fine_cell_world,
            rung: 3,
            tile_flags: 0,
            cols: cells,
            rows: cells,
            triggers: 0,
            payload_offset: 0,
        };
        // Immediately follows fine_a along the same edge, independent of the ratio
        // between the two rungs.
        let fine_b = TileEntry {
            origin_y: fine_a.origin_y + i32::from(cells) * fine_cell_world,
            ..fine_a
        };
        let runs = compute_stitch(&[coarse, fine_a, fine_b]);
        let coarse_runs: Vec<_> = runs.iter().filter(|r| r.tile == 0).collect();
        assert_eq!(
            coarse_runs.len(),
            2,
            "must see both finer neighbours separately"
        );
        let targets: std::collections::HashSet<u32> =
            coarse_runs.iter().map(|r| r.neighbour_tile).collect();
        assert_eq!(targets, std::collections::HashSet::from([1, 2]));
        for r in &coarse_runs {
            assert!(!r.expand().is_empty());
        }
    }
}
