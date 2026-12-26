// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! Turns a found [`TopologyRoute`] into a coarse world-space polyline the backend can
//! run the fine search along, leg by leg.
//!
//! The fine search derives its grid resolution from all the cells it is given, so it
//! cannot be handed a corridor-scoped slice ([`super::query::corridor_scope_extent`]).
//! Instead the portal graph finds a coarse route over the whole chart set and each short
//! leg gets its own fine search with its own cells. The backend does the per-leg
//! composition (`mivnav.features.routing.routes._stitch_mivnav_coarse_route`).
//!
//! This is pure geometry over the tile lattice and portal list; the fine search and its
//! exact verifier decide what is safe.

use crate::coords::WorldXy;
use crate::routing::hazards::world_distance_m;

use super::build::BuiltRegion;
use super::portals::{portal_crossing_point, Portal};
use super::query::TopologyRoute;

/// Consecutive coarse points closer than this (metres) are merged by dropping the
/// second. It only guards against degenerate legs the fine search cannot use, such as
/// the same seam corner reached twice; real bends are whole tiles apart.
pub const MIN_COARSE_LEG_M: f64 = 200.0;

/// The coarse polyline of a found [`TopologyRoute`]: the [`portal_crossing_point`] of
/// each hop in order, dropping a point within [`MIN_COARSE_LEG_M`] of the previous kept
/// one.
///
/// Interior points only: the caller adds its own `from` and `to`, because the route's
/// endpoints are snapped to tile centres. Empty for a same-tile route, which is a valid
/// answer. A hop with an out-of-range portal or non-adjacent tiles is skipped, so a
/// corrupt file cannot cause a panic.
pub fn coarse_polyline(
    built: &BuiltRegion,
    portals: &[Portal],
    route: &TopologyRoute,
) -> Vec<WorldXy> {
    coarse_polyline_by(portals, route, |p| portal_crossing_point(built, p))
}

/// [`coarse_polyline`] with each hop placed by `point_of` instead of
/// [`portal_crossing_point`].
fn coarse_polyline_by(
    portals: &[Portal],
    route: &TopologyRoute,
    point_of: impl Fn(&Portal) -> Option<WorldXy>,
) -> Vec<WorldXy> {
    let mut out: Vec<WorldXy> = Vec::with_capacity(route.hops.len());
    for hop in &route.hops {
        let Some(portal) = portals.get(hop.portal as usize) else {
            continue;
        };
        let Some(pt) = point_of(portal) else {
            continue;
        };
        if let Some(&last) = out.last() {
            if world_distance_m(last, pt) < MIN_COARSE_LEG_M {
                continue;
            }
        }
        out.push(pt);
    }
    out
}

/// [`coarse_polyline`], with `from` prepended and `to` appended and the
/// same [`MIN_COARSE_LEG_M`] near-merge applied at both joints — the
/// full `[from, …interior…, to]` polyline a leg-stitching caller wants,
/// always at least `[from, to]`.
pub fn coarse_polyline_with_endpoints(
    built: &BuiltRegion,
    portals: &[Portal],
    route: &TopologyRoute,
    from: WorldXy,
    to: WorldXy,
) -> Vec<WorldXy> {
    with_endpoints(coarse_polyline(built, portals, route), from, to)
}

/// [`coarse_polyline_with_endpoints`], each hop placed at the deepest part
/// of its crossing ([`super::portals::portal_deep_point`]) rather than its
/// middle — what a stitched route should actually aim at.
pub fn coarse_polyline_with_endpoints_deep(
    built: &BuiltRegion,
    portals: &[Portal],
    route: &TopologyRoute,
    from: WorldXy,
    to: WorldXy,
    depth_min_at: &impl Fn(usize) -> Option<u16>,
) -> Vec<WorldXy> {
    let interior = coarse_polyline_by(portals, route, |p| {
        super::portals::portal_deep_point(built, p, depth_min_at)
    });
    with_endpoints(interior, from, to)
}

fn with_endpoints(interior: Vec<WorldXy>, from: WorldXy, to: WorldXy) -> Vec<WorldXy> {
    let mut out: Vec<WorldXy> = Vec::with_capacity(interior.len() + 2);
    out.push(from);
    for pt in interior {
        if world_distance_m(*out.last().expect("from was pushed"), pt) >= MIN_COARSE_LEG_M {
            out.push(pt);
        }
    }
    // `to` replaces every trailing interior point within the merge distance, hence a
    // loop: `coarse_polyline` only spaces interior points against each other. `out.len()
    // > 1` keeps `from`.
    while out.len() > 1 && world_distance_m(*out.last().expect("non-empty"), to) < MIN_COARSE_LEG_M
    {
        out.pop();
    }
    out.push(to);
    out
}

/// Which cells a straight line may cross, for [`straighten_polyline`]:
/// `navigable(global cell index)`. A closure so the query side can read
/// the mmap'd columns in place ([`super::OpenArtifact::surely_navigable_cell`])
/// and a test can use a decoded [`BuiltRegion`]'s own columns.
pub trait CellNavigable {
    fn navigable(&self, global: usize) -> bool;
}

impl<F: Fn(usize) -> bool> CellNavigable for F {
    fn navigable(&self, global: usize) -> bool {
        self(global)
    }
}

/// Drop every corridor point a straight line can skip: from each kept point, extend to
/// the farthest following point the straight segment reaches through `nav` cells only.
/// The first and last point are always kept.
///
/// The interior points are tile-edge crossings, so a route stitched through all of them
/// would follow the tile grid even in open water.
///
/// The segment is sampled every half cell. The anchor's own cell is not checked, nor the
/// destination's (it may be a graced snap off a blocked cell); a corner the line ends at
/// must itself pass `nav`.
pub fn straighten_polyline(
    built: &BuiltRegion,
    nav: &impl CellNavigable,
    pts: &[WorldXy],
) -> Vec<WorldXy> {
    if pts.len() <= 2 {
        return pts.to_vec();
    }
    let mut out = vec![pts[0]];
    let mut anchor = 0;
    while anchor < pts.len() - 1 {
        let mut next = anchor + 1;
        let mut j = anchor + 2;
        let last = pts.len() - 1;
        while j < pts.len() && line_of_sight(built, nav, pts[anchor], pts[j], j == last) {
            next = j;
            j += 1;
        }
        out.push(pts[next]);
        anchor = next;
    }
    out
}

/// Is every sample of `a -> b` in a `nav` cell (bar `a`'s own cell, and
/// `b`'s when `exempt_b`)?
fn line_of_sight(
    built: &BuiltRegion,
    nav: &impl CellNavigable,
    a: WorldXy,
    b: WorldXy,
    exempt_b: bool,
) -> bool {
    use super::bands::global_index;
    use super::query::find_tile;
    let cell_at = |p: WorldXy, hint: &mut Option<u32>| -> Option<(usize, i32)> {
        let tile_ix = match *hint {
            Some(t) if built.tiles[t as usize].cell_of(p).is_some() => t,
            _ => find_tile(built, p)?,
        };
        *hint = Some(tile_ix);
        let tile = &built.tiles[tile_ix as usize];
        let (c, r) = tile.cell_of(p)?;
        Some((global_index(tile, c, r), tile.cell_world))
    };
    let mut hint = None;
    let Some((ga, _)) = cell_at(a, &mut hint) else {
        return false;
    };
    let Some((gb, _)) = cell_at(b, &mut hint) else {
        return false;
    };
    let (dx, dy) = (f64::from(b.x - a.x), f64::from(b.y - a.y));
    let len = dx.hypot(dy);
    if len == 0.0 {
        return true;
    }
    hint = None;
    let mut t = 0.0f64;
    while t <= len {
        let p = WorldXy::new(
            a.x + (dx * t / len).round() as i32,
            a.y + (dy * t / len).round() as i32,
        );
        let Some((g, cell_world)) = cell_at(p, &mut hint) else {
            return false;
        };
        if g != ga && !(exempt_b && g == gb) && !nav.navigable(g) {
            return false;
        }
        t += (f64::from(cell_world) / 2.0).max(1.0);
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::coords::lat_lon_to_world;
    use crate::mivnav::build::{BuildReport, BuiltRegion};
    use crate::mivnav::field::TileEntry;
    use crate::mivnav::query::{TopologyHop, TopologyRoute};

    // `cols * CELL_WORLD` world units ~ 2.8 km at the strip's latitude —
    // comfortably more than MIN_COARSE_LEG_M, so adjacent seams are never
    // merged just for being adjacent.
    const CELL_WORLD: i32 = 4096;
    const COLS: u16 = 16;
    const ROWS: u16 = 16;

    /// A horizontal strip of `n` identical square tiles near 55°N 10°E, tile `k` one
    /// tile-width east of tile `k - 1`. Payload columns are left empty: nothing here
    /// reads them.
    fn strip(n: u32) -> BuiltRegion {
        let anchor = lat_lon_to_world(55.0, 10.0);
        let tiles = (0..n)
            .map(|k| TileEntry {
                origin_x: anchor.x + k as i32 * i32::from(COLS) * CELL_WORLD,
                origin_y: anchor.y,
                cell_world: CELL_WORLD,
                rung: 0,
                tile_flags: 0,
                cols: COLS,
                rows: ROWS,
                triggers: 0,
                payload_offset: 0,
            })
            .collect();
        BuiltRegion {
            tiles,
            depth_min: Vec::new(),
            depth_max: Vec::new(),
            flags: Vec::new(),
            stitch: Vec::new(),
            report: BuildReport::default(),
        }
    }

    #[test]
    fn straightening_drops_corridor_points_a_straight_line_can_skip() {
        let mut built = strip(2);
        for (k, t) in built.tiles.iter_mut().enumerate() {
            t.payload_offset = (k * usize::from(COLS) * usize::from(ROWS)) as u64;
        }
        let centre = |tile: usize, col: u32, row: u32| built.tiles[tile].centre_of(col, row);
        let a = centre(0, 1, 8);
        let b = centre(0, 8, 2);
        let c = centre(1, 4, 13);
        let d = centre(1, 14, 8);
        let zigzag = [a, b, c, d];

        // Open water: only the two ends survive.
        let open = |_g: usize| true;
        assert_eq!(straighten_polyline(&built, &open, &zigzag), vec![a, d]);

        // A wall down tile 0's column 10 with a gap at rows 1-4: the
        // corner at `b` (lined up with the gap) is the only one that stays
        // (`a -> c` and `a -> d` hit the wall around rows 8-10).
        let wall_col = 10usize;
        let blocked = |g: usize| {
            g < usize::from(COLS) * usize::from(ROWS)
                && g % usize::from(COLS) == wall_col
                && !(1..=4).contains(&(g / usize::from(COLS)))
        };
        let nav = |g: usize| !blocked(g);
        assert_eq!(straighten_polyline(&built, &nav, &zigzag), vec![a, b, d]);
    }

    fn seam_x(built: &BuiltRegion, left_tile: u32) -> i32 {
        let t = &built.tiles[left_tile as usize];
        t.origin_x + i32::from(t.cols) * t.cell_world
    }

    /// An East-facing portal on tile `t`'s shared seam with tile `t + 1`,
    /// spanning tile rows `[start, end)` of the seam.
    fn east_portal(id: u32, t: u32, start: u16, end: u16) -> Portal {
        Portal {
            id,
            component: 0,
            tile: t,
            tile_start: start,
            tile_end: end,
            neighbour_tile: t + 1,
            neighbour_start: start,
            neighbour_end: end,
            max_draft_dm: 50,
            min_horizontal_width_dm: 2000,
            touches_fairway: false,
            touches_tss: false,
            piece: 0,
            neighbour_piece: 0,
            lower_bound_cost_mm: 0,
        }
    }

    fn hop(portal: u32, tile: u32) -> TopologyHop {
        TopologyHop {
            portal,
            tile,
            neighbour_tile: tile + 1,
        }
    }

    fn route(hops: Vec<TopologyHop>) -> TopologyRoute {
        TopologyRoute {
            start_tile: 0,
            goal_tile: hops.last().map_or(0, |h| h.neighbour_tile),
            hops,
            cost_mm: 0,
            demoted_portals: Vec::new(),
            directional_penalized_portals: Vec::new(),
        }
    }

    #[test]
    fn one_crossing_point_per_hop_in_order_on_each_seam() {
        let built = strip(3);
        let portals = vec![east_portal(0, 0, 0, ROWS), east_portal(1, 1, 0, ROWS)];
        let line = coarse_polyline(&built, &portals, &route(vec![hop(0, 0), hop(1, 1)]));
        assert_eq!(line.len(), 2);
        assert_eq!(line[0].x, seam_x(&built, 0));
        assert_eq!(line[1].x, seam_x(&built, 1));
        // Full-seam span -> midpoint row -> same y for both.
        assert_eq!(line[0].y, line[1].y);
    }

    #[test]
    fn a_same_tile_route_has_no_interior_points() {
        let built = strip(2);
        let portals = vec![east_portal(0, 0, 0, ROWS)];
        assert!(coarse_polyline(&built, &portals, &route(vec![])).is_empty());
    }

    #[test]
    fn consecutive_duplicate_crossings_are_merged() {
        let built = strip(3);
        // Two portals on the same seam (0|1) with the identical span ->
        // the identical crossing point -> the second is dropped. hop 2
        // crosses the next seam and is kept.
        let portals = vec![
            east_portal(0, 0, 4, 12),
            east_portal(1, 0, 4, 12),
            east_portal(2, 1, 0, ROWS),
        ];
        let line = coarse_polyline(
            &built,
            &portals,
            &route(vec![hop(0, 0), hop(1, 0), hop(2, 1)]),
        );
        assert_eq!(line.len(), 2);
        assert_eq!(line[0].x, seam_x(&built, 0));
        assert_eq!(line[1].x, seam_x(&built, 1));
    }

    #[test]
    fn an_out_of_range_portal_index_is_skipped_not_panicked() {
        let built = strip(3);
        let portals = vec![east_portal(0, 0, 0, ROWS)];
        let line = coarse_polyline(&built, &portals, &route(vec![hop(0, 0), hop(9, 1)]));
        assert_eq!(line.len(), 1);
        assert_eq!(line[0].x, seam_x(&built, 0));
    }

    #[test]
    fn endpoints_wrapper_always_brackets_from_and_to() {
        let built = strip(3);
        let portals = vec![east_portal(0, 0, 0, ROWS), east_portal(1, 1, 0, ROWS)];
        // Well clear of the strip's own seams (tiles are ~2.8 km wide).
        let west = built.tiles[0].origin_x;
        let mid_y = built.tiles[0].origin_y + i32::from(ROWS) * CELL_WORLD / 2;
        let from = WorldXy::new(west - 10 * CELL_WORLD, mid_y);
        let to = WorldXy::new(seam_x(&built, 1) + 10 * CELL_WORLD, mid_y);
        let line = coarse_polyline_with_endpoints(
            &built,
            &portals,
            &route(vec![hop(0, 0), hop(1, 1)]),
            from,
            to,
        );
        assert_eq!(*line.first().unwrap(), from);
        assert_eq!(*line.last().unwrap(), to);
        assert_eq!(line.len(), 4);
    }

    #[test]
    fn endpoints_wrapper_on_a_same_tile_route_is_just_from_to() {
        let built = strip(2);
        let portals: Vec<Portal> = Vec::new();
        let from = WorldXy::new(0, 0);
        let to = WorldXy::new(100, 100);
        let line = coarse_polyline_with_endpoints(&built, &portals, &route(vec![]), from, to);
        assert_eq!(line, vec![from, to]);
    }

    #[test]
    fn the_trailing_to_merge_drops_every_interior_point_near_the_destination() {
        // Small cells, so two surviving interior points can both sit within the merge
        // distance of `to`.
        let anchor = lat_lon_to_world(55.0, 10.0);
        let cw: i32 = 512;
        let rows: u16 = 32;
        let cols: u16 = 16;
        let tile = |k: u32| TileEntry {
            origin_x: anchor.x + k as i32 * i32::from(cols) * cw,
            origin_y: anchor.y,
            cell_world: cw,
            rung: 0,
            tile_flags: 0,
            cols,
            rows,
            triggers: 0,
            payload_offset: 0,
        };
        let built = BuiltRegion {
            tiles: vec![tile(0), tile(1)],
            depth_min: Vec::new(),
            depth_max: Vec::new(),
            flags: Vec::new(),
            stitch: Vec::new(),
            report: BuildReport::default(),
        };
        // Two crossings on one seam, ~219 m apart, so both survive `coarse_polyline`. An
        // artificial route that only exercises the trailing merge.
        let portals = vec![east_portal(0, 0, 10, 14), east_portal(1, 0, 20, 24)];
        let a = portal_crossing_point(&built, &portals[0]).unwrap();
        let b = portal_crossing_point(&built, &portals[1]).unwrap();
        assert!(
            world_distance_m(a, b) >= MIN_COARSE_LEG_M,
            "both interior points survive"
        );
        // `to` at the seam, midway between the two crossings: within the
        // slack of both.
        let to = WorldXy::new(a.x, (a.y + b.y) / 2);
        assert!(world_distance_m(a, to) < MIN_COARSE_LEG_M);
        assert!(world_distance_m(b, to) < MIN_COARSE_LEG_M);

        let from = WorldXy::new(anchor.x - 20 * cw, to.y);
        let line = coarse_polyline_with_endpoints(
            &built,
            &portals,
            &route(vec![hop(0, 0), hop(1, 0)]),
            from,
            to,
        );
        assert_eq!(
            line,
            vec![from, to],
            "both near-`to` interior points dropped, not just one"
        );
    }
}
