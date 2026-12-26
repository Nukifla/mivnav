// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! Navigable connected components, per band, over a whole built region.
//!
//! [`label_band`] is 8-connected with corner-cut prevention, the same successor rule as
//! `routing::artifact::search::astar`. A looser rule here would claim connections the
//! fine search then refuses.
//!
//! Across tiles, the cell pairs come from [`super::stitch::StitchRun::expand`] and are
//! unioned when both sides are navigable. A run only exists for tiles that share an
//! edge, so these contacts are orthogonal and corner-cutting does not apply.
//!
//! Tiles that touch only at a corner need no handling of their own. Take four tiles
//! `nw`/`ne`/`sw`/`se` meeting at a point: `nw`'s corner cell is edge-adjacent to
//! `ne`'s, and `ne`'s to `se`'s. If `ne`'s cell is navigable, two ordinary unions
//! already join `nw` and `se`; if it is not, the corner-cut rule forbids the diagonal
//! anyway.
//!
//! A cell without any charted depth is always excluded, so a route that needs to cross a
//! short uncharted gap near an endpoint shows up as two components.
//! [`super::query::topology_route_graced`] handles that case.

use rayon::prelude::*;

use crate::routing::artifact::search::diagonal_step_allowed;
use crate::union_find::UnionFind;

use super::bands::{global_index, navigable_at};
use super::build::BuiltRegion;
use super::field::TileEntry;
use super::format::{BandTag, BAND_TAG_LEN};
use super::stitch::{resolve_run_pair, StitchRun};

/// A cell with no navigable component at this band.
pub const NO_COMPONENT: u32 = u32::MAX;

/// One band's navigable connected components over a whole region.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Components {
    /// One entry per cell, in the same flat order the SoA columns use
    /// (`tile.payload_offset + tile.index(col, row)`): the cell's
    /// Canonical component id, or [`NO_COMPONENT`].
    pub label: Vec<u32>,
    /// Distinct components. Ids are `0..count`, assigned by ascending lowest-member flat
    /// index, so they do not depend on build order.
    pub count: u32,
}

/// Build [`Components`] for `band_m` over `built`.
///
/// Peak transient memory is the union-find's `u32` parent column: [`canonicalize`]
/// relabels it in place and returns it as [`Components::label`], so a band costs 4 bytes
/// per region cell.
pub fn label_band(built: &BuiltRegion, band_m: f64) -> Components {
    // A mismatched column length is a caller bug (`load_region` checks files), so a
    // debug assertion is enough.
    debug_assert_eq!(built.flags.len(), built.depth_min.len());
    debug_assert_eq!(built.depth_max.len(), built.depth_min.len());
    let n = built.depth_min.len();
    let mut uf = UnionFind::new(n);

    // Converted once per call, not once per cell.
    let band_dm = super::bands::band_to_dm(band_m);

    // Within-tile pass, in parallel. A tile's cells occupy the contiguous range
    // `[payload_offset, payload_offset + cell_count)`, and `union_within_tile` only
    // unions cells of the same tile, so the `&mut` sub-slices handed to the workers
    // never alias. The resulting `parent` column is the same as from a serial pass.
    let mut ranges: Vec<(&mut [u32], &TileEntry)> = Vec::with_capacity(built.tiles.len());
    let mut rest: &mut [u32] = uf.parent_mut();
    let mut cursor = 0usize;
    for tile in &built.tiles {
        // `build::finish` assigns `payload_offset` in this same tile order; a hand-built
        // region that violates it trips here.
        debug_assert_eq!(cursor as u64, tile.payload_offset);
        let (head, tail) = std::mem::take(&mut rest).split_at_mut(tile.cell_count());
        ranges.push((head, tile));
        rest = tail;
        cursor += tile.cell_count();
    }
    ranges.into_par_iter().for_each(|(range, tile)| {
        let base = tile.payload_offset as usize;
        union_within_tile(
            |a, b| slice_union(range, base, a, b),
            tile,
            &built.flags,
            &built.depth_max,
            band_dm,
        );
    });

    // Every contact appears twice in `built.stitch`, once from each side. Processing
    // both is harmless: union is idempotent.
    for run in &built.stitch {
        union_stitch_run(&mut uf, built, run, band_dm);
    }
    // No third pass for tiles that touch only at a point; see the module docs.

    canonicalize(uf, &built.flags, &built.depth_max, band_dm)
}

// ---------------------------------------------------------------------------
// Within-tile pass
// ---------------------------------------------------------------------------

/// The four directions that cover every undirected 8-connected pair exactly once.
const FORWARD_DIRS: [(i64, i64); 4] = [(1, 0), (0, 1), (1, 1), (-1, 1)];

/// [`UnionFind::find`] over one tile's contiguous slice of the global `parent` column:
/// `slice[i - base]` holds cell `i`'s parent (a global index). Kept in step with
/// [`crate::union_find`] by [`slice_matches_unionfind`] in the tests below.
fn slice_find(parent: &mut [u32], base: usize, mut x: usize) -> usize {
    while parent[x - base] as usize != x {
        parent[x - base] = parent[parent[x - base] as usize - base];
        x = parent[x - base] as usize;
    }
    x
}

/// [`UnionFind::union`] over one tile's slice. The larger root always attaches under the
/// smaller, so the merged column does not depend on worker order.
fn slice_union(parent: &mut [u32], base: usize, a: usize, b: usize) {
    let (ra, rb) = (slice_find(parent, base, a), slice_find(parent, base, b));
    if ra != rb {
        parent[ra.max(rb) - base] = ra.min(rb) as u32;
    }
}

/// 8-connect one tile's navigable cells (corner-cut prevented), calling `union(here,
/// there)` for each joined pair.
fn union_within_tile(
    mut union: impl FnMut(usize, usize),
    tile: &TileEntry,
    flags: &[u8],
    depth_max: &[u16],
    band_dm: u16,
) {
    let cols = tile.cols as usize;
    let rows = tile.rows as usize;
    // Precomputed once, because the corner-cut check reads the same cells again.
    let mut grid = vec![false; cols * rows];
    for row in 0..rows {
        for col in 0..cols {
            let g = global_index(tile, col as u32, row as u32);
            grid[tile.index(col as u32, row as u32)] = navigable_at(flags, depth_max, g, band_dm);
        }
    }
    let base = tile.payload_offset as usize;
    union_tile_grid(tile, &grid, |a, b| union(base + a, base + b));
}

/// The within-tile 8-connectivity rule, over a precomputed per-cell navigability `grid`
/// (indexed by `tile.index`): calls `union(here, there)` with local indices for each
/// joined pair. Shared by [`union_within_tile`] and the bounded build's per-tile piece
/// labelling ([`super::bounded`]).
pub(crate) fn union_tile_grid(
    tile: &TileEntry,
    grid: &[bool],
    mut union: impl FnMut(usize, usize),
) {
    let cols = tile.cols as usize;
    let rows = tile.rows as usize;
    let at = |c: i64, r: i64| -> bool {
        c >= 0
            && r >= 0
            && (c as usize) < cols
            && (r as usize) < rows
            && grid[tile.index(c as u32, r as u32)]
    };
    for row in 0..rows as i64 {
        for col in 0..cols as i64 {
            if !at(col, row) {
                continue;
            }
            let here = tile.index(col as u32, row as u32);
            for &(dx, dy) in &FORWARD_DIRS {
                let (nc, nr) = (col + dx, row + dy);
                if !at(nc, nr) {
                    continue;
                }
                if !diagonal_step_allowed(dx != 0 && dy != 0, at(col + dx, row), at(col, row + dy))
                {
                    continue;
                }
                let there = tile.index(nc as u32, nr as u32);
                union(here, there);
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Cross-tile pass — shared edges
// ---------------------------------------------------------------------------

fn union_stitch_run(uf: &mut UnionFind, built: &BuiltRegion, run: &StitchRun, band_dm: u16) {
    let Some(tile) = built.tiles.get(run.tile as usize) else {
        return;
    };
    let Some(neighbour) = built.tiles.get(run.neighbour_tile as usize) else {
        return;
    };
    let neighbour_side = run.side.opposite();
    for (a_idx, b_idx) in run.expand() {
        // A corrupted file must not panic here; `resolve_run_pair` does the bounds
        // check.
        let Some((a, b)) =
            resolve_run_pair(tile, run.side, neighbour, neighbour_side, a_idx, b_idx)
        else {
            continue;
        };
        if navigable_at(&built.flags, &built.depth_max, a, band_dm)
            && navigable_at(&built.flags, &built.depth_max, b, band_dm)
        {
            uf.union(a, b);
        }
    }
}

// ---------------------------------------------------------------------------
// Canonical numbering
// ---------------------------------------------------------------------------

/// Relabel the union-find's parent column, in place, into canonical component ids,
/// ascending by each component's smallest member index.
///
/// One ascending pass is enough because of [`UnionFind`]'s min-root union: a component's
/// root is its smallest member and `parent[i] <= i`. At cell `i` the parent `p < i`
/// already holds its component id, and a root (`p == i`) starts the next one. Nothing
/// points at blocked cells, so they become [`NO_COMPONENT`].
/// [`canonicalize_matches_the_sort_based_reference`] checks the result.
fn canonicalize(uf: UnionFind, flags: &[u8], depth_max: &[u16], band_dm: u16) -> Components {
    let mut label = uf.into_parent();
    let mut count: u32 = 0;
    for i in 0..label.len() {
        if !navigable_at(flags, depth_max, i, band_dm) {
            label[i] = NO_COMPONENT;
            continue;
        }
        let p = label[i] as usize;
        if p == i {
            label[i] = count;
            count += 1;
        } else {
            debug_assert!(p < i, "parent pointer {p} not below {i}");
            label[i] = label[p];
        }
    }
    Components { label, count }
}

// ---------------------------------------------------------------------------
// The on-disk form: SectionKind::Components, one section per band
// ---------------------------------------------------------------------------

/// Bytes per run record in a [`Components`] payload: `label`, `length`.
pub const COMPONENT_RUN_LEN: usize = 8;

/// Fixed header length of a [`super::format::SectionKind::Components`]
/// payload — [`BandTag`] plus the run table's own header.
const COMPONENTS_HEADER_LEN: usize = BAND_TAG_LEN + 24;

/// Serialize `components` as the per-band [`super::format::SectionKind::Components`]
/// payload for `tag`'s band.
///
/// ```text
/// off  len  field
/// 0    8  BandTag           which band this labelling is for
/// 8    8  cell_count   u64  labels; the runs must expand to exactly this
/// 16    4  count        u32  Components::count (distinct components)
/// 20    4  run_stride   u32  bytes per run record (COMPONENT_RUN_LEN today)
/// 24    8  run_count    u64
/// 32  ...  runs: label u32, length u32   (length is never 0)
/// ```
///
/// Run-length encoded, because a flat `u32` per cell for ten bands would be eight times
/// the size of the spatial field itself, while a row within a tile is typically one
/// label end to end. The cost is that it must be expanded on load.
/// `tests/mivnav_persist_de6ostim.rs` measures the ratio.
pub fn encode_components(tag: BandTag, components: &Components) -> Vec<u8> {
    // `decode_components` refuses a label that is neither NO_COMPONENT nor below
    // `count`, so catch one here, near its cause. `canonicalize` never produces it.
    debug_assert!(
        components
            .label
            .iter()
            .all(|&l| l == NO_COMPONENT || l < components.count),
        "a label must be NO_COMPONENT or below count"
    );
    let mut rle = ComponentsRle::default();
    rle.extend(&components.label);
    rle.finish(tag, components.count)
}

/// [`encode_components`]' run-length encoder, fed labels in flat order a slice at a
/// time, so the bounded build ([`super::bounded`]) can encode a band tile by tile
/// without holding its whole `label` column.
#[derive(Default)]
pub(crate) struct ComponentsRle {
    runs: Vec<u8>,
    run_count: u64,
    cells: u64,
    /// The open run: `(label, length)`.
    open: Option<(u32, u32)>,
}

impl ComponentsRle {
    fn push_run(&mut self, label: u32, length: u32) {
        self.runs.extend_from_slice(&label.to_le_bytes());
        self.runs.extend_from_slice(&length.to_le_bytes());
        self.run_count += 1;
    }

    /// Append `labels` (the next cells in flat order).
    pub(crate) fn extend(&mut self, labels: &[u32]) {
        self.cells += labels.len() as u64;
        for &value in labels {
            match &mut self.open {
                // A run longer than `u32::MAX` cells becomes two runs, which decode to
                // the same labels.
                Some((label, length)) if *label == value && *length < u32::MAX => *length += 1,
                _ => {
                    if let Some((label, length)) = self.open.take() {
                        self.push_run(label, length);
                    }
                    self.open = Some((value, 1));
                }
            }
        }
    }

    /// Append `length` cells all labelled `label` — the same as
    /// [`Self::extend`] over that many copies, `u32::MAX` split included.
    pub(crate) fn extend_run(&mut self, label: u32, mut length: u32) {
        self.cells += u64::from(length);
        while length > 0 {
            match &mut self.open {
                Some((l, n)) if *l == label && *n < u32::MAX => {
                    let take = length.min(u32::MAX - *n);
                    *n += take;
                    length -= take;
                }
                _ => {
                    if let Some((l, n)) = self.open.take() {
                        self.push_run(l, n);
                    }
                    self.open = Some((label, 1));
                    length -= 1;
                }
            }
        }
    }

    /// The whole section payload: header, then the runs.
    pub(crate) fn finish(mut self, tag: BandTag, count: u32) -> Vec<u8> {
        if let Some((label, length)) = self.open.take() {
            self.push_run(label, length);
        }
        let mut out = Vec::with_capacity(COMPONENTS_HEADER_LEN + self.runs.len());
        out.extend_from_slice(&tag.to_bytes());
        out.extend_from_slice(&self.cells.to_le_bytes());
        out.extend_from_slice(&count.to_le_bytes());
        out.extend_from_slice(&(COMPONENT_RUN_LEN as u32).to_le_bytes());
        out.extend_from_slice(&self.run_count.to_le_bytes());
        out.extend_from_slice(&self.runs);
        out
    }
}

/// Parse a per-band [`Components`] payload, expanding the runs.
///
/// `expected_cells` is the region's cell count from the same artifact's tile index. It
/// bounds the allocation, since the payload's own `cell_count` is untrusted, so the
/// caller must have checked it ([`super::persist::load_band`] does). It also ties the
/// two sections together: a labelling of another length would be misaligned with the
/// depth columns.
///
/// `None` on any structural problem: short header, a stride below [`COMPONENT_RUN_LEN`],
/// a truncated run table, a zero-length run, runs that do not expand to exactly
/// `expected_cells`, or a label that is neither [`NO_COMPONENT`] nor below the payload's
/// own `count`.
pub fn decode_components(bytes: &[u8], expected_cells: usize) -> Option<Components> {
    let head = bytes.get(..COMPONENTS_HEADER_LEN)?;
    let cell_count = u64::from_le_bytes(head[8..16].try_into().unwrap());
    let count = u32::from_le_bytes(head[16..20].try_into().unwrap());
    let run_stride = u32::from_le_bytes(head[20..24].try_into().unwrap()) as usize;
    let run_count = u64::from_le_bytes(head[24..32].try_into().unwrap());

    if cell_count != expected_cells as u64 {
        return None;
    }
    if run_stride < COMPONENT_RUN_LEN {
        return None;
    }
    // Checked before the loop, so a corrupted `run_count` cannot drive an unbounded walk
    // or allocation.
    let run_count = usize::try_from(run_count).ok()?;
    let need = run_count
        .checked_mul(run_stride)?
        .checked_add(COMPONENTS_HEADER_LEN)?;
    if bytes.len() < need {
        return None;
    }

    let mut label = Vec::with_capacity(expected_cells);
    for i in 0..run_count {
        let at = COMPONENTS_HEADER_LEN + i * run_stride;
        let r = &bytes[at..at + COMPONENT_RUN_LEN];
        let value = u32::from_le_bytes(r[0..4].try_into().unwrap());
        let length = u32::from_le_bytes(r[4..8].try_into().unwrap()) as usize;
        if length == 0 {
            return None;
        }
        if value != NO_COMPONENT && value >= count {
            return None;
        }
        // Refuse a run claiming more cells than the region has before allocating for it.
        if length > expected_cells - label.len() {
            return None;
        }
        label.resize(label.len() + length, value);
    }
    if label.len() != expected_cells {
        return None;
    }
    Some(Components { label, count })
}

/// [`decode_components`] without materialising the per-cell `label` column: the same
/// validation, but the result has the real `count` and an empty `label`. For the query
/// side, which never reads a per-cell label; expanding it would cost 4 bytes per region
/// cell per cached band.
pub fn decode_components_count(bytes: &[u8], expected_cells: usize) -> Option<Components> {
    let head = bytes.get(..COMPONENTS_HEADER_LEN)?;
    let cell_count = u64::from_le_bytes(head[8..16].try_into().unwrap());
    let count = u32::from_le_bytes(head[16..20].try_into().unwrap());
    let run_stride = u32::from_le_bytes(head[20..24].try_into().unwrap()) as usize;
    let run_count = u64::from_le_bytes(head[24..32].try_into().unwrap());
    if cell_count != expected_cells as u64 || run_stride < COMPONENT_RUN_LEN {
        return None;
    }
    let run_count = usize::try_from(run_count).ok()?;
    let need = run_count
        .checked_mul(run_stride)?
        .checked_add(COMPONENTS_HEADER_LEN)?;
    if bytes.len() < need {
        return None;
    }
    let mut covered = 0usize;
    for i in 0..run_count {
        let at = COMPONENTS_HEADER_LEN + i * run_stride;
        let r = &bytes[at..at + COMPONENT_RUN_LEN];
        let value = u32::from_le_bytes(r[0..4].try_into().unwrap());
        let length = u32::from_le_bytes(r[4..8].try_into().unwrap()) as usize;
        if length == 0 || (value != NO_COMPONENT && value >= count) {
            return None;
        }
        if length > expected_cells - covered {
            return None;
        }
        covered += length;
    }
    (covered == expected_cells).then_some(Components {
        label: Vec::new(),
        count,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::coords::{lat_lon_to_world, Extent};
    use crate::model::{AttrValue, Cell, CellMeta, Feature, Geometry, Polygon};
    use crate::routing::artifact::CatzocMode;
    use std::collections::BTreeMap;

    const LAT: f64 = 54.0;
    const LON: f64 = 11.0;

    fn small_region_extent() -> Extent {
        Extent::new(
            lat_lon_to_world(LAT, LON - 0.01).x,
            lat_lon_to_world(LAT, LON + 0.01).x,
            lat_lon_to_world(LAT + 0.01, LON).y,
            lat_lon_to_world(LAT - 0.01, LON).y,
        )
    }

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

    /// Open water everywhere covered, plus one square LNDARE near the middle; each test
    /// adjusts its placement and size.
    fn built_with_obstruction(half_land_m: f64, offset_m: f64) -> BuiltRegion {
        let extent = small_region_extent();
        let mid = extent.midpoint();
        let (lat, lon) = (
            crate::coords::worldy_to_lat(mid.y),
            crate::coords::worldx_to_lon(mid.x),
        );
        let dlon = offset_m / (111_320.0 * lat.to_radians().cos());
        // Coverage and a background depth always exist; LNDARE is carved out of charted
        // water. Without the DEPARE every clear-water cell would hold the
        // DEPTH_NO_COVERAGE sentinel and be excluded.
        let mut features = vec![
            area("M_COVR", lat, lon, 900.0, &[("CATCOV", AttrValue::Int(1))]),
            area(
                "DEPARE",
                lat,
                lon,
                900.0,
                &[
                    ("drval1", AttrValue::Float(20.0)),
                    ("drval2", AttrValue::Float(30.0)),
                ],
            ),
        ];
        if half_land_m > 0.0 {
            features.push(area("LNDARE", lat, lon + dlon, half_land_m, &[]));
        }
        let c = cell_of(features, 4_000);
        super::super::build::build_region(&[c], extent, CatzocMode::Off)
    }

    #[test]
    fn open_water_with_no_obstruction_is_one_component() {
        let built = built_with_obstruction(0.0, 0.0);
        let comps = label_band(&built, 5.0);
        assert_eq!(comps.count, 1);
        let any_navigable = comps.label.iter().any(|&l| l != NO_COMPONENT);
        assert!(any_navigable);
        for (i, &lbl) in comps.label.iter().enumerate() {
            if navigable_at(
                &built.flags,
                &built.depth_max,
                i,
                crate::mivnav::bands::band_to_dm(5.0),
            ) {
                assert_eq!(lbl, 0, "every navigable cell must share the one component");
            } else {
                assert_eq!(lbl, NO_COMPONENT);
            }
        }
    }

    #[test]
    fn a_wall_spanning_the_whole_region_splits_it_into_two_components() {
        // A wide, thin LNDARE strip crossing the whole region east-west, wider than the
        // region's own coverage so it spans it.
        let extent = small_region_extent();
        let mid = extent.midpoint();
        let (lat, lon) = (
            crate::coords::worldy_to_lat(mid.y),
            crate::coords::worldx_to_lon(mid.x),
        );
        let dlat = 50.0 / 111_320.0;
        let dlon = 2000.0 / (111_320.0 * lat.to_radians().cos());
        let corners = [
            lat_lon_to_world(lat - dlat, lon - dlon),
            lat_lon_to_world(lat - dlat, lon + dlon),
            lat_lon_to_world(lat + dlat, lon + dlon),
            lat_lon_to_world(lat + dlat, lon - dlon),
        ];
        let wall = feature(
            "LNDARE",
            &[],
            Geometry::Areas(vec![Polygon {
                outer: corners.to_vec(),
                holes: vec![],
            }]),
        );
        // An area LNDARE triggers no refinement on its own; the blocking-line check
        // needs line geometry, which a real chart supplies as a COALNE. Without it this
        // fixture stays at the coarsest rung and the wall barely registers.
        let coastline = feature(
            "COALNE",
            &[],
            Geometry::Lines(vec![
                vec![corners[0], corners[1]],
                vec![corners[2], corners[3]],
            ]),
        );
        let c = cell_of(
            vec![
                area("M_COVR", lat, lon, 900.0, &[("CATCOV", AttrValue::Int(1))]),
                area(
                    "DEPARE",
                    lat,
                    lon,
                    900.0,
                    &[
                        ("drval1", AttrValue::Float(20.0)),
                        ("drval2", AttrValue::Float(30.0)),
                    ],
                ),
                wall,
                coastline,
            ],
            4_000,
        );
        let built = super::super::build::build_region(&[c], extent, CatzocMode::Off);
        let comps = label_band(&built, 5.0);
        assert_eq!(comps.count, 2, "a full-span wall must split the region");
    }

    /// A 3x3 single-tile `BuiltRegion` with `land` marking which cells are `FLAG_LAND`
    /// and clear water elsewhere, to hand-place an exact diagonal checkerboard.
    fn tiny_hand_built_tile(land: &[(u32, u32)]) -> BuiltRegion {
        use super::super::field::TileEntry;
        use super::super::format::FLAG_LAND;
        let tile = TileEntry {
            origin_x: 0,
            origin_y: 0,
            cell_world: 100,
            rung: 0,
            tile_flags: 0,
            cols: 3,
            rows: 3,
            triggers: 0,
            payload_offset: 0,
        };
        let n = tile.cell_count();
        let mut flags = vec![0u8; n];
        for &(c, r) in land {
            flags[tile.index(c, r)] = FLAG_LAND;
        }
        BuiltRegion {
            tiles: vec![tile],
            depth_min: vec![50u16; n],
            depth_max: vec![100u16; n],
            flags,
            stitch: vec![],
            report: Default::default(),
        }
    }

    #[test]
    fn a_diagonal_step_across_two_blocked_notches_is_refused() {
        // (0,0) and (1,1) touch only at a corner, and both orthogonal notches, (1,0) and
        // (0,1), are land.
        let built = tiny_hand_built_tile(&[(1, 0), (0, 1)]);
        let comps = label_band(&built, 1.0);
        let a = global_index(&built.tiles[0], 0, 0);
        let b = global_index(&built.tiles[0], 1, 1);
        assert_ne!(
            comps.label[a], comps.label[b],
            "a diagonal step must not slip between two blocked notches"
        );
    }

    #[test]
    fn the_same_diagonal_joins_once_a_notch_opens() {
        // Identical layout, but only (1,0) is land. The cells must still be joined.
        let built = tiny_hand_built_tile(&[(1, 0)]);
        let comps = label_band(&built, 1.0);
        let a = global_index(&built.tiles[0], 0, 0);
        let b = global_index(&built.tiles[0], 1, 1);
        assert_eq!(
            comps.label[a], comps.label[b],
            "with one notch clear this is a normal, permitted diagonal step"
        );
    }

    #[test]
    fn cross_tile_same_rung_boundary_cells_join_one_component() {
        // Two single-tile regions, driving the union-find and stitch code directly: a
        // matching pair of navigable boundary cells must end up in one component.
        use super::super::field::{RegionLattice, TILE_CELLS};
        use super::super::stitch::compute_stitch;
        let l = RegionLattice::for_region(small_region_extent());
        let p = lat_lon_to_world(LAT, LON);
        let west = l.tile_at(3, p.x, p.y);
        let east = l.tile_at(
            3,
            west.origin_x + i32::from(west.cols) * west.cell_world,
            p.y,
        );
        let n = west.cell_count();
        let cells = TILE_CELLS as u16;
        assert_eq!(cells, west.cols);

        let mut west_t = west;
        west_t.payload_offset = 0;
        let mut east_t = east;
        east_t.payload_offset = n as u64;

        let flags = vec![0u8; n * 2]; // all clear water
        let depth_max = vec![100u16; n * 2]; // 10.0 m everywhere

        let stitch = compute_stitch(&[west_t, east_t]);
        assert!(!stitch.is_empty());

        let built = BuiltRegion {
            tiles: vec![west_t, east_t],
            depth_min: vec![50u16; n * 2],
            depth_max,
            flags,
            stitch,
            report: Default::default(),
        };
        let comps = label_band(&built, 5.0);
        assert_eq!(
            comps.count, 1,
            "clear water on both sides of a stitched seam must join"
        );
    }

    #[test]
    fn labeling_is_deterministic_across_repeated_runs() {
        let built = built_with_obstruction(300.0, 200.0);
        let first = label_band(&built, 3.0);
        for _ in 0..2 {
            assert_eq!(label_band(&built, 3.0), first);
        }
    }

    #[test]
    fn the_parallel_within_tile_pass_labels_identically_every_run() {
        // The within-tile pass runs one worker per tile. Four tiles are enough for
        // `rayon` to spread the work; repeat it so a data race would show as a different
        // labelling.
        let built = quadrants_meeting_at_a_point(&[]);
        assert!(built.tiles.len() == 4);
        let reference = label_band(&built, 3.0);
        for _ in 0..80 {
            assert_eq!(label_band(&built, 3.0), reference);
        }
    }

    #[test]
    fn slice_union_and_slice_find_match_the_shared_unionfind() {
        // `slice_find` / `slice_union` are a copy of `crate::union_find::UnionFind`'s
        // logic, offset by a base index. The same call sequence must give the same
        // roots.
        let n = 200usize;
        let base = 1_000_000usize; // a tile that does not start at 0
        let pairs = [
            (5, 9),
            (9, 5),
            (0, 199),
            (100, 50),
            (50, 51),
            (51, 52),
            (199, 100),
            (7, 7),
            (12, 40),
            (40, 12),
            (198, 3),
        ];

        let mut reference = UnionFind::new(n);
        for &(a, b) in &pairs {
            reference.union(a, b);
        }

        let mut slice: Vec<u32> = (base as u32..(base + n) as u32).collect();
        for &(a, b) in &pairs {
            slice_union(&mut slice, base, base + a, base + b);
        }

        for i in 0..n {
            assert_eq!(
                slice_find(&mut slice, base, base + i) - base,
                reference.find(i),
                "element {i} resolves to a different root than the shared UnionFind"
            );
        }
    }

    /// A simple reference for `canonicalize`: gather each component's root and smallest
    /// member, sort roots by it, then label through a root→id map.
    fn sort_based_reference(built: &BuiltRegion, band_m: f64) -> Components {
        let band_dm = super::super::bands::band_to_dm(band_m);
        let n = built.depth_min.len();
        let mut uf = UnionFind::new(n);
        for tile in &built.tiles {
            union_within_tile(
                |a, b| uf.union(a, b),
                tile,
                &built.flags,
                &built.depth_max,
                band_dm,
            );
        }
        for run in &built.stitch {
            union_stitch_run(&mut uf, built, run, band_dm);
        }
        let mut min_by_root = vec![u32::MAX; n];
        let mut root_of = vec![NO_COMPONENT; n];
        for i in 0..n {
            if !navigable_at(&built.flags, &built.depth_max, i, band_dm) {
                continue;
            }
            let r = uf.find(i);
            root_of[i] = r as u32;
            min_by_root[r] = min_by_root[r].min(i as u32);
        }
        let mut roots: Vec<usize> = (0..n).filter(|&r| min_by_root[r] != u32::MAX).collect();
        roots.sort_by_key(|&r| min_by_root[r]);
        let mut canon = vec![NO_COMPONENT; n];
        for (id, &r) in roots.iter().enumerate() {
            canon[r] = id as u32;
        }
        let label = root_of
            .iter()
            .map(|&r| {
                if r == NO_COMPONENT {
                    NO_COMPONENT
                } else {
                    canon[r as usize]
                }
            })
            .collect();
        Components {
            label,
            count: roots.len() as u32,
        }
    }

    #[test]
    fn canonicalize_matches_the_sort_based_reference() {
        // Several shapes (multi-tile stitching, blocked quadrants, an
        // obstruction splitting water) across the band ladder, including
        // bands where everything or nothing is navigable.
        let regions = [
            quadrants_meeting_at_a_point(&[]),
            quadrants_meeting_at_a_point(&["nw"]),
            quadrants_meeting_at_a_point(&["ne", "sw"]),
            built_with_obstruction(0.0, 0.0),
        ];
        for built in &regions {
            for &band_m in super::super::field::BAND_LADDER_M.iter() {
                assert_eq!(
                    label_band(built, band_m),
                    sort_based_reference(built, band_m),
                    "band {band_m}"
                );
            }
        }
    }

    #[test]
    fn a_coarser_band_is_never_more_connected_than_a_finer_one_here() {
        // True for this fixture, not for charts in general: every clear cell has the
        // same depth, so raising the band only ever blocks more of them.
        let built = built_with_obstruction(0.0, 0.0);
        let shallow = label_band(&built, 1.0);
        let deep = label_band(&built, 25.0);
        assert!(deep.count >= shallow.count);
    }

    /// Four same-rung, single-tile quadrants meeting at one point. `compute_stitch`
    /// gives no run for the two diagonal pairs (see the module docs). `blocked` names
    /// which tiles (nw/ne/sw/se) are entirely `FLAG_LAND`; the rest is clear water.
    fn quadrants_meeting_at_a_point(blocked: &[&str]) -> BuiltRegion {
        use super::super::format::FLAG_LAND;
        use super::super::stitch::compute_stitch;
        let mk = |dx: i32, dy: i32, offset: u64| TileEntry {
            origin_x: dx * 200,
            origin_y: dy * 200,
            cell_world: 100,
            rung: 0,
            tile_flags: 0,
            cols: 2,
            rows: 2,
            triggers: 0,
            payload_offset: offset,
        };
        let named = [
            ("nw", mk(0, 0, 0)),
            ("ne", mk(1, 0, 4)),
            ("sw", mk(0, 1, 8)),
            ("se", mk(1, 1, 12)),
        ];
        let n = 16;
        let mut flags = vec![0u8; n];
        for (name, tile) in &named {
            if blocked.contains(name) {
                for i in 0..4 {
                    flags[tile.payload_offset as usize + i] = FLAG_LAND;
                }
            }
        }
        let tiles: Vec<TileEntry> = named.iter().map(|&(_, t)| t).collect();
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
    fn a_diagonal_connects_across_a_quadtree_split_point() {
        // No corner-specific code is needed: nw-se and ne-sw are each joined by two edge
        // hops through the shared orthogonal sibling.
        let built = quadrants_meeting_at_a_point(&[]);
        let comps = label_band(&built, 1.0);
        assert_eq!(comps.count, 1, "an open crossroads must be one component");
    }

    #[test]
    fn blocking_one_whole_bridging_tile_still_connects_through_the_other() {
        // `ne` entirely land: nw-se can no longer join through it, but `sw` is still
        // open.
        let built = quadrants_meeting_at_a_point(&["ne"]);
        let comps = label_band(&built, 1.0);
        let nw = global_index(&built.tiles[0], 1, 1);
        let se = global_index(&built.tiles[3], 0, 0);
        assert_eq!(
            comps.label[nw], comps.label[se],
            "nw and se must still connect via sw when ne alone is blocked"
        );
    }

    #[test]
    fn blocking_both_bridging_tiles_genuinely_disconnects_the_diagonal() {
        // With both `ne` and `sw` blocked nothing joins nw and se, so they must end up
        // in different components.
        let built = quadrants_meeting_at_a_point(&["ne", "sw"]);
        let comps = label_band(&built, 1.0);
        let nw = global_index(&built.tiles[0], 1, 1);
        let se = global_index(&built.tiles[3], 0, 0);
        assert_ne!(comps.label[nw], comps.label[se]);
    }

    // -----------------------------------------------------------------
    // The on-disk form
    // -----------------------------------------------------------------

    fn tag() -> BandTag {
        BandTag {
            band_index: 4,
            band_dm: 30,
        }
    }

    fn round_trip(label: Vec<u32>, count: u32) {
        let n = label.len();
        let c = Components { label, count };
        let bytes = encode_components(tag(), &c);
        assert_eq!(BandTag::parse(&bytes), Some(tag()));
        assert_eq!(decode_components(&bytes, n), Some(c));
    }

    #[test]
    fn run_and_cell_feeds_of_the_encoder_write_identical_payloads() {
        // The bounded build feeds `ComponentsRle` whole runs per tile, the in-memory one
        // feeds it cells. Runs that continue across a feed boundary must merge.
        let labels: Vec<u32> = [7u32, 7, 7, NO_COMPONENT, NO_COMPONENT, 2, 2, 7, 7]
            .iter()
            .copied()
            .cycle()
            .take(1000)
            .collect();
        let tag = BandTag {
            band_index: 3,
            band_dm: 25,
        };
        let mut by_cell = ComponentsRle::default();
        by_cell.extend(&labels);
        let mut by_run = ComponentsRle::default();
        for chunk in labels.chunks(37) {
            let mut i = 0;
            while i < chunk.len() {
                let j = chunk[i..].iter().take_while(|&&l| l == chunk[i]).count();
                by_run.extend_run(chunk[i], j as u32);
                i += j;
            }
        }
        assert_eq!(by_cell.finish(tag, 8), by_run.finish(tag, 8));
    }

    #[test]
    fn components_round_trip_through_their_run_length_payload() {
        round_trip(Vec::new(), 0);
        round_trip(vec![NO_COMPONENT], 0);
        round_trip(vec![0, 0, 0, 1, 1, NO_COMPONENT, 0], 2);
        // Alternating labels, the worst case for a run encoding, must still be exact.
        round_trip((0..64).map(|i| i % 2).collect(), 2);
        // A long uniform run, which is the case the encoding exists for.
        round_trip(vec![NO_COMPONENT; 10_000], 0);
    }

    #[test]
    fn a_run_length_payload_beats_a_flat_column_on_realistic_labelling() {
        // A labelling shaped like a real one: long uniform stretches of water and of
        // no-coverage ground.
        let mut label = vec![NO_COMPONENT; 4096];
        label[1000..3000].fill(0);
        let n = label.len();
        let bytes = encode_components(tag(), &Components { label, count: 1 });
        assert!(
            bytes.len() * 8 < n * 4,
            "{} bytes for {} cells is not a win over a flat u32 column",
            bytes.len(),
            n
        );
    }

    #[test]
    fn a_malformed_components_payload_is_refused_and_never_panics() {
        let good = encode_components(
            tag(),
            &Components {
                label: vec![0, 0, NO_COMPONENT, 1],
                count: 2,
            },
        );
        assert!(decode_components(&good, 4).is_some());

        // Every truncation of a valid payload, byte by byte: none may
        // panic, and none may decode as if it were whole.
        for len in 0..good.len() {
            assert_eq!(decode_components(&good[..len], 4), None, "len {len}");
        }
        // A cell count that disagrees with the tile index is refused in both directions.
        assert_eq!(decode_components(&good, 3), None);
        assert_eq!(decode_components(&good, 5), None);
        assert_eq!(decode_components(&good, 0), None);

        // A zero-length run would let a payload claim any number of runs without
        // advancing.
        let mut zero_run = good.clone();
        zero_run[COMPONENTS_HEADER_LEN + 4..COMPONENTS_HEADER_LEN + 8]
            .copy_from_slice(&0u32.to_le_bytes());
        assert_eq!(decode_components(&zero_run, 4), None);

        // A run longer than the region would otherwise expand into an allocation bounded
        // only by the file's own u32.
        let mut huge_run = good.clone();
        huge_run[COMPONENTS_HEADER_LEN + 4..COMPONENTS_HEADER_LEN + 8]
            .copy_from_slice(&u32::MAX.to_le_bytes());
        assert_eq!(decode_components(&huge_run, 4), None);

        // A label at or above the payload's own component count is refused: it would
        // index a per-component table past its end.
        let mut bad_label = good.clone();
        bad_label[COMPONENTS_HEADER_LEN..COMPONENTS_HEADER_LEN + 4]
            .copy_from_slice(&99u32.to_le_bytes());
        assert_eq!(decode_components(&bad_label, 4), None);
        // ...but NO_COMPONENT itself always is, at any count.
        let mut no_comp = good.clone();
        no_comp[COMPONENTS_HEADER_LEN..COMPONENTS_HEADER_LEN + 4]
            .copy_from_slice(&NO_COMPONENT.to_le_bytes());
        assert!(decode_components(&no_comp, 4).is_some());

        // A stride below one run record could not address the table.
        let mut short_stride = good.clone();
        short_stride[20..24].copy_from_slice(&4u32.to_le_bytes());
        assert_eq!(decode_components(&short_stride, 4), None);

        // A run count that would overflow the byte-length arithmetic is
        // refused rather than wrapped into an accidental fit.
        let mut huge_runs = good.clone();
        huge_runs[24..32].copy_from_slice(&u64::MAX.to_le_bytes());
        assert_eq!(decode_components(&huge_runs, 4), None);

        // ...and pure garbage of every plausible length.
        for len in [0usize, 1, 8, 31, 32, 40, 64, 4096] {
            assert_eq!(decode_components(&vec![0xFF; len], 4), None, "len {len}");
            assert_eq!(decode_components(&vec![0x00; len], 4), None, "len {len}");
        }
    }

    #[test]
    fn a_newer_builds_wider_run_stride_still_decodes() {
        // An older reader walks a newer file's run table by its stride and reads the
        // prefix it knows.
        let c = Components {
            label: vec![0, 0, NO_COMPONENT],
            count: 1,
        };
        let wide_stride = COMPONENT_RUN_LEN + 8;
        let mut bytes = encode_components(tag(), &c);
        bytes.truncate(COMPONENTS_HEADER_LEN);
        bytes[20..24].copy_from_slice(&(wide_stride as u32).to_le_bytes());
        for (label, length) in [(0u32, 2u32), (NO_COMPONENT, 1)] {
            let mut run = vec![0u8; wide_stride];
            run[0..4].copy_from_slice(&label.to_le_bytes());
            run[4..8].copy_from_slice(&length.to_le_bytes());
            run[8..16].copy_from_slice(&0xDEAD_BEEF_CAFE_F00Du64.to_le_bytes());
            bytes.extend_from_slice(&run);
        }
        assert_eq!(decode_components(&bytes, 3), Some(c));
    }
}
