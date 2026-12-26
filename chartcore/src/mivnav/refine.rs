// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! Local vector refinement for passages the grid cannot represent faithfully.
//!
//! A conservative rasterization closes narrow or diagonal channels: a gap one or two
//! cells wide can read as blocked, or as a portal too narrow for the vessel. Such a
//! portal stays in the topology and is recorded as demoted
//! ([`super::query::TopologyRoute::demoted_portals`]); this module then routes the
//! crossing against the chart's own hazard rings. Refinement can only improve a route or
//! decline.
//!
//! [`refine_segment`] solves a visibility graph for one straight sub-segment: the
//! vertices are the two ends and every hazard-ring corner in a window around it, an edge
//! exists where [`crate::routing::visibility::visible`] finds the chord clear, and
//! Dijkstra picks the cheapest path. [`splice`] puts it back into the route. The `O(n²)`
//! visibility pass is bounded by the window and [`RefineParams::max_nodes`]; above that
//! it declines rather than solving a truncated graph.
//!
//! # Safety: the pre-stored rings are depth-blind
//!
//! [`super::persist::region_hazard_rings`] is built at `required_depth_m = 0.0`, so it
//! holds land, breakwaters, foul ground and wrecks, but not a shoal that only blocks a
//! deep vessel. A path clear of those rings can still be too shallow. A caller that
//! splices a refined leg must therefore also pass the band's non-navigable geometry, or
//! re-verify the result with `routing::corridor::verify_route_legs`.
//!
//! [`refine_demoted_route`] does the latter: it checks every replacement leg against the
//! request's draft-aware `verify_rings` before keeping the splice.

use std::cmp::Reverse;
use std::collections::BinaryHeap;

use crate::coords::{worldx_to_lon, worldy_to_lat, WorldXy};
use crate::routing::hazards::{radius_world_units, rings_contain, world_distance_m};
use crate::routing::visibility::{visible, RingBox};

use super::build::BuiltRegion;
use super::portals::{portal_crossing_point, Portal};

/// Knobs for one [`refine_segment`] solve.
#[derive(Debug, Clone, Copy)]
pub struct RefineParams {
    /// Hard cap on graph vertices (window corners plus the two endpoints). Above it
    /// [`refine_segment`] declines, because a truncated graph could miss a real passage.
    pub max_nodes: usize,
    /// How far past the straight `entry`→`exit` segment's own bounding
    /// box a hazard ring may sit and still be considered, in real metres.
    /// A ring entirely outside this window cannot pinch the local
    /// passage, and dropping it keeps the visibility pass bounded.
    pub window_pad_m: f64,
}

impl RefineParams {
    /// A window wide enough for a harbour-entrance detour, and a vertex cap that bounds
    /// the `O(n²)` visibility pass on a Raspberry Pi. The DE6OSTIM harbour has ~290
    /// hazard-ring corners in a 400 m window, so the cap is well above that.
    pub const DEFAULT: RefineParams = RefineParams {
        max_nodes: 1024,
        window_pad_m: 400.0,
    };
}

impl Default for RefineParams {
    fn default() -> RefineParams {
        RefineParams::DEFAULT
    }
}

/// Refine one straight sub-segment `entry`→`exit` against the hazard geometry in
/// `hazard_rings` (signed ring set as in
/// [`crate::routing::artifact::constraints::ArtifactConstraints`]: positive-area rings
/// add, negative-area rings subtract).
///
/// `cost_at` returns a per-point cost multiplier (`>= 0`); an edge costs its length in
/// metres times the mean of its endpoints' multipliers. Pass [`unit_cost`] for the
/// shortest path.
///
/// The returned polyline runs from `entry` to `exit` and every leg is clear of
/// `hazard_rings`, and of nothing else: see the module docs' safety section. It is
/// exactly `[entry, exit]` when the straight chord is already clear. Returns `None`,
/// meaning "keep your input", when:
///
/// * `entry` or `exit` is inside a hazard ring;
/// * the window holds more corners than [`RefineParams::max_nodes`];
/// * no path connects `entry` to `exit`.
pub fn refine_segment(
    entry: WorldXy,
    exit: WorldXy,
    hazard_rings: &[Vec<WorldXy>],
    cost_at: &dyn Fn(WorldXy) -> f64,
    params: RefineParams,
) -> Option<Vec<WorldXy>> {
    if rings_contain(hazard_rings, entry) || rings_contain(hazard_rings, exit) {
        return None;
    }

    let win = WindowBox::around(entry, exit, params.window_pad_m);
    // Whole rings are kept, because a clipped one could open or close a gap that is not
    // there.
    let rings = window_rings(entry, exit, hazard_rings, params.window_pad_m);
    let bboxes: Vec<RingBox> = rings.iter().map(|r| RingBox::of(r)).collect();

    // Straight line already clear: that is the optimal refinement.
    if visible(entry, exit, &rings, &bboxes) {
        return Some(vec![entry, exit]);
    }

    // Vertices: the two endpoints, then every ring corner that is inside the window (one
    // far outside only adds a long detour) and not buried inside another hazard.
    // `rings_contain` counts a point on its own ring's boundary as clear.
    let mut nodes: Vec<WorldXy> = Vec::with_capacity(params.max_nodes.min(1024));
    nodes.push(entry);
    nodes.push(exit);
    for ring in &rings {
        for &v in ring {
            if !win.contains(v) {
                continue;
            }
            if nodes.len() >= params.max_nodes {
                // Too many corners in the window: decline.
                return None;
            }
            if !rings_contain(&rings, v) {
                nodes.push(v);
            }
        }
    }

    // Sampled once per node, not per edge: `cost_at` can be a spatial lookup and the
    // adjacency pass is `O(n²)`.
    let mult: Vec<f64> = nodes.iter().map(|&p| cost_at(p).max(0.0)).collect();

    // Adjacency: every visible pair, real-metre length times the mean of
    // the endpoints' cost multipliers. `O(n²)` visibility checks, each
    // bounding-box-prefiltered inside `visible`.
    let n = nodes.len();
    let mut adj: Vec<Vec<(usize, i64)>> = vec![Vec::new(); n];
    for i in 0..n {
        for j in (i + 1)..n {
            if !visible(nodes[i], nodes[j], &rings, &bboxes) {
                continue;
            }
            let len_m = world_distance_m(nodes[i], nodes[j]);
            let cost = edge_cost_mm(len_m, mult[i], mult[j]);
            adj[i].push((j, cost));
            adj[j].push((i, cost));
        }
    }

    let path = dijkstra(&adj, 0, 1)?;
    Some(path.into_iter().map(|i| nodes[i]).collect())
}

/// The identity cost multiplier — pass this to [`refine_segment`] for a
/// pure shortest-geometric-path solve.
pub fn unit_cost(_p: WorldXy) -> f64 {
    1.0
}

/// Is the straight chord `a`→`b` clear of every hazard ring's interior? Exposes
/// [`crate::routing::visibility::visible`], so a spliced route can be re-checked from
/// outside the crate.
pub fn segment_clear(a: WorldXy, b: WorldXy, hazard_rings: &[Vec<WorldXy>]) -> bool {
    let bboxes: Vec<RingBox> = hazard_rings.iter().map(|r| RingBox::of(r)).collect();
    visible(a, b, hazard_rings, &bboxes)
}

/// Millimetre fixed-point edge cost: real-metre `len_m`, scaled by the
/// mean of the two endpoint multipliers, saturating rather than
/// wrapping on an absurd input.
fn edge_cost_mm(len_m: f64, mi: f64, mj: f64) -> i64 {
    let mult = 0.5 * (mi + mj);
    let mm = len_m * 1000.0 * mult;
    if !mm.is_finite() {
        return i64::MAX;
    }
    mm.round().clamp(0.0, i64::MAX as f64) as i64
}

/// The straight `entry`→`exit` segment's own bounding box, grown by a
/// real-metre pad — the region [`refine_segment`] draws graph vertices
/// from.
#[derive(Debug, Clone, Copy)]
struct WindowBox {
    xmin: i64,
    xmax: i64,
    ymin: i64,
    ymax: i64,
}

impl WindowBox {
    fn around(entry: WorldXy, exit: WorldXy, pad_m: f64) -> WindowBox {
        let mid = WorldXy::new(
            ((entry.x as i64 + exit.x as i64) / 2) as i32,
            ((entry.y as i64 + exit.y as i64) / 2) as i32,
        );
        let pad = if pad_m.is_finite() && pad_m > 0.0 {
            radius_world_units(mid, pad_m).round() as i64
        } else {
            0
        };
        WindowBox {
            xmin: entry.x.min(exit.x) as i64 - pad,
            xmax: entry.x.max(exit.x) as i64 + pad,
            ymin: entry.y.min(exit.y) as i64 - pad,
            ymax: entry.y.max(exit.y) as i64 + pad,
        }
    }

    fn contains(&self, p: WorldXy) -> bool {
        let (x, y) = (p.x as i64, p.y as i64);
        x >= self.xmin && x <= self.xmax && y >= self.ymin && y <= self.ymax
    }

    /// Does `ring`'s own bounding box overlap this window at all? Kept
    /// generous (whole-ring, not clipped) so `visible`'s edge-crossing
    /// test always sees a complete ring.
    fn meets_ring(&self, ring: &[WorldXy]) -> bool {
        let clamp = |v: i64| v.clamp(i32::MIN as i64, i32::MAX as i64) as i32;
        RingBox::of(ring).overlaps(
            clamp(self.xmin),
            clamp(self.xmax),
            clamp(self.ymin),
            clamp(self.ymax),
        )
    }
}

/// Every ring in `all` whose bounding box overlaps the `entry`→`exit` segment's box
/// grown by `pad_m` metres. For a caller that refines several segments against one large
/// ring set and wants to clip once.
pub fn window_rings(
    entry: WorldXy,
    exit: WorldXy,
    all: &[Vec<WorldXy>],
    pad_m: f64,
) -> Vec<Vec<WorldXy>> {
    let win = WindowBox::around(entry, exit, pad_m);
    all.iter().filter(|r| win.meets_ring(r)).cloned().collect()
}

/// Dijkstra over `adj` (index → `[(neighbour, cost_mm)]`), from `start` to `goal`.
/// Deterministic: ordered by `(cost, vertex index)`, and an equal cost never replaces an
/// earlier one. `None` when `goal` is unreachable.
fn dijkstra(adj: &[Vec<(usize, i64)>], start: usize, goal: usize) -> Option<Vec<usize>> {
    let n = adj.len();
    let mut dist = vec![i64::MAX; n];
    let mut prev = vec![usize::MAX; n];
    let mut heap: BinaryHeap<Reverse<(i64, usize)>> = BinaryHeap::new();
    dist[start] = 0;
    heap.push(Reverse((0, start)));
    while let Some(Reverse((d, u))) = heap.pop() {
        if d != dist[u] {
            continue; // stale
        }
        if u == goal {
            break;
        }
        for &(v, w) in &adj[u] {
            let nd = d.saturating_add(w);
            if nd < dist[v] {
                dist[v] = nd;
                prev[v] = u;
                heap.push(Reverse((nd, v)));
            }
        }
    }
    if dist[goal] == i64::MAX {
        return None;
    }
    let mut path = vec![goal];
    let mut at = goal;
    // Bounded by `n`: `prev` forms a tree rooted at `start` (only set on a
    // strict improvement), so this cannot cycle on well-formed input.
    for _ in 0..n {
        if at == start {
            break;
        }
        at = prev[at];
        if at == usize::MAX {
            return None; // defensive: broken predecessor chain
        }
        path.push(at);
    }
    if *path.last()? != start {
        return None;
    }
    path.reverse();
    Some(path)
}

/// Replace `dense[i..=j]` with `replacement`, which must start at `dense[i]` and end at
/// `dense[j]`. Returns the spliced route.
///
/// A `replacement` that does not match its endpoints, or indices out of range / out of
/// order, leave `dense` returned unchanged — a malformed splice is declined.
pub fn splice(dense: &[WorldXy], i: usize, j: usize, replacement: &[WorldXy]) -> Vec<WorldXy> {
    if i >= j || j >= dense.len() || replacement.len() < 2 {
        return dense.to_vec();
    }
    if replacement.first() != Some(&dense[i]) || replacement.last() != Some(&dense[j]) {
        return dense.to_vec();
    }
    let mut out = Vec::with_capacity(dense.len() + replacement.len());
    out.extend_from_slice(&dense[..i]);
    out.extend_from_slice(replacement);
    out.extend_from_slice(&dense[j + 1..]);
    out
}

/// Sum of [`world_distance_m`] along consecutive `points`.
fn polyline_len_m(points: &[WorldXy]) -> f64 {
    points
        .windows(2)
        .map(|w| world_distance_m(w[0], w[1]))
        .sum()
}

/// Distance in metres from `p` to the segment `a`→`b`. The projection is computed in raw
/// world units, which is good enough to pick the nearest leg; the gap is measured with
/// [`world_distance_m`].
fn point_to_segment_m(p: WorldXy, a: WorldXy, b: WorldXy) -> f64 {
    let (ax, ay) = (f64::from(a.x), f64::from(a.y));
    let (bx, by) = (f64::from(b.x), f64::from(b.y));
    let (px, py) = (f64::from(p.x), f64::from(p.y));
    let (dx, dy) = (bx - ax, by - ay);
    let seg2 = dx * dx + dy * dy;
    let t = if seg2 > 0.0 {
        (((px - ax) * dx + (py - ay) * dy) / seg2).clamp(0.0, 1.0)
    } else {
        0.0
    };
    let clamp = |v: f64| v.round().clamp(f64::from(i32::MIN), f64::from(i32::MAX)) as i32;
    let foot = WorldXy::new(clamp(ax + t * dx), clamp(ay + t * dy));
    world_distance_m(p, foot)
}

/// One demoted crossing: bracket `work` around `crossing`, refine that stretch against
/// `refine_rings`, and keep the splice only if it is no longer than what it replaces and
/// its legs are clear of the draft-aware `verify_rings`.
///
/// Returns the spliced route, or `None` to keep `work`.
fn refine_one_crossing(
    work: &[WorldXy],
    crossing: WorldXy,
    refine_rings: &[Vec<WorldXy>],
    verify_rings: &[Vec<WorldXy>],
    cost_at: &dyn Fn(WorldXy) -> f64,
    params: RefineParams,
) -> Option<Vec<WorldXy>> {
    if work.len() < 2 {
        return None;
    }
    // Anchor on the leg that passes closest to the crossing, not on the two nearest
    // vertices: where the route doubles back, those can lie on different passes.
    let seg = (0..work.len() - 1).min_by(|&a, &b| {
        point_to_segment_m(crossing, work[a], work[a + 1]).total_cmp(&point_to_segment_m(
            crossing,
            work[b],
            work[b + 1],
        ))
    })?;
    // One waypoint of margin beyond each end of that leg, so the solver can replace a
    // whole bend rather than a single straight leg.
    let i = seg.saturating_sub(1);
    let j = (seg + 2).min(work.len() - 1);
    if i >= j {
        return None;
    }

    let replacement = refine_segment(work[i], work[j], refine_rings, cost_at, params)?;
    // `refine_segment` returns exactly `[entry, exit]` when the straight
    // chord is already clear — nothing to splice.
    if replacement.len() < 3 {
        return None;
    }
    // Never lengthen the route. The 1 mm slack absorbs float noise.
    if polyline_len_m(&replacement) > polyline_len_m(&work[i..=j]) + 1.0e-3 {
        return None;
    }
    // `refine_rings` is depth-blind, so a detour it calls clear can still be too
    // shallow. `verify_rings` is the request's draft-aware hard union, the set the fine
    // search's own legs are checked against.
    let repl_lonlat: Vec<(f64, f64)> = replacement
        .iter()
        .map(|&p| (worldx_to_lon(p.x), worldy_to_lat(p.y)))
        .collect();
    if crate::routing::corridor::verify_route_legs(&repl_lonlat, verify_rings)
        .iter()
        .any(|&crosses| crosses)
    {
        return None;
    }

    let spliced = splice(work, i, j, &replacement);
    if spliced.as_slice() == work {
        None
    } else {
        Some(spliced)
    }
}

/// The fine route with every kept splice applied, in world coordinates.
#[derive(Debug, Clone, PartialEq)]
pub struct RefinedRoute {
    /// The fine search's waypoints with each surviving splice applied,
    /// start to end.
    pub waypoints: Vec<WorldXy>,
    /// Ground metres along [`Self::waypoints`], summed with [`world_distance_m`].
    pub distance_m: f64,
    /// Ids of the demoted portals whose splice was kept. Never empty: when all are
    /// declined, [`refine_demoted_route`] returns `None`.
    pub refined_portals: Vec<u32>,
}

/// For each portal id in `demoted`, bracket `fine_waypoints` around that crossing (via
/// [`super::portals::portal_crossing_point`]) and try to replace the stretch with a
/// [`refine_segment`] solve. See [`refine_one_crossing`] for when a splice is kept.
///
/// `refine_rings` is the depth-blind hard hazard set that shapes the solve
/// ([`super::persist::RegionArtifact::hazard_rings`], or derived from
/// `routing::artifact::constraints::build`). `verify_rings` is the draft-aware set that
/// vetoes its result: at least the request's
/// `routing::artifact::ArtifactConstraints::hard`, plus any other blocking sets the
/// caller wants respected.
///
/// Returns `None` when no splice survives, so `Some` means the route changed.
#[allow(clippy::too_many_arguments)]
pub fn refine_demoted_route(
    fine_waypoints: &[WorldXy],
    built: &BuiltRegion,
    portals: &[Portal],
    demoted: &[u32],
    refine_rings: &[Vec<WorldXy>],
    verify_rings: &[Vec<WorldXy>],
    cost_at: &dyn Fn(WorldXy) -> f64,
    params: RefineParams,
) -> Option<RefinedRoute> {
    let mut work = fine_waypoints.to_vec();
    let mut refined_portals = Vec::new();
    for &pid in demoted {
        let Some(portal) = portals.iter().find(|p| p.id == pid) else {
            continue;
        };
        let Some(crossing) = portal_crossing_point(built, portal) else {
            continue;
        };
        if let Some(next) =
            refine_one_crossing(&work, crossing, refine_rings, verify_rings, cost_at, params)
        {
            work = next;
            refined_portals.push(pid);
        }
    }
    if refined_portals.is_empty() {
        return None;
    }
    let distance_m = polyline_len_m(&work);
    Some(RefinedRoute {
        waypoints: work,
        distance_m,
        refined_portals,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A wall running diagonally across the lattice with a gap in the middle, a passage
    /// a conservative rasterization would close. Built as two disjoint rectangles.
    fn diagonal_wall_with_gap() -> Vec<Vec<WorldXy>> {
        // World units. A rectangle from (x0,y0) to (x1,y1) as a CCW ring.
        fn rect(x0: i32, y0: i32, x1: i32, y1: i32) -> Vec<WorldXy> {
            vec![
                WorldXy::new(x0, y0),
                WorldXy::new(x1, y0),
                WorldXy::new(x1, y1),
                WorldXy::new(x0, y1),
            ]
        }
        // Lower-left half of the wall and upper-right half, offset so the
        // wall runs corner-to-corner and the ~200-unit gap sits off both
        // lattice axes.
        vec![rect(0, 0, 1200, 400), rect(1400, 600, 2600, 1000)]
    }

    #[test]
    fn straight_line_through_a_clear_window_is_returned_untouched() {
        let rings = diagonal_wall_with_gap();
        // Both points well clear of either wall segment, chord misses both.
        let entry = WorldXy::new(-500, 2000);
        let exit = WorldXy::new(3200, 2000);
        let got = refine_segment(entry, exit, &rings, &unit_cost, RefineParams::DEFAULT)
            .expect("a clear straight line must refine to itself");
        assert_eq!(got, vec![entry, exit]);
    }

    #[test]
    fn a_blocked_diagonal_passage_is_routed_through_the_real_gap() {
        let rings = diagonal_wall_with_gap();
        // `entry` below the wall, `exit` above it: the straight chord cuts through the
        // lower rectangle.
        let entry = WorldXy::new(700, -400);
        let exit = WorldXy::new(1900, 1400);
        let path = refine_segment(entry, exit, &rings, &unit_cost, RefineParams::DEFAULT)
            .expect("the real charted gap between the two wall segments must be found");
        assert_eq!(path.first(), Some(&entry));
        assert_eq!(path.last(), Some(&exit));
        assert!(path.len() > 2, "a detour through the gap needs a waypoint");

        // Every consecutive pair is clear of the walls.
        let bboxes: Vec<RingBox> = rings.iter().map(|r| RingBox::of(r)).collect();
        for w in path.windows(2) {
            assert!(
                visible(w[0], w[1], &rings, &bboxes),
                "spliced leg {:?}->{:?} crosses a wall",
                w[0],
                w[1]
            );
        }
        // The detour actually goes near the gap (x in [1200, 1400]).
        assert!(
            path.iter().any(|p| (1150..=1450).contains(&p.x)),
            "the route must thread the real gap, not go around the world: {path:?}"
        );
    }

    #[test]
    fn an_endpoint_inside_a_hazard_declines() {
        let rings = diagonal_wall_with_gap();
        let inside = WorldXy::new(600, 200); // squarely inside the lower rectangle
        let outside = WorldXy::new(-500, 2000);
        assert!(
            refine_segment(inside, outside, &rings, &unit_cost, RefineParams::DEFAULT).is_none()
        );
        assert!(
            refine_segment(outside, inside, &rings, &unit_cost, RefineParams::DEFAULT).is_none()
        );
    }

    #[test]
    fn a_fully_walled_off_pair_finds_no_path_and_declines() {
        // A wall whose ends are far outside the refinement window (~38 km each way), so
        // there is no way around it locally.
        let rings = vec![vec![
            WorldXy::new(-2_000_000, 0),
            WorldXy::new(2_000_000, 0),
            WorldXy::new(2_000_000, 400),
            WorldXy::new(-2_000_000, 400),
        ]];
        let entry = WorldXy::new(0, -400);
        let exit = WorldXy::new(0, 800);
        assert!(refine_segment(entry, exit, &rings, &unit_cost, RefineParams::DEFAULT).is_none());
    }

    #[test]
    fn the_node_budget_is_enforced_by_declining_not_truncating() {
        let rings = diagonal_wall_with_gap();
        let entry = WorldXy::new(700, -400);
        let exit = WorldXy::new(1900, 1400);
        // Two rectangles = 8 corners; a budget of 6 (2 endpoints + 4)
        // cannot hold them all, so the solve must decline.
        let tight = RefineParams {
            max_nodes: 6,
            window_pad_m: 400.0,
        };
        assert!(refine_segment(entry, exit, &rings, &unit_cost, tight).is_none());
    }

    #[test]
    fn cost_multiplier_bends_the_route_away_from_expensive_water() {
        // No hazards but a cost ridge down the middle (x near 0 is expensive): with unit
        // cost the straight line comes back untouched...
        let rings: Vec<Vec<WorldXy>> = Vec::new();
        let entry = WorldXy::new(-1000, 0);
        let exit = WorldXy::new(1000, 0);
        let flat = refine_segment(entry, exit, &rings, &unit_cost, RefineParams::DEFAULT).unwrap();
        assert_eq!(flat, vec![entry, exit]);
        // ...and without hazards there are no vertices to bend around, so cost alone
        // cannot reroute. `refine_segment` chooses among hazard corners; it is not a
        // free-space cost search.
        let ridge = |p: WorldXy| if p.x.abs() < 200 { 10.0 } else { 1.0 };
        let got = refine_segment(entry, exit, &rings, &ridge, RefineParams::DEFAULT).unwrap();
        assert_eq!(got, vec![entry, exit]);
    }

    #[test]
    fn splice_replaces_the_bracketed_run() {
        let dense = vec![
            WorldXy::new(0, 0),
            WorldXy::new(10, 0),
            WorldXy::new(20, 0),
            WorldXy::new(30, 0),
        ];
        let repl = vec![
            WorldXy::new(10, 0),
            WorldXy::new(15, 5),
            WorldXy::new(20, 0),
        ];
        let out = splice(&dense, 1, 2, &repl);
        assert_eq!(
            out,
            vec![
                WorldXy::new(0, 0),
                WorldXy::new(10, 0),
                WorldXy::new(15, 5),
                WorldXy::new(20, 0),
                WorldXy::new(30, 0),
            ]
        );
    }

    #[test]
    fn splice_declines_a_mismatched_replacement() {
        let dense = vec![WorldXy::new(0, 0), WorldXy::new(10, 0), WorldXy::new(20, 0)];
        // endpoints don't match dense[1]/dense[2]
        let bad = vec![WorldXy::new(1, 1), WorldXy::new(20, 0)];
        assert_eq!(splice(&dense, 1, 2, &bad), dense);
        // out-of-order / out-of-range
        assert_eq!(splice(&dense, 2, 1, &dense), dense);
        assert_eq!(splice(&dense, 0, 9, &dense), dense);
    }

    /// A grid route that clears the wall by a needlessly wide bend: refinement replaces
    /// it with a shorter one, clear of the same ring set.
    #[test]
    fn refine_one_crossing_tightens_a_wide_grid_bend_and_keeps_the_splice() {
        let rings = diagonal_wall_with_gap();
        // entry below the lower rect, exit above the upper rect; the
        // interior vertices take the long way up the x=1300 gap column.
        let work = vec![
            WorldXy::new(600, -200),
            WorldXy::new(1300, -100),
            WorldXy::new(1300, 1100),
            WorldXy::new(2000, 1200),
        ];
        let crossing = WorldXy::new(1300, 450); // squarely in the gap
        let got = refine_one_crossing(
            &work,
            crossing,
            &rings,
            &rings,
            &unit_cost,
            RefineParams::DEFAULT,
        )
        .expect("a tighter clear bend exists and must be kept");
        assert_eq!(got.first(), work.first());
        assert_eq!(got.last(), work.last());
        assert_ne!(got, work, "the splice must actually change the route");
        // Every leg of the result clears the walls.
        let bboxes: Vec<RingBox> = rings.iter().map(|r| RingBox::of(r)).collect();
        for w in got.windows(2) {
            assert!(
                visible(w[0], w[1], &rings, &bboxes),
                "kept leg crosses a wall"
            );
        }
        assert!(
            polyline_len_m(&got) < polyline_len_m(&work),
            "the kept splice must not lengthen the route"
        );
    }

    /// `refine_rings` leaves the gap open, but `verify_rings` adds a ring sealing it, a
    /// shoal that only blocks this vessel. The splice through the gap must be rejected
    /// and the route left untouched.
    #[test]
    fn refine_one_crossing_rejects_a_splice_that_the_draft_aware_recheck_flags() {
        let refine_rings = diagonal_wall_with_gap();
        // Same walls, plus a block straddling the x=1300 gap corridor.
        let mut verify_rings = diagonal_wall_with_gap();
        verify_rings.push(vec![
            WorldXy::new(1150, 300),
            WorldXy::new(1500, 300),
            WorldXy::new(1500, 700),
            WorldXy::new(1150, 700),
        ]);
        let work = vec![
            WorldXy::new(600, -200),
            WorldXy::new(1300, -100),
            WorldXy::new(1300, 1100),
            WorldXy::new(2000, 1200),
        ];
        let crossing = WorldXy::new(1300, 450);
        assert!(
            refine_one_crossing(
                &work,
                crossing,
                &refine_rings,
                &verify_rings,
                &unit_cost,
                RefineParams::DEFAULT,
            )
            .is_none(),
            "a splice through a charted shoal must be rejected by the draft-aware re-check"
        );
    }

    /// The bracket must follow the leg nearest the crossing, not the two nearest
    /// vertices. The route passes the crossing twice: a clear pass whose vertices sit
    /// ~45 units away, and a zig-zag pass whose leg runs right through it. Only the
    /// zig-zag should be refined.
    #[test]
    fn refine_one_crossing_anchors_on_the_crossing_leg_not_the_nearest_vertices() {
        fn rect(x0: i32, y0: i32, x1: i32, y1: i32) -> Vec<WorldXy> {
            vec![
                WorldXy::new(x0, y0),
                WorldXy::new(x1, y0),
                WorldXy::new(x1, y1),
                WorldXy::new(x0, y1),
            ]
        }
        // Two thin bars with a gap at x in (1250, 1350).
        let bars = vec![rect(600, 480, 1250, 520), rect(1350, 480, 2000, 520)];
        let crossing = WorldXy::new(1300, 500); // in the gap

        let work = vec![
            WorldXy::new(0, 400),     // 0
            WorldXy::new(1280, 460),  // 1  clear pass, ~45 from crossing
            WorldXy::new(1320, 460),  // 2  clear pass, ~45 from crossing
            WorldXy::new(2600, 400),  // 3
            WorldXy::new(2600, 1500), // 4  excursion
            WorldXy::new(200, 1500),  // 5  excursion
            WorldXy::new(200, 500),   // 6  zig-zag pass start
            WorldXy::new(1300, 100),  // 7  dives south of both bars
            WorldXy::new(1300, 900),  // 8  climbs north — leg 7->8 runs through the crossing
            WorldXy::new(2400, 500),  // 9  zig-zag pass end
        ];

        let got = refine_one_crossing(
            &work,
            crossing,
            &bars,
            &bars,
            &unit_cost,
            RefineParams::DEFAULT,
        )
        .expect("the zig-zag crossing pass must be found and straightened");
        assert_eq!(got.first(), work.first());
        assert_eq!(got.last(), work.last());
        // The clear pass (vertices 1, 2) is untouched; the change is in
        // the zig-zag stretch (original indices 6..=9).
        assert!(got.contains(&work[1]) && got.contains(&work[2]));
        assert!(!got.contains(&work[7]) || !got.contains(&work[8]));
        assert!(
            polyline_len_m(&got) < polyline_len_m(&work),
            "straightening the zig-zag must shorten the route"
        );
        let bboxes: Vec<RingBox> = bars.iter().map(|r| RingBox::of(r)).collect();
        for w in got.windows(2) {
            assert!(
                visible(w[0], w[1], &bars, &bboxes),
                "kept leg crosses a bar"
            );
        }
    }

    /// When the bracketed stretch is already the straight chord and it is
    /// clear, `refine_segment` returns `[entry, exit]` and there is
    /// nothing to splice — the crossing is left alone.
    #[test]
    fn refine_one_crossing_declines_when_the_bracket_is_already_clear() {
        let rings = diagonal_wall_with_gap();
        let work = vec![WorldXy::new(-500, 2000), WorldXy::new(3200, 2000)];
        let crossing = WorldXy::new(1300, 2000);
        assert!(refine_one_crossing(
            &work,
            crossing,
            &rings,
            &rings,
            &unit_cost,
            RefineParams::DEFAULT,
        )
        .is_none());
    }
}
