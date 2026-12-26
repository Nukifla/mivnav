// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! Query-time search over the artifact: band selection ([`select_band`]), endpoint
//! snapping ([`snap_point`]), the topology search over one band's portals
//! ([`topology_route`] and its variants), and corridor extraction ([`corridor_extent`]).
//!
//! A topology route is not a routable answer by itself. It only guides the
//! `routing::artifact` fine search, whose exact verification has the last word.
//!
//! - The search runs on the raw portals, not on [`super::shortcuts`]: a start or goal
//!   tile is usually inside a contracted chain, not at its end.
//! - Cost is distance times an optional soft-preference multiplier
//!   ([`TopologyWeights`]), floored at [`MIN_MULTIPLIER`] so the heuristic stays
//!   admissible for any weights.
//! - The result is deterministic: the open set is ordered by `(f, h, id)` as in the fine
//!   search, and an equal cost never replaces an earlier one.
//! - [`snap_point`] does not check navigability. [`topology_route_graced`] handles
//!   endpoints in unsurveyed or blocked water by trying nearby tiles.
//! - [`find_tile`] is a linear scan over the tiles.
//!
//! [`corridor_scope_extent`] and [`filter_cells_to_corridor`] are not used by the query
//! path; their docs say why.

use std::cmp::Reverse;
use std::collections::{BTreeMap, BinaryHeap, HashMap};

use crate::coords::{Extent, LLBox, WorldXy};
use crate::model::Cell;
use crate::routing::artifact::cost::{heuristic_mm, step_cost_mm, MIN_MULTIPLIER};
use crate::routing::hazards::{radius_world_units, world_distance_m};

use super::bands::global_index;
use super::build::BuiltRegion;
use super::directional::{bearing_deg, DirectionalSemantics, TransitionRule};
use super::field::{TileEntry, BAND_LADDER_M};
use super::portals::{portal_crossing_point, portal_crossing_samples, Portal};

/// The smallest [`BAND_LADDER_M`] entry that is still `>= required_m`. A smaller band
/// could include cells only proved safe for a shallower draft.
///
/// Non-finite or negative input returns the deepest band, never the shallowest, and so
/// does a `required_m` beyond the ladder.
///
/// [`topology_route`]'s portal filter uses the raw `required_m`, not this rounded value.
/// For a draft between two rungs, a cell deep enough for the draft but not for the band
/// is excluded, so `topology_route` returning `None` does not prove that no route
/// exists.
pub fn select_band(required_m: f64) -> f64 {
    // Negative values must be caught here too: the search below would give them the
    // shallowest band.
    if !required_m.is_finite() || required_m < 0.0 {
        return *BAND_LADDER_M.last().expect("BAND_LADDER_M is non-empty");
    }
    BAND_LADDER_M
        .iter()
        .copied()
        .find(|&b| b >= required_m)
        .unwrap_or_else(|| *BAND_LADDER_M.last().expect("BAND_LADDER_M is non-empty"))
}

/// One portal crossing of a [`TopologyRoute`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TopologyHop {
    pub portal: u32,
    pub tile: u32,
    pub neighbour_tile: u32,
}

/// The cheapest sequence of portal crossings [`topology_route`] found.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TopologyRoute {
    pub start_tile: u32,
    pub goal_tile: u32,
    /// Empty when `start_tile == goal_tile`, which is a valid answer; failure is `None`
    /// from `topology_route` itself.
    pub hops: Vec<TopologyHop>,
    pub cost_mm: i64,
    /// Ids of portals on this route whose
    /// [`super::portals::Portal::min_horizontal_width_dm`] is below the `min_beam_dm`
    /// passed to [`topology_route_demoting`] / [`topology_route_graced_demoting`],
    /// including width 0 ("not measurable").
    ///
    /// They are not rejected and the route is the same as without the threshold;
    /// [`super::refine::refine_segment`] should route these crossings against exact
    /// chart geometry. Empty when `min_beam_dm` is 0.
    pub demoted_portals: Vec<u32>,
    /// Ids of portals on this route that carried a [`TransitionRule::Penalized`] rule
    /// (wrong side of a lateral mark). The penalty is already in the route's cost; this
    /// only reports it. Empty when no semantics were passed.
    pub directional_penalized_portals: Vec<u32>,
}

/// Soft preference weights for [`topology_route_with`]/[`topology_route_graced_with`], a
/// small counterpart of [`crate::routing::artifact::ArtifactWeights`]. Only the two
/// weights this layer has data for
/// ([`Portal::touches_fairway`]/[`Portal::touches_tss`]). The default of `0.0` gives
/// distance-only routing.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct TopologyWeights {
    pub tss_avoidance_weight: f64,
    pub fairway_preference_weight: f64,
}

/// `1.0 + Σ penalties - Σ preferences`, floored at [`MIN_MULTIPLIER`], applied once per
/// portal. The floor keeps [`heuristic_mm`], which is computed at `MIN_MULTIPLIER`,
/// admissible for any weights.
fn portal_multiplier(p: &Portal, weights: TopologyWeights) -> f64 {
    let mut m = 1.0;
    if p.touches_tss {
        m += weights.tss_avoidance_weight;
    }
    if p.touches_fairway {
        m -= weights.fairway_preference_weight;
    }
    m.max(MIN_MULTIPLIER)
}

/// [`topology_route_with`] at [`TopologyWeights::default`]: distance only.
///
/// A* over `portals`, already scoped to one band, filtered to `required_draft_dm`
/// (decimetres). `None` when no portal path connects the two tiles at this band and
/// draft.
pub fn topology_route(
    built: &BuiltRegion,
    portals: &[Portal],
    start_tile: u32,
    goal_tile: u32,
    required_draft_dm: u16,
) -> Option<TopologyRoute> {
    topology_route_with(
        built,
        portals,
        start_tile,
        goal_tile,
        required_draft_dm,
        TopologyWeights::default(),
    )
}

/// [`topology_route`] with [`TopologyWeights`]'s soft fairway-preference and
/// TSS-avoidance costs on each portal's step.
pub fn topology_route_with(
    built: &BuiltRegion,
    portals: &[Portal],
    start_tile: u32,
    goal_tile: u32,
    required_draft_dm: u16,
    weights: TopologyWeights,
) -> Option<TopologyRoute> {
    route_core(
        built,
        portals,
        start_tile,
        goal_tile,
        required_draft_dm,
        0,
        None,
        weights,
    )
}

/// [`topology_route_with`] plus demotion: a portal narrower than `min_beam_dm`
/// (decimetres; width 0, "not measurable", included) stays a full edge, but if it is on
/// the chosen route its id is recorded in [`TopologyRoute::demoted_portals`] for
/// [`super::refine`]. A portal is never rejected on width, which would lose real routes.
/// `min_beam_dm == 0` disables this.
///
/// With `semantics`, a crossing against a charted traffic flow
/// ([`TransitionRule::Forbidden`]) is not an edge for that direction, and a wrong-side
/// lateral mark ([`TransitionRule::Penalized`]) adds to the step cost and is reported in
/// [`TopologyRoute::directional_penalized_portals`]. `route(A,B)` then need not equal
/// `route(B,A)` reversed.
#[allow(clippy::too_many_arguments)]
pub fn topology_route_demoting(
    built: &BuiltRegion,
    portals: &[Portal],
    start_tile: u32,
    goal_tile: u32,
    required_draft_dm: u16,
    min_beam_dm: u16,
    semantics: Option<&DirectionalSemantics>,
    weights: TopologyWeights,
) -> Option<TopologyRoute> {
    let rules = portal_rules(built, portals, required_draft_dm, semantics);
    route_core(
        built,
        portals,
        start_tile,
        goal_tile,
        required_draft_dm,
        min_beam_dm,
        rules.as_deref(),
        weights,
    )
}

/// [`route_core`]'s open-list entry — `OpenNode`'s exact ordering
/// (`f`, then `h`, then id), over a `(tile, piece)` node id.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct GraphOpen {
    f: i64,
    h: i64,
    cell_id: u64,
}

impl Ord for GraphOpen {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        self.f
            .cmp(&other.f)
            .then(self.h.cmp(&other.h))
            .then(self.cell_id.cmp(&other.cell_id))
    }
}

impl PartialOrd for GraphOpen {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

/// Points along a crossing [`portal_rules`] judges when its middle is
/// not simply allowed.
const CROSSING_SAMPLES: usize = 9;

/// The more permissive of two verdicts: allowed beats penalized beats
/// forbidden; between penalties, the smaller.
fn least_restrictive(a: TransitionRule, b: TransitionRule) -> TransitionRule {
    use TransitionRule::{Allowed, Forbidden, Penalized};
    match (a, b) {
        (Allowed, _) | (_, Allowed) => Allowed,
        (Forbidden, x) | (x, Forbidden) => x,
        (Penalized { extra_mm: x }, Penalized { extra_mm: y }) => Penalized { extra_mm: x.min(y) },
        (x, _) => x,
    }
}

/// The directional verdict for crossing each of `portals` (by index), or `None` when
/// there is no directional data. Computed once per query, because it scans zones and
/// marks for each portal and the graced search runs up to 64 start/goal pairs. Portals
/// this draft cannot use are skipped.
///
/// The bearing is the coarse one between tile centres;
/// `directional::AGAINST_FLOW_COS_MAX` carries the margin for that.
fn portal_rules(
    built: &BuiltRegion,
    portals: &[Portal],
    required_draft_dm: u16,
    semantics: Option<&DirectionalSemantics>,
) -> Option<Vec<TransitionRule>> {
    let sem = semantics.filter(|s| !s.is_empty())?;
    let sem = super::directional::CrossingRules::new(sem);
    Some(
        portals
            .iter()
            .map(|p| {
                if p.max_draft_dm < required_draft_dm {
                    return TransitionRule::Allowed;
                }
                let (Some(a), Some(b)) = (
                    built.tiles.get(p.tile as usize),
                    built.tiles.get(p.neighbour_tile as usize),
                ) else {
                    return TransitionRule::Allowed;
                };
                let Some(crossing) = portal_crossing_point(built, p) else {
                    return TransitionRule::Allowed;
                };
                let bearing = bearing_deg(a.extent().midpoint(), b.extent().midpoint());
                let mid = sem.rule_for_crossing(crossing, bearing);
                if mid == TransitionRule::Allowed {
                    return mid;
                }
                // A crossing can be hundreds of cells wide and span both a one-way lane
                // and the free water beside it, so its middle alone may forbid a legal
                // passage. Take the least restrictive verdict along the whole span.
                portal_crossing_samples(built, p, CROSSING_SAMPLES)
                    .into_iter()
                    .flatten()
                    .map(|q| sem.rule_for_crossing(q, bearing))
                    .fold(mid, least_restrictive)
            })
            .collect(),
    )
}

#[allow(clippy::too_many_arguments)]
fn route_core(
    built: &BuiltRegion,
    portals: &[Portal],
    start_tile: u32,
    goal_tile: u32,
    required_draft_dm: u16,
    min_beam_dm: u16,
    rules: Option<&[TransitionRule]>,
    weights: TopologyWeights,
) -> Option<TopologyRoute> {
    built.tiles.get(start_tile as usize)?;
    let goal_entry = built.tiles.get(goal_tile as usize)?;
    if start_tile == goal_tile {
        return Some(TopologyRoute {
            start_tile,
            goal_tile,
            hops: Vec::new(),
            cost_mm: 0,
            demoted_portals: Vec::new(),
            directional_penalized_portals: Vec::new(),
        });
    }

    let portal_rule = |ix: usize| -> TransitionRule {
        rules
            .and_then(|r| r.get(ix).copied())
            .unwrap_or(TransitionRule::Allowed)
    };

    // The search runs over portal crossings, not tiles: a node is "just crossed portal
    // p, now in (p.neighbour_tile, p.neighbour_piece)", and a step to the next portal
    // out of that (tile, piece) costs the straight distance between the two crossing
    // points. Costing tile centres instead would bias routes away from open water, which
    // is made of a few huge tiles. Pieces ([`Portal::piece`]) keep a tile that is split
    // inside from being crossed.
    //
    // Only portals usable at this draft and not directionally forbidden.
    // `BTreeMap`/`Vec` only, for determinism.
    let piece_node = |tile: u32, piece: u16| (u64::from(tile) << 16) | u64::from(piece);
    struct Usable {
        ix: usize,
        at: WorldXy,
        multiplier: f64,
        penalty_mm: i64,
    }
    let mut usable: Vec<Usable> = Vec::new();
    let mut out_of: BTreeMap<u64, Vec<usize>> = BTreeMap::new(); // (tile, piece) -> usable ix
    for (ix, p) in portals.iter().enumerate() {
        if p.max_draft_dm < required_draft_dm {
            continue;
        }
        let penalty_mm = match portal_rule(ix) {
            // Against the charted flow the edge does not exist. The reverse portal is a
            // separate record, judged on its own bearing.
            TransitionRule::Forbidden => continue,
            TransitionRule::Penalized { extra_mm } => extra_mm.max(0),
            _ => 0,
        };
        let Some(at) = portal_crossing_point(built, p) else {
            continue;
        };
        out_of
            .entry(piece_node(p.tile, p.piece))
            .or_default()
            .push(usable.len());
        usable.push(Usable {
            ix,
            at,
            multiplier: portal_multiplier(p, weights),
            penalty_mm,
        });
    }

    let start_at = built.tiles[start_tile as usize].extent().midpoint();
    let goal_at = goal_entry.extent().midpoint();
    // Node ids: `0..usable.len()` the portal crossings, plus two virtual
    // nodes for the start and the goal.
    let start_node = usable.len() as u64;
    let goal_node = start_node + 1;
    let point_of = |n: u64| -> WorldXy {
        if n == start_node {
            start_at
        } else if n == goal_node {
            goal_at
        } else {
            usable[n as usize].at
        }
    };
    let heuristic =
        |n: u64| -> i64 { heuristic_mm(world_distance_m(point_of(n), goal_at), MIN_MULTIPLIER) };

    // Every piece of the start tile is a source: the fine search verifies the endpoint
    // legs, and only tiles crossed through must not jump between pieces.
    let mut start_pieces: Vec<u64> = portals
        .iter()
        .filter_map(|p| {
            if p.tile == start_tile {
                Some(piece_node(p.tile, p.piece))
            } else if p.neighbour_tile == start_tile {
                Some(piece_node(p.neighbour_tile, p.neighbour_piece))
            } else {
                None
            }
        })
        .collect();
    start_pieces.sort_unstable();
    start_pieces.dedup();

    let mut g: HashMap<u64, i64> = HashMap::new();
    let mut came_from: HashMap<u64, u64> = HashMap::new(); // node -> previous node
    let mut open: BinaryHeap<Reverse<GraphOpen>> = BinaryHeap::new();
    g.insert(start_node, 0);
    let h0 = heuristic(start_node);
    open.push(Reverse(GraphOpen {
        f: h0,
        h: h0,
        cell_id: start_node,
    }));
    let mut reached = false;

    while let Some(Reverse(open_node)) = open.pop() {
        let here = open_node.cell_id;
        let g_here = *g.get(&here).unwrap_or(&i64::MAX);
        // Stale lazy-deleted entry: a cheaper path to `here` was already
        // relaxed after this one was pushed.
        if open_node.f != g_here.saturating_add(open_node.h) {
            continue;
        }
        if here == goal_node {
            reached = true;
            break;
        }
        let from_at = point_of(here);
        // Where we are, and which portals lead on from there.
        let mut next: Vec<(u64, i64)> = Vec::new();
        if here == start_node {
            for &sp in &start_pieces {
                for &u in out_of.get(&sp).map(Vec::as_slice).unwrap_or(&[]) {
                    let q = &usable[u];
                    let step = step_cost_mm(world_distance_m(from_at, q.at), q.multiplier)
                        .saturating_add(q.penalty_mm);
                    next.push((u as u64, step));
                }
            }
        } else {
            let p = &portals[usable[here as usize].ix];
            if p.neighbour_tile == goal_tile {
                next.push((
                    goal_node,
                    step_cost_mm(world_distance_m(from_at, goal_at), 1.0),
                ));
            }
            let at_piece = piece_node(p.neighbour_tile, p.neighbour_piece);
            for &u in out_of.get(&at_piece).map(Vec::as_slice).unwrap_or(&[]) {
                let q = &usable[u];
                let step = step_cost_mm(world_distance_m(from_at, q.at), q.multiplier)
                    .saturating_add(q.penalty_mm);
                next.push((u as u64, step));
            }
        }
        for (n, step) in next {
            let candidate = g_here.saturating_add(step);
            if candidate < *g.get(&n).unwrap_or(&i64::MAX) {
                g.insert(n, candidate);
                came_from.insert(n, here);
                let h = heuristic(n);
                open.push(Reverse(GraphOpen {
                    f: candidate.saturating_add(h),
                    h,
                    cell_id: n,
                }));
            }
        }
    }
    if !reached {
        return None;
    }

    let cost_mm = *g.get(&goal_node)?;
    let mut hops = Vec::new();
    let mut current = goal_node;
    // The back-pointers cannot cycle on well-formed data; the bound guards against
    // degenerate input.
    for _ in 0..=usable.len() + 1 {
        let &prev = came_from.get(&current)?;
        if prev == start_node {
            break;
        }
        let p = &portals[usable[prev as usize].ix];
        hops.push(TopologyHop {
            portal: p.id,
            tile: p.tile,
            neighbour_tile: p.neighbour_tile,
        });
        current = prev;
    }
    hops.reverse();
    if hops.first().is_some_and(|h| h.tile != start_tile) {
        return None; // corrupted input outran the bound above
    }

    // Portals on this route narrower than `min_beam_dm`. Looked up by `find`, not by
    // index, so a filtered or reordered slice still works.
    let demoted_portals: Vec<u32> = if min_beam_dm == 0 {
        Vec::new()
    } else {
        let mut ids: Vec<u32> = hops
            .iter()
            .filter(|hop| {
                portals
                    .iter()
                    .find(|p| p.id == hop.portal)
                    .is_some_and(|p| p.min_horizontal_width_dm < min_beam_dm)
            })
            .map(|hop| hop.portal)
            .collect();
        ids.dedup();
        ids
    };

    // Portals on the chosen route that carried a wrong-side lateral penalty, looked up
    // by id as above.
    let directional_penalized_portals: Vec<u32> = if rules.is_none() {
        Vec::new()
    } else {
        let mut ids: Vec<u32> = hops
            .iter()
            .filter(|hop| {
                portals
                    .iter()
                    .position(|p| p.id == hop.portal)
                    .map(portal_rule)
                    .is_some_and(|r| matches!(r, TransitionRule::Penalized { .. }))
            })
            .map(|hop| hop.portal)
            .collect();
        ids.dedup();
        ids
    };

    Some(TopologyRoute {
        start_tile,
        goal_tile,
        hops,
        cost_mm,
        demoted_portals,
        directional_penalized_portals,
    })
}

// ---------------------------------------------------------------------------
// Snapping
// ---------------------------------------------------------------------------

/// A world point resolved to its containing cell in `built`'s own lattice.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Snap {
    pub tile: u32,
    pub col: u32,
    pub row: u32,
    /// The persisted lattice's own canonical point for this cell —
    /// [`super::field::TileEntry::centre_of`], not the raw query point.
    pub cell_centre: WorldXy,
    /// `bands::global_index(tile, col, row)` — the flat SoA index a
    /// caller needs to check `flags`/`depth_min`/`depth_max` directly.
    pub global_index: usize,
}

/// The tile in `built.tiles` containing `point`, or `None` outside the region. Uses
/// `TileEntry::cell_of`'s half-open containment, not the inclusive
/// `Extent::contains_point`, so a point on a shared seam belongs to exactly one tile.
pub fn find_tile(built: &BuiltRegion, point: WorldXy) -> Option<u32> {
    built
        .tiles
        .iter()
        .position(|t| t.cell_of(point).is_some())
        .map(|i| i as u32)
}

/// Snap `point` to the centre of the finest cell containing it. `None` only when `point`
/// is outside the built region; the snapped cell may be unnavigable.
pub fn snap_point(built: &BuiltRegion, point: WorldXy) -> Option<Snap> {
    let tile_idx = find_tile(built, point)?;
    let tile = built.tiles.get(tile_idx as usize)?;
    let (col, row) = tile.cell_of(point)?;
    Some(Snap {
        tile: tile_idx,
        col,
        row,
        cell_centre: tile.centre_of(col, row),
        global_index: global_index(tile, col, row),
    })
}

// ---------------------------------------------------------------------------
// Endpoint grace at tile granularity
// ---------------------------------------------------------------------------

/// Cap on how many candidate tiles [`topology_route_graced`] tries per endpoint, so a
/// huge `grace_radius_m` cannot turn into an unbounded search.
const MAX_GRACE_CANDIDATES: usize = 8;

/// `topology_route_graced`'s own ranking key — see that function's docs.
type RankKey = (f64, i64, u32, u32);

/// Does `tile` have at least one [`Portal`] usable at `required_draft_dm`?
fn tile_has_usable_portal(tile: u32, portals: &[Portal], required_draft_dm: u16) -> bool {
    portals
        .iter()
        .any(|p| p.tile == tile && p.max_draft_dm >= required_draft_dm)
}

/// A [`Snap`] for `tile`'s centre cell, the representative point for a grace candidate,
/// which the query point is not in.
fn tile_centre_snap(tile_idx: u32, tile: &TileEntry) -> Snap {
    let col = u32::from(tile.cols) / 2;
    let row = u32::from(tile.rows) / 2;
    Snap {
        tile: tile_idx,
        col,
        row,
        cell_centre: tile.centre_of(col, row),
        global_index: global_index(tile, col, row),
    }
}

/// Candidate snap tiles for `point`, each with its distance in metres from `point`,
/// which [`topology_route_graced`] needs to rank pairs.
///
/// The direct [`snap_point`] result always comes first, even without a usable portal, so
/// a trivial same-tile route still works. With `grace_radius_m > 0.0` it is followed by
/// every other tile within that radius that has a usable portal, nearest first, ties by
/// ascending tile id, capped at [`MAX_GRACE_CANDIDATES`]. Empty when `point` is outside
/// the region.
fn candidate_snaps(
    built: &BuiltRegion,
    portals: &[Portal],
    point: WorldXy,
    required_draft_dm: u16,
    grace_radius_m: f64,
) -> Vec<(f64, Snap)> {
    let Some(direct) = snap_point(built, point) else {
        return Vec::new();
    };
    let mut candidates = vec![(world_distance_m(point, direct.cell_centre), direct)];
    if grace_radius_m > 0.0 {
        let mut nearby: Vec<(f64, u32, Snap)> = built
            .tiles
            .iter()
            .enumerate()
            .filter(|&(i, _)| i as u32 != direct.tile)
            .filter_map(|(i, t)| {
                let snap = tile_centre_snap(i as u32, t);
                let d = world_distance_m(point, snap.cell_centre);
                (d <= grace_radius_m).then_some((d, i as u32, snap))
            })
            // After the distance test, because the portal scan is too slow to run on all
            // tiles.
            .filter(|&(_, i, _)| tile_has_usable_portal(i, portals, required_draft_dm))
            .collect();
        nearby.sort_by(|a, b| a.0.total_cmp(&b.0).then(a.1.cmp(&b.1)));
        candidates.extend(
            nearby
                .into_iter()
                .take(MAX_GRACE_CANDIDATES.saturating_sub(1))
                .map(|(d, _, s)| (d, s)),
        );
    }
    candidates
}

/// [`topology_route`] with endpoint grace: an endpoint in a short unsurveyed or blocked
/// gap may map to a nearby tile that has portals. The fine search has the same kind of
/// grace per cell.
///
/// When the direct snaps connect, the result is that route. Otherwise every candidate
/// start is paired with every candidate goal (see [`candidate_snaps`]), and the pair
/// with the smallest total endpoint displacement wins, then route cost, then tile ids.
/// Ranking pairs jointly matters: taking the first pair that connects could move one
/// endpoint needlessly far.
///
/// Grace never invents connectivity; it only widens which tile an endpoint maps to.
/// Returns the route with the [`Snap`]s used. `None` when a point is outside the region
/// or no pairing connects.
pub fn topology_route_graced(
    built: &BuiltRegion,
    portals: &[Portal],
    from: WorldXy,
    to: WorldXy,
    required_draft_dm: u16,
    grace_radius_m: f64,
) -> Option<(TopologyRoute, Snap, Snap)> {
    topology_route_graced_with(
        built,
        portals,
        from,
        to,
        required_draft_dm,
        grace_radius_m,
        TopologyWeights::default(),
    )
}

/// [`topology_route_graced`] with [`TopologyWeights`]; see [`topology_route_with`] for
/// the cost model.
#[allow(clippy::too_many_arguments)]
pub fn topology_route_graced_with(
    built: &BuiltRegion,
    portals: &[Portal],
    from: WorldXy,
    to: WorldXy,
    required_draft_dm: u16,
    grace_radius_m: f64,
    weights: TopologyWeights,
) -> Option<(TopologyRoute, Snap, Snap)> {
    graced_core(
        built,
        portals,
        from,
        to,
        required_draft_dm,
        grace_radius_m,
        0,
        None,
        weights,
    )
}

/// [`topology_route_graced_with`] plus width demotion and directional rules; see
/// [`topology_route_demoting`] for `min_beam_dm` and `semantics`.
#[allow(clippy::too_many_arguments)]
pub fn topology_route_graced_demoting(
    built: &BuiltRegion,
    portals: &[Portal],
    from: WorldXy,
    to: WorldXy,
    required_draft_dm: u16,
    grace_radius_m: f64,
    min_beam_dm: u16,
    semantics: Option<&DirectionalSemantics>,
    weights: TopologyWeights,
) -> Option<(TopologyRoute, Snap, Snap)> {
    graced_core(
        built,
        portals,
        from,
        to,
        required_draft_dm,
        grace_radius_m,
        min_beam_dm,
        semantics,
        weights,
    )
}

#[allow(clippy::too_many_arguments)]
fn graced_core(
    built: &BuiltRegion,
    portals: &[Portal],
    from: WorldXy,
    to: WorldXy,
    required_draft_dm: u16,
    grace_radius_m: f64,
    min_beam_dm: u16,
    semantics: Option<&DirectionalSemantics>,
    weights: TopologyWeights,
) -> Option<(TopologyRoute, Snap, Snap)> {
    let starts = candidate_snaps(built, portals, from, required_draft_dm, grace_radius_m);
    let goals = candidate_snaps(built, portals, to, required_draft_dm, grace_radius_m);

    // Rank key: total endpoint displacement, route cost, start tile, goal tile.
    // `total_cmp` keeps it a total order.
    let rules = portal_rules(built, portals, required_draft_dm, semantics);
    let mut best: Option<(RankKey, TopologyRoute, Snap, Snap)> = None;
    // Pairs in rank-key order of displacement, so the search can stop once
    // a pair connects and only pairs of larger displacement remain: those
    // can never outrank it. Same winner as trying all of them.
    let mut pairs: Vec<(f64, f64, Snap, f64, Snap)> = Vec::new();
    for &(start_d, start) in &starts {
        for &(goal_d, goal) in &goals {
            pairs.push((start_d + goal_d, start_d, start, goal_d, goal));
        }
    }
    pairs.sort_by(|a, b| a.0.total_cmp(&b.0));
    for &(sum_d, start_d, start, goal_d, goal) in &pairs {
        if best
            .as_ref()
            .is_some_and(|(k, ..)| sum_d.total_cmp(&k.0) == std::cmp::Ordering::Greater)
        {
            break;
        }
        {
            let Some(route) = route_core(
                built,
                portals,
                start.tile,
                goal.tile,
                required_draft_dm,
                min_beam_dm,
                rules.as_deref(),
                weights,
            ) else {
                continue;
            };
            let key = (start_d + goal_d, route.cost_mm, start.tile, goal.tile);
            let is_better = best.as_ref().is_none_or(|(best_key, ..)| {
                key.0
                    .total_cmp(&best_key.0)
                    .then(key.1.cmp(&best_key.1))
                    .then(key.2.cmp(&best_key.2))
                    .then(key.3.cmp(&best_key.3))
                    == std::cmp::Ordering::Less
            });
            if is_better {
                best = Some((key, route, start, goal));
            }
        }
    }
    best.map(|(_, route, start, goal)| (route, start, goal))
}

// ---------------------------------------------------------------------------
// Corridor extraction
// ---------------------------------------------------------------------------

/// The union of every tile's extent along `route` (including its `start_tile`), padded
/// outward by `pad_m` metres on every side. `Extent::invalid()` if `route.start_tile` is
/// not one of `built.tiles`.
///
/// `pad_m` is converted to world units with
/// [`radius_world_units`](crate::routing::hazards::radius_world_units); `Extent::expand`
/// takes world units, not metres.
pub fn corridor_extent(built: &BuiltRegion, route: &TopologyRoute, pad_m: f64) -> Extent {
    let mut acc = Extent::invalid();
    if let Some(start) = built.tiles.get(route.start_tile as usize) {
        acc.extend(&start.extent());
    }
    for hop in &route.hops {
        if let Some(t) = built.tiles.get(hop.neighbour_tile as usize) {
            acc.extend(&t.extent());
        }
    }
    if !acc.valid {
        return acc;
    }
    // A negative or non-finite pad must not shrink the corridor, so it is clamped to 0.
    let pad_m = if pad_m.is_finite() {
        pad_m.max(0.0)
    } else {
        0.0
    };
    let pad_units = radius_world_units(acc.midpoint(), pad_m).round();
    // `as i32` saturates on a huge `pad_m`.
    acc.expanded(pad_units as i32, pad_units as i32)
}

// ---------------------------------------------------------------------------
// Corridor scoping: which candidate cells the fine search is handed
// ---------------------------------------------------------------------------

/// Slack, in world units, for converting the fine search's corridor box back out of
/// degrees: the round trip through `floor()` can land one unit inside the original box,
/// and it must never come back smaller. Two units are about 15 cm;
/// `the_recovered_search_corridor_never_comes_back_smaller_than_the_real_one` checks it.
const SCOPE_ROUND_TRIP_SLACK_UNITS: i32 = 2;

/// How far past the topology route's tiles [`corridor_scope_extent`] grows its corridor
/// term, in metres: `endpoint_grace_radius_m + lateral_margin_m`, with non-finite or
/// negative inputs counted as 0.
///
/// Unused by the query path, like [`corridor_scope_extent`].
pub fn corridor_scope_pad_m(endpoint_grace_radius_m: f64, lateral_margin_m: f64) -> f64 {
    let sane = |v: f64| if v.is_finite() { v.max(0.0) } else { 0.0 };
    sane(endpoint_grace_radius_m) + sane(lateral_margin_m)
}

/// A world-space box for filtering the fine search's candidate cells: the padded
/// [`corridor_extent`], the `from`/`to` points, and the fine search's own widest
/// corridor box ([`crate::routing::corridor_bbox_lonlat`]). [`Extent::invalid`], meaning
/// "do not filter", when that box cannot be recovered (a corridor across the
/// antimeridian).
///
/// Unused by the query path. `routing::artifact::constraints::build` derives the grid
/// resolution from every cell it is given, near or far, so dropping a distant cell can
/// change the route;
/// `dropping_a_distant_cell_can_change_the_route_via_the_catzoc_scalar` demonstrates it.
pub fn corridor_scope_extent(
    built: &BuiltRegion,
    route: &TopologyRoute,
    from: WorldXy,
    to: WorldXy,
    pad_m: f64,
) -> Extent {
    let mut acc = corridor_extent(built, route, pad_m);
    acc.extend_point(from);
    acc.extend_point(to);
    if let Some(search_box) = fine_search_corridor_extent(from, to) {
        acc.extend(&search_box);
    } else {
        // The box that must be covered could not be recovered, so do not filter.
        return Extent::invalid();
    }
    acc
}

/// The fine search's own widest corridor box in world units, recovered through
/// [`crate::routing::corridor_bbox_lonlat`] and grown by
/// [`SCOPE_ROUND_TRIP_SLACK_UNITS`]. `None` when the round trip is malformed.
fn fine_search_corridor_extent(from: WorldXy, to: WorldXy) -> Option<Extent> {
    let (west, south, east, north) = crate::routing::corridor_bbox_lonlat(from, to);
    if !(west.is_finite() && south.is_finite() && east.is_finite() && north.is_finite()) {
        return None;
    }
    let ext = LLBox {
        w_lon: west,
        e_lon: east,
        n_lat: north,
        s_lat: south,
    }
    .to_world();
    // `worldx_to_lon` wraps into ±180°, so a corridor across the antimeridian comes back
    // with its west edge east of its east edge. Refuse it. Above `coords::MAX_LAT` the
    // round trip clamps instead, which is not caught here; no charts reach that far
    // north.
    if ext.xmin > ext.xmax || ext.ymin > ext.ymax {
        return None;
    }
    Some(ext.expanded(SCOPE_ROUND_TRIP_SLACK_UNITS, SCOPE_ROUND_TRIP_SLACK_UNITS))
}

/// Every cell of `cells` whose own extent reaches `scope`, in the same order (the
/// constraint build's zone lookup is first-match).
///
/// Unused by the query path: filtering can change the route, see
/// [`corridor_scope_extent`]. The input is returned unchanged when `scope` is invalid,
/// when nothing would survive, or when the finest compilation scale would be lost. A
/// cell with an invalid extent is always kept.
pub fn filter_cells_to_corridor<'a>(cells: &[&'a Cell], scope: Extent) -> Vec<&'a Cell> {
    if !scope.valid {
        return cells.to_vec();
    }
    let kept: Vec<&'a Cell> = cells
        .iter()
        .copied()
        .filter(|c| !c.extent.valid || scope.intersects(&c.extent))
        .collect();
    if kept.len() == cells.len() {
        return kept;
    }
    if kept.is_empty() || finest_compilation_scale(&kept) != finest_compilation_scale(cells) {
        return cells.to_vec();
    }
    kept
}

/// The finest (numerically smallest) nonzero compilation-scale denominator over `cells`,
/// or `0` when none recorded one, as `routing::artifact::constraints::build` computes
/// it.
fn finest_compilation_scale(cells: &[&Cell]) -> u32 {
    cells
        .iter()
        .map(|c| c.meta.compilation_scale)
        .filter(|&s| s != 0)
        .min()
        .unwrap_or(0)
}

// ---------------------------------------------------------------------------
// A route plus a statement of how close to optimal it is
// ---------------------------------------------------------------------------

/// The verification outcome for a returned route.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VerificationStatus {
    /// Every leg was confirmed clear of the hard-constraint union by
    /// `routing::corridor::verify_route_legs` (the exact check).
    Verified,
    /// At least one leg could not be confirmed clear, as in
    /// [`crate::routing::ArtifactRoute::approximate_legs`]. The flagged legs need a
    /// human look.
    ApproximateLegs,
    /// No verification was run. Reserved; the pipeline never produces it.
    Unverified,
}

impl VerificationStatus {
    /// The wire spelling, shared with the backend `debug_legs` block and
    /// the frontend routing debug panel.
    pub fn as_str(self) -> &'static str {
        match self {
            VerificationStatus::Verified => "verified",
            VerificationStatus::ApproximateLegs => "approximate_legs",
            VerificationStatus::Unverified => "unverified",
        }
    }
}

/// A fine-search route plus a statement of how close to optimal it provably is,
/// assembled by [`Self::from_fine_route`].
#[derive(Debug, Clone, PartialEq)]
pub struct RouteResult {
    pub waypoints: Vec<(f64, f64)>,
    /// The route's own integrated cost in fixed-point millimetres,
    /// [`crate::routing::ArtifactDiagnostics::route_cost_mm`].
    pub route_cost_mm: i64,
    /// The best lower bound known on the optimal route cost between these endpoints: the
    /// larger of the straight-line great-circle bound ([`straight_line_lower_bound_mm`])
    /// and the ALT landmark bound ([`super::landmarks::BandLandmarks::lower_bound_mm`]).
    /// `0` only when neither was available (no built artifact and a degenerate straight
    /// line).
    pub best_known_lower_bound_mm: i64,
    /// `(route_cost_mm − best_known_lower_bound_mm) / best_known_lower_bound_mm`,
    /// clamped at `0.0`, and `0.0` when the bound is `0`. An upper bound on the true
    /// gap: the route can only be closer to optimal than this says.
    pub optimality_gap: f64,
    pub verification_status: VerificationStatus,
    pub approximate_legs: Vec<bool>,
    pub check_manually_legs: Vec<bool>,
}

impl RouteResult {
    /// Assemble a result from a fine-search route and the best lower
    /// bound already known (millimetre fixed-point; pass `0` when none is
    /// available). The caller is expected to have taken the `max` of the
    /// straight-line term and any ALT term — see
    /// [`straight_line_lower_bound_mm`] and
    /// [`super::landmarks::BandLandmarks::lower_bound_mm`].
    pub fn from_fine_route(
        route: &crate::routing::ArtifactRoute,
        best_known_lower_bound_mm: i64,
    ) -> RouteResult {
        let cost = route.diagnostics.route_cost_mm;
        let lb = best_known_lower_bound_mm.max(0);
        let optimality_gap = if lb > 0 {
            ((cost - lb) as f64 / lb as f64).max(0.0)
        } else {
            0.0
        };
        let verification_status = if route.approximate_legs.iter().any(|&x| x) {
            VerificationStatus::ApproximateLegs
        } else {
            VerificationStatus::Verified
        };
        RouteResult {
            waypoints: route.waypoints.clone(),
            route_cost_mm: cost,
            best_known_lower_bound_mm: lb,
            optimality_gap,
            verification_status,
            approximate_legs: route.approximate_legs.clone(),
            check_manually_legs: route.check_manually_legs.clone(),
        }
    }
}

/// The straight-line great-circle lower bound on route cost between two `(lon, lat)`
/// points, in fixed-point millimetres: [`heuristic_mm`] over the ground distance at
/// `min_multiplier`.
///
/// Pass [`effective_min_multiplier`] for the tight bound, or [`MIN_MULTIPLIER`] for the
/// weakest always-valid one.
pub fn straight_line_lower_bound_mm(
    from_lonlat: (f64, f64),
    to_lonlat: (f64, f64),
    min_multiplier: f64,
) -> i64 {
    let a = crate::coords::lat_lon_to_world(from_lonlat.1, from_lonlat.0);
    let b = crate::coords::lat_lon_to_world(to_lonlat.1, to_lonlat.0);
    heuristic_mm(world_distance_m(a, b), min_multiplier)
}

/// The lowest per-metre multiplier a request with this fairway preference can reach,
/// clamped to `[MIN_MULTIPLIER, ∞)`. Penalty weights only raise a multiplier, so they do
/// not enter.
pub fn effective_min_multiplier(fairway_preference_weight: f64) -> f64 {
    let w = if fairway_preference_weight.is_finite() {
        fairway_preference_weight.max(0.0)
    } else {
        0.0
    };
    (1.0 - w).max(MIN_MULTIPLIER)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::coords::lat_lon_to_world;
    use crate::mivnav::field::{RegionLattice, TileEntry};
    use crate::mivnav::stitch::compute_stitch;
    use crate::mivnav::topology::label_band;

    const LAT: f64 = 54.0;
    const LON: f64 = 11.0;

    #[test]
    fn select_band_picks_the_tightest_safe_ladder_entry() {
        assert_eq!(select_band(0.0), 1.0);
        assert_eq!(
            select_band(1.0),
            1.0,
            "exact match is its own tightest bound"
        );
        assert_eq!(select_band(1.1), 1.5);
        assert_eq!(select_band(2.4), 2.5);
        assert_eq!(select_band(14.9), 15.0);
    }

    #[test]
    fn select_band_never_under_shoots_a_draft_beyond_the_ladder() {
        assert_eq!(
            select_band(100.0),
            15.0,
            "the ladder's own ceiling, not a fabricated deeper band"
        );
    }

    #[test]
    fn select_band_treats_non_finite_input_conservatively() {
        // Bad input must return the deepest band.
        for bad in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
            assert_eq!(select_band(bad), 15.0, "{bad}");
        }
    }

    #[test]
    fn select_band_treats_negative_finite_input_conservatively() {
        // A negative draft must not fall through to the shallowest band.
        assert_eq!(select_band(-5.0), 15.0);
        assert_eq!(select_band(-0.001), 15.0);
    }

    #[test]
    fn select_bands_conservative_rounding_can_exclude_a_technically_sufficient_cell() {
        // A single cell charted to 1.3 m: enough water for a 1.2 m draft, but not for
        // the 1.5 m rung `select_band(1.2)` rounds up to. `label_band` gets the rounded
        // band and `topology_route` the raw draft, so the cell is excluded although the
        // draft fits.
        use crate::mivnav::topology::NO_COMPONENT;
        let l = lattice();
        let p = lat_lon_to_world(LAT, LON);
        let tile = TileEntry {
            payload_offset: 0,
            ..l.tile_at(0, p.x, p.y)
        };
        let n = tile.cell_count();
        let built = BuiltRegion {
            tiles: vec![tile],
            depth_min: vec![13u16; n],
            depth_max: vec![13u16; n],
            flags: vec![0u8; n],
            stitch: vec![],
            report: Default::default(),
        };

        let required_m = 1.2;
        assert_eq!(
            select_band(required_m),
            1.5,
            "1.2 must round up to the next real ladder rung"
        );

        // At the rounded band the cell is excluded, which is the safe direction.
        let comps_rounded = label_band(&built, select_band(required_m));
        assert!(
            comps_rounded.label.iter().all(|&c| c == NO_COMPONENT),
            "13 dm charted depth is less than the rounded 15 dm band, so no component may include it"
        );

        // At the unrounded requirement the same cell is navigable, so the exclusion
        // comes from the rounding.
        let comps_raw = label_band(&built, required_m);
        assert!(
            comps_raw.label.iter().all(|&c| c != NO_COMPONENT),
            "the vessel's real 1.2 m draft is satisfied by 1.3 m of charted depth"
        );
    }

    fn lattice() -> RegionLattice {
        RegionLattice::for_region(crate::coords::Extent::new(
            lat_lon_to_world(LAT, LON - 0.2).x,
            lat_lon_to_world(LAT, LON + 0.2).x,
            lat_lon_to_world(LAT + 0.2, LON).y,
            lat_lon_to_world(LAT - 0.2, LON).y,
        ))
    }

    /// `count` same-rung tiles in a west-to-east row, every cell open water at 5.0 m.
    fn open_row(count: usize) -> BuiltRegion {
        let l = lattice();
        let p = lat_lon_to_world(LAT, LON);
        let first = l.tile_at(3, p.x, p.y);
        let mut tiles = Vec::with_capacity(count);
        for i in 0..count {
            tiles.push(TileEntry {
                origin_x: first.origin_x + i as i32 * i32::from(first.cols) * first.cell_world,
                payload_offset: (i * first.cell_count()) as u64,
                ..first
            });
        }
        let n_each = first.cell_count();
        let n = n_each * count;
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
    fn a_straight_channel_routes_start_to_goal_through_every_tile() {
        let built = open_row(5);
        let comps = label_band(&built, 5.0);
        let portals = super::super::portals::detect_portals(&built, &comps);
        let route = topology_route(&built, &portals, 0, 4, 10).expect("a route must exist");
        assert_eq!(route.hops.len(), 4);
        assert_eq!(route.hops.first().unwrap().tile, 0);
        assert_eq!(route.hops.last().unwrap().neighbour_tile, 4);
        // Each hop's neighbour must feed the next hop's own tile.
        for w in route.hops.windows(2) {
            assert_eq!(w[0].neighbour_tile, w[1].tile);
        }
        assert!(route.cost_mm > 0);
    }

    #[test]
    fn a_crossing_is_forbidden_only_when_all_of_it_is_against_the_flow() {
        // Each wide crossing spans a southbound lane and the free water beside it; its
        // middle alone would forbid them all.
        use super::super::directional::FlowZone;
        let built = open_row(2);
        let comps = label_band(&built, 5.0);
        let portals = super::super::portals::detect_portals(&built, &comps);
        let e = built.tiles[0].extent();
        let lane = |y0: i32, y1: i32| DirectionalSemantics {
            flow_zones: vec![FlowZone {
                // Westbound flow across the 0 -> 1 seam (east).
                rings: vec![vec![
                    WorldXy::new(e.xmax - 1_000, y0),
                    WorldXy::new(e.xmax + 1_000, y0),
                    WorldXy::new(e.xmax + 1_000, y1),
                    WorldXy::new(e.xmax - 1_000, y1),
                    WorldXy::new(e.xmax - 1_000, y0),
                ]],
                orient_deg: 270.0,
            }],
            marks: vec![],
        };
        let route = |sem: &DirectionalSemantics| {
            topology_route_demoting(
                &built,
                &portals,
                0,
                1,
                10,
                0,
                Some(sem),
                TopologyWeights::default(),
            )
        };
        let whole = lane(e.ymin - 1_000, e.ymax + 1_000);
        assert!(route(&whole).is_none(), "the whole seam is in the lane");
        let mid_y = (e.ymin + e.ymax) / 2;
        let half = lane(e.ymin - 1_000, mid_y + (e.ymax - e.ymin) / 8);
        assert!(
            route(&half).is_some(),
            "half the seam is outside the lane, middle inside"
        );
    }

    #[test]
    fn least_restrictive_prefers_allowed_then_the_smaller_penalty() {
        use TransitionRule::{Allowed, Forbidden, Penalized};
        let p = |mm| Penalized { extra_mm: mm };
        assert_eq!(least_restrictive(Forbidden, Allowed), Allowed);
        assert_eq!(least_restrictive(p(5), Forbidden), p(5));
        assert_eq!(least_restrictive(p(5), p(3)), p(3));
        assert_eq!(least_restrictive(Forbidden, Forbidden), Forbidden);
    }

    #[test]
    fn the_same_tile_routes_to_itself_with_no_hops_and_zero_cost() {
        let built = open_row(3);
        let comps = label_band(&built, 5.0);
        let portals = super::super::portals::detect_portals(&built, &comps);
        let route = topology_route(&built, &portals, 1, 1, 10).unwrap();
        assert!(route.hops.is_empty());
        assert_eq!(route.cost_mm, 0);
    }

    #[test]
    fn a_marginal_width_portal_is_demoted_onto_the_route_never_rejected() {
        // A portal narrower than the vessel's beam must be demoted to local refinement,
        // not filtered out, which would lose real routes.
        let built = open_row(3);
        let comps = label_band(&built, 5.0);
        let portals = super::super::portals::detect_portals(&built, &comps);

        // Baseline: no beam threshold, no demotion, a 2-hop route.
        let plain = topology_route(&built, &portals, 0, 2, 10).expect("route exists");
        assert!(plain.demoted_portals.is_empty());
        assert_eq!(plain.hops.len(), 2);

        // An absurd beam (`u16::MAX` dm): the route must keep the same hops and cost,
        // with every crossed portal flagged for refinement.
        let demoted = topology_route_demoting(
            &built,
            &portals,
            0,
            2,
            10,
            u16::MAX,
            None,
            TopologyWeights::default(),
        )
        .expect("demotion must never turn a real route into no route");
        assert_eq!(demoted.hops, plain.hops, "the route itself must not move");
        assert_eq!(demoted.cost_mm, plain.cost_mm);
        assert_eq!(
            demoted.demoted_portals,
            demoted.hops.iter().map(|h| h.portal).collect::<Vec<_>>(),
            "every crossed portal is marginal at this absurd beam"
        );

        // A 1 dm beam is below every real portal width here -> nothing
        // demoted, route unchanged.
        let none = topology_route_demoting(
            &built,
            &portals,
            0,
            2,
            10,
            1,
            None,
            TopologyWeights::default(),
        )
        .unwrap();
        assert!(none.demoted_portals.is_empty());
        assert_eq!(none.hops, plain.hops);

        // The graced variant carries the same guarantee.
        let from = built.tiles[0].centre_of(1, 1);
        let to = built.tiles[2].centre_of(1, 1);
        let (graced, ..) = topology_route_graced_demoting(
            &built,
            &portals,
            from,
            to,
            10,
            0.0,
            u16::MAX,
            None,
            TopologyWeights::default(),
        )
        .expect("graced demotion still routes");
        assert!(!graced.demoted_portals.is_empty());
        assert_eq!(
            graced.demoted_portals,
            graced.hops.iter().map(|h| h.portal).collect::<Vec<_>>()
        );
    }

    #[test]
    fn a_route_never_crosses_between_two_pieces_of_one_tile() {
        // The middle tile's west and east crossings are in different pieces of it, so a
        // route must not step straight through.
        let built = open_row(3);
        let comps = label_band(&built, 5.0);
        let mut portals = super::super::portals::detect_portals(&built, &comps);
        assert!(topology_route(&built, &portals, 0, 2, 50).is_some());
        for p in &mut portals {
            if p.tile == 1 && p.neighbour_tile == 2 {
                p.piece = 1;
            }
            if p.tile == 2 && p.neighbour_tile == 1 {
                p.neighbour_piece = 1;
            }
        }
        assert!(topology_route(&built, &portals, 0, 2, 50).is_none());
    }

    #[test]
    fn a_draft_deeper_than_any_portal_finds_no_route() {
        let built = open_row(3);
        let comps = label_band(&built, 5.0);
        let portals = super::super::portals::detect_portals(&built, &comps);
        // 10 m depth_max everywhere -> 100 dm; ask for more.
        assert!(topology_route(&built, &portals, 0, 2, 101).is_none());
    }

    // ── topology_route_graced ──────────────────────────────────────────

    /// `open_row(2)`'s two connected tiles (0, 1), plus a third tile east of them
    /// without coverage or charted depth, so it has no portal: the short gap near an
    /// endpoint that `topology_route_graced` bridges.
    fn open_row_with_unsurveyed_tail() -> BuiltRegion {
        use super::super::format::{DEPTH_NO_COVERAGE, FLAG_NO_COVERAGE};
        let mut built = open_row(2);
        let l = lattice();
        let p = lat_lon_to_world(LAT, LON);
        let first = l.tile_at(3, p.x, p.y);
        let n_each = first.cell_count();
        let tail = TileEntry {
            origin_x: first.origin_x + 2 * i32::from(first.cols) * first.cell_world,
            payload_offset: (2 * n_each) as u64,
            ..first
        };
        built.tiles.push(tail);
        // Outside `M_COVR` and no charted depth: a no-coverage tile with a real
        // `depth_max` would be navigable.
        built.depth_min.extend(vec![DEPTH_NO_COVERAGE; n_each]);
        built.depth_max.extend(vec![DEPTH_NO_COVERAGE; n_each]);
        built.flags.extend(vec![FLAG_NO_COVERAGE; n_each]);
        built.stitch = compute_stitch(&built.tiles);
        built
    }

    /// A point inside the tail tile (index 2): the endpoint in unsurveyed water.
    fn marina_point(built: &BuiltRegion) -> WorldXy {
        let tail = built.tiles[2];
        WorldXy::new(
            tail.origin_x + tail.cell_world / 2,
            tail.origin_y + tail.cell_world / 2,
        )
    }

    #[test]
    fn direct_snap_into_an_unsurveyed_marina_finds_no_route_without_grace() {
        let built = open_row_with_unsurveyed_tail();
        let comps = label_band(&built, 5.0);
        let portals = super::super::portals::detect_portals(&built, &comps);

        let from = lat_lon_to_world(LAT, LON); // inside tile 0
        let marina = marina_point(&built);

        let direct = snap_point(&built, marina).expect("still inside the built region");
        assert_eq!(
            direct.tile, 2,
            "sanity: the marina point snaps to the unsurveyed tail tile"
        );
        assert!(
            topology_route(&built, &portals, 0, direct.tile, 10).is_none(),
            "an isolated no-coverage tile has no portal, so the direct route must fail"
        );

        // No grace radius must fail the same way.
        assert!(topology_route_graced(&built, &portals, from, marina, 10, 0.0).is_none());
    }

    #[test]
    fn a_wide_enough_grace_radius_reaches_past_the_unsurveyed_gap() {
        let built = open_row_with_unsurveyed_tail();
        let comps = label_band(&built, 5.0);
        let portals = super::super::portals::detect_portals(&built, &comps);

        let from = lat_lon_to_world(LAT, LON);
        let marina = marina_point(&built);

        let (route, start, goal) =
            topology_route_graced(&built, &portals, from, marina, 10, 1_000_000.0)
                .expect("a generous grace radius must find tile 1's real portal");
        assert_eq!(start.tile, 0);
        assert_eq!(
            goal.tile, 1,
            "graced goal must be the nearest tile that actually has a portal, not the \
             unsurveyed one itself"
        );
        assert!(!route.hops.is_empty());
        assert!(route.cost_mm > 0);
    }

    #[test]
    fn too_small_a_grace_radius_still_finds_no_route() {
        let built = open_row_with_unsurveyed_tail();
        let comps = label_band(&built, 5.0);
        let portals = super::super::portals::detect_portals(&built, &comps);
        let from = lat_lon_to_world(LAT, LON);
        let marina = marina_point(&built);
        // Well under one tile width — grace is bounded, not unlimited.
        assert!(topology_route_graced(&built, &portals, from, marina, 10, 0.5).is_none());
    }

    #[test]
    fn when_the_direct_snap_already_has_a_portal_grace_changes_nothing() {
        // No gap to bridge: the graced wrapper must return the ungraced route with the
        // direct snaps, however large `grace_radius_m` is.
        let built = open_row(3);
        let comps = label_band(&built, 5.0);
        let portals = super::super::portals::detect_portals(&built, &comps);
        let direct = topology_route(&built, &portals, 0, 2, 10).unwrap();

        let from = lat_lon_to_world(LAT, LON);
        let to = built.tiles[2].centre_of(0, 0);
        let (graced, start, goal) =
            topology_route_graced(&built, &portals, from, to, 10, 999_999.0).unwrap();
        assert_eq!(start.tile, 0);
        assert_eq!(goal.tile, 2);
        assert_eq!(graced, direct);
    }

    #[test]
    fn topology_route_graced_is_deterministic_across_repeated_calls() {
        let built = open_row_with_unsurveyed_tail();
        let comps = label_band(&built, 5.0);
        let portals = super::super::portals::detect_portals(&built, &comps);
        let from = lat_lon_to_world(LAT, LON);
        let marina = marina_point(&built);
        let first = topology_route_graced(&built, &portals, from, marina, 10, 1_000_000.0);
        assert!(first.is_some());
        for _ in 0..3 {
            assert_eq!(
                topology_route_graced(&built, &portals, from, marina, 10, 1_000_000.0),
                first
            );
        }
    }

    #[test]
    fn a_point_outside_the_built_region_finds_no_graced_route_either() {
        // Grace never extends the region's own outer boundary.
        let built = open_row(2);
        let comps = label_band(&built, 5.0);
        let portals = super::super::portals::detect_portals(&built, &comps);
        let from = lat_lon_to_world(LAT, LON);
        let far_away = lat_lon_to_world(LAT + 5.0, LON + 5.0);
        assert!(topology_route_graced(&built, &portals, from, far_away, 10, 1_000_000.0).is_none());
    }

    /// Two disjoint components, `{G, A'}` (tiles 0, 1) and `{A, Z}` (tiles 3, 4), kept
    /// apart by a `FLAG_LAND` wall tile (2), plus an isolated tile `B` (5, south of `G`)
    /// with no portal. `from` is at `A`'s centre and `to` at `B`'s. `G` is much closer
    /// to `to` than `Z` is, and `A'` only a little farther from `from` than `A`, so the
    /// pair with the smallest total displacement is `(A', G)`. Taking the first pair
    /// that connects would settle for `(A, A)`.
    fn two_disjoint_components_with_a_closer_alternate_pairing() -> BuiltRegion {
        use super::super::format::{DEPTH_NO_COVERAGE, FLAG_LAND, FLAG_NO_COVERAGE};
        let l = lattice();
        let p = lat_lon_to_world(LAT, LON);
        let first = l.tile_at(3, p.x, p.y);
        let w = i32::from(first.cols) * first.cell_world; // tile width == height (square)
        let n_each = first.cell_count();

        let mk = |dx: i32, dy: i32, offset: usize| TileEntry {
            origin_x: first.origin_x + dx * w,
            origin_y: first.origin_y + dy * w,
            payload_offset: (offset * n_each) as u64,
            ..first
        };
        // index: 0=G  1=A'  2=WALL  3=A  4=Z  5=B
        let tiles = vec![
            mk(0, 0, 0),
            mk(1, 0, 1),
            mk(2, 0, 2),
            mk(3, 0, 3),
            mk(4, 0, 4),
            mk(0, 1, 5), // B, south of G: only corner-touches tile 1, no shared edge
        ];

        let mut flags = vec![0u8; n_each * 6];
        let mut depth_min = vec![50u16; n_each * 6];
        let mut depth_max = vec![100u16; n_each * 6];
        for i in 0..n_each {
            flags[2 * n_each + i] = FLAG_LAND; // WALL: entirely land, blocks both its seams
                                               // B: no coverage and no charted depth, so no portal
                                               // at all. With a real depth it would be navigable
                                               // and connect to G.
            flags[5 * n_each + i] = FLAG_NO_COVERAGE;
            depth_min[5 * n_each + i] = DEPTH_NO_COVERAGE;
            depth_max[5 * n_each + i] = DEPTH_NO_COVERAGE;
        }
        let stitch = compute_stitch(&tiles);
        BuiltRegion {
            tiles,
            depth_min,
            depth_max,
            flags,
            stitch,
            report: Default::default(),
        }
    }

    #[test]
    fn topology_route_graced_picks_the_jointly_closest_pairing_not_the_first_found() {
        let built = two_disjoint_components_with_a_closer_alternate_pairing();
        let comps = label_band(&built, 5.0);
        let portals = super::super::portals::detect_portals(&built, &comps);

        // A and Z are one component, A' and G a different one, and B is isolated.
        assert!(
            topology_route(&built, &portals, 3, 4, 10).is_some(),
            "A-Z must connect"
        );
        assert!(
            topology_route(&built, &portals, 1, 0, 10).is_some(),
            "A'-G must connect"
        );
        assert!(
            topology_route(&built, &portals, 3, 0, 10).is_none(),
            "A and G must NOT be in the same component"
        );
        assert!(
            topology_route(&built, &portals, 3, 5, 10).is_none(),
            "B must be isolated"
        );

        let a = built.tiles[3];
        let b = built.tiles[5];
        let from = a.centre_of(u32::from(a.cols) / 2, u32::from(a.rows) / 2);
        let to = b.centre_of(u32::from(b.cols) / 2, u32::from(b.rows) / 2);

        let (route, start, goal) =
            topology_route_graced(&built, &portals, from, to, 10, 1_000_000.0)
                .expect("the {A', G} component must produce a real graced route");
        assert_eq!(
            start.tile, 1,
            "must pick A' (tile 1), not settle for the direct A (tile 3)"
        );
        assert_eq!(
            goal.tile, 0,
            "must pick G (tile 0), not the far Z (tile 4) or the isolated direct B (tile 5)"
        );
        assert!(
            !route.hops.is_empty(),
            "the winning pairing is a real crossing, not a same-tile accident"
        );
    }

    /// Four same-rung 2x2 tiles arranged NW/NE/SW/SE: a 4-cycle where each tile touches
    /// its two orthogonal neighbours. `blocked` names which tiles are entirely
    /// `FLAG_LAND`.
    fn quadrants_ring(blocked: &[&str]) -> BuiltRegion {
        use super::super::format::FLAG_LAND;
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
    fn a_blocked_corner_forces_the_detour_around_the_ring() {
        // NW (0) to SE (3) are diagonal, so an open ring offers two 2-hop paths: via NE
        // (1) or via SW (2). Blocking NE must force the SW path.
        let built = quadrants_ring(&["ne"]);
        let comps = label_band(&built, 1.0);
        let portals = super::super::portals::detect_portals(&built, &comps);
        let route = topology_route(&built, &portals, 0, 3, 10).expect("the sw path must exist");
        assert_eq!(route.hops.len(), 2);
        assert_eq!(route.hops[0].tile, 0);
        assert_eq!(
            route.hops[0].neighbour_tile, 2,
            "must detour via sw (tile 2), not the blocked ne"
        );
        assert_eq!(route.hops[1].tile, 2);
        assert_eq!(route.hops[1].neighbour_tile, 3);
    }

    #[test]
    fn blocking_both_bridges_leaves_no_route_at_all() {
        let built = quadrants_ring(&["ne", "sw"]);
        let comps = label_band(&built, 1.0);
        let portals = super::super::portals::detect_portals(&built, &comps);
        assert!(topology_route(&built, &portals, 0, 3, 10).is_none());
    }

    #[test]
    fn a_genuine_tie_breaks_deterministically_toward_the_lower_tile_id() {
        // Nothing blocked: NW->NE->SE and NW->SW->SE cost exactly the same. The `(f, h,
        // id)` order settles NE (tile 1) before SW (tile 2), and an equal cost never
        // replaces a settled one, so NE wins.
        let built = quadrants_ring(&[]);
        let comps = label_band(&built, 1.0);
        let portals = super::super::portals::detect_portals(&built, &comps);
        let route = topology_route(&built, &portals, 0, 3, 10).unwrap();
        assert_eq!(route.hops.len(), 2);
        assert_eq!(
            route.hops[0].neighbour_tile, 1,
            "the tie must resolve toward ne (tile 1), not sw (tile 2)"
        );
        assert_eq!(route.hops[1].tile, 1);
        assert_eq!(route.hops[1].neighbour_tile, 3);

        for _ in 0..3 {
            assert_eq!(topology_route(&built, &portals, 0, 3, 10).unwrap(), route);
        }
    }

    // ── TopologyWeights / topology_route_with ──────────────────────────

    #[test]
    fn topology_route_with_default_weights_matches_topology_route_exactly() {
        let built = quadrants_ring(&[]);
        let comps = label_band(&built, 1.0);
        let portals = super::super::portals::detect_portals(&built, &comps);
        let unweighted = topology_route(&built, &portals, 0, 3, 10).unwrap();
        let weighted =
            topology_route_with(&built, &portals, 0, 3, 10, TopologyWeights::default()).unwrap();
        assert_eq!(unweighted, weighted);
    }

    #[test]
    fn tss_avoidance_weight_pushes_the_route_off_a_flagged_portal() {
        use super::super::format::FLAG_TSS;
        // Flag NE's (tile 1) cells TSS. The unweighted tie-break picks NE; a nonzero
        // `tss_avoidance_weight` must push the route onto SW (tile 2).
        let mut built = quadrants_ring(&[]);
        let ne = built.tiles[1];
        for i in 0..4 {
            built.flags[ne.payload_offset as usize + i] |= FLAG_TSS;
        }
        let comps = label_band(&built, 1.0);
        let portals = super::super::portals::detect_portals(&built, &comps);

        let unweighted = topology_route(&built, &portals, 0, 3, 10).unwrap();
        assert_eq!(
            unweighted.hops[0].neighbour_tile, 1,
            "sanity: unweighted must still prefer ne, or this test proves nothing"
        );

        let weights = TopologyWeights {
            tss_avoidance_weight: 1.0,
            fairway_preference_weight: 0.0,
        };
        let weighted = topology_route_with(&built, &portals, 0, 3, 10, weights).unwrap();
        assert_eq!(
            weighted.hops[0].neighbour_tile, 2,
            "tss avoidance must push the route onto sw (tile 2) instead"
        );
        // The costs are not compared: the winning SW path carries no weight, so its cost
        // equals the unweighted one. The switch to tile 2 is the proof.
        assert!(weighted.cost_mm > 0);
    }

    #[test]
    fn fairway_preference_weight_pulls_the_route_onto_a_flagged_portal() {
        use super::super::format::FLAG_FAIRWAY;
        // The mirror image: flag SW's (tile 2) cells as fairway, and
        // `fairway_preference_weight` must discount SW enough to beat NE's tie-break.
        let mut built = quadrants_ring(&[]);
        let sw = built.tiles[2];
        for i in 0..4 {
            built.flags[sw.payload_offset as usize + i] |= FLAG_FAIRWAY;
        }
        let comps = label_band(&built, 1.0);
        let portals = super::super::portals::detect_portals(&built, &comps);

        let unweighted = topology_route(&built, &portals, 0, 3, 10).unwrap();
        assert_eq!(
            unweighted.hops[0].neighbour_tile, 1,
            "sanity: unweighted must still prefer ne, or this test proves nothing"
        );

        let weights = TopologyWeights {
            tss_avoidance_weight: 0.0,
            fairway_preference_weight: 0.5,
        };
        let weighted = topology_route_with(&built, &portals, 0, 3, 10, weights).unwrap();
        assert_eq!(
            weighted.hops[0].neighbour_tile, 2,
            "fairway preference must pull the route onto sw (tile 2) instead"
        );
        assert!(
            weighted.cost_mm < unweighted.cost_mm,
            "a discounted, fairway-flagged portal must cost less mm, not more: {} vs {}",
            weighted.cost_mm,
            unweighted.cost_mm
        );
    }

    #[test]
    fn a_weight_that_would_floor_below_min_multiplier_is_clamped_not_negative() {
        // An absurdly large fairway_preference_weight must still floor at
        // MIN_MULTIPLIER; a zero or negative step cost would break A*.
        use super::super::format::FLAG_FAIRWAY;
        let mut built = quadrants_ring(&[]);
        let ne = built.tiles[1];
        for i in 0..4 {
            built.flags[ne.payload_offset as usize + i] |= FLAG_FAIRWAY;
        }
        let comps = label_band(&built, 1.0);
        let portals = super::super::portals::detect_portals(&built, &comps);
        let weights = TopologyWeights {
            tss_avoidance_weight: 0.0,
            fairway_preference_weight: 1_000_000.0,
        };
        let route = topology_route_with(&built, &portals, 0, 3, 10, weights).unwrap();
        assert!(
            route.cost_mm > 0,
            "an absurd preference weight must never drive the route cost to zero or negative"
        );
    }

    #[test]
    fn topology_route_graced_with_also_applies_weights_to_every_candidate_pairing() {
        // The weights must reach the search `topology_route_graced_with` runs per
        // candidate pairing.
        use super::super::format::FLAG_TSS;
        let mut built = quadrants_ring(&[]);
        let ne = built.tiles[1];
        for i in 0..4 {
            built.flags[ne.payload_offset as usize + i] |= FLAG_TSS;
        }
        let comps = label_band(&built, 1.0);
        let portals = super::super::portals::detect_portals(&built, &comps);

        let nw = built.tiles[0].centre_of(0, 0);
        let se = built.tiles[3].centre_of(1, 1);
        let weights = TopologyWeights {
            tss_avoidance_weight: 1.0,
            fairway_preference_weight: 0.0,
        };
        let (route, start, goal) =
            topology_route_graced_with(&built, &portals, nw, se, 10, 0.0, weights).unwrap();
        assert_eq!(start.tile, 0);
        assert_eq!(goal.tile, 3);
        assert_eq!(
            route.hops[0].neighbour_tile, 2,
            "grace's own weighted search must also avoid the TSS-flagged ne portal"
        );
    }

    #[test]
    fn a_multi_edge_seam_still_routes_deterministically() {
        // One blocked row splits the seam into two parallel portals between the same
        // tile pair. A route must cross one of them without double-counting or reporting
        // the wrong portal id.
        use super::super::bands::global_index;
        use super::super::field::TILE_CELLS;
        use super::super::format::FLAG_LAND;
        let mut built = open_row(2);
        let mid = TILE_CELLS / 2;
        let west = built.tiles[0];
        let east = built.tiles[1];
        built.flags[global_index(&west, u32::from(west.cols) - 1, mid)] = FLAG_LAND;
        built.flags[global_index(&east, 0, mid)] = FLAG_LAND;

        let comps = label_band(&built, 5.0);
        let portals = super::super::portals::detect_portals(&built, &comps);
        assert_eq!(
            portals.len(),
            4,
            "one blocked row splits the seam into two crossings, each direction"
        );

        let route = topology_route(&built, &portals, 0, 1, 10)
            .expect("a route across one of the two parallel portals must exist");
        assert_eq!(route.hops.len(), 1);
        assert_eq!(route.hops[0].tile, 0);
        assert_eq!(route.hops[0].neighbour_tile, 1);
        let winner = &portals[route.hops[0].portal as usize];
        assert_eq!(winner.tile, 0);
        assert_eq!(winner.neighbour_tile, 1);

        for _ in 0..3 {
            assert_eq!(topology_route(&built, &portals, 0, 1, 10).unwrap(), route);
        }
    }

    #[test]
    fn determinism_holds_across_repeated_runs() {
        let built = open_row(6);
        let comps = label_band(&built, 5.0);
        let portals = super::super::portals::detect_portals(&built, &comps);
        let first = topology_route(&built, &portals, 0, 5, 10).unwrap();
        for _ in 0..3 {
            assert_eq!(topology_route(&built, &portals, 0, 5, 10).unwrap(), first);
        }
    }

    #[test]
    fn an_unknown_tile_index_is_rejected_not_panicked() {
        let built = open_row(2);
        let comps = label_band(&built, 5.0);
        let portals = super::super::portals::detect_portals(&built, &comps);
        assert!(topology_route(&built, &portals, 0, 99, 10).is_none());
        assert!(topology_route(&built, &portals, 99, 0, 10).is_none());
    }

    #[test]
    fn find_tile_locates_the_containing_tile_and_rejects_outside_points() {
        let built = open_row(3);
        for i in 0..3u32 {
            let mid = built.tiles[i as usize].extent().midpoint();
            assert_eq!(find_tile(&built, mid), Some(i));
        }
        let far_outside = WorldXy::new(
            built.tiles[0].origin_x - 10_000_000,
            built.tiles[0].origin_y - 10_000_000,
        );
        assert_eq!(find_tile(&built, far_outside), None);
    }

    #[test]
    fn find_tile_resolves_a_shared_seam_the_same_way_cell_of_does() {
        // A point exactly on the shared seam between tile 0 (west) and tile 1 (east):
        // `find_tile` must agree with `cell_of`'s half-open rule, unlike the inclusive
        // `Extent::contains_point`.
        let built = open_row(2);
        let seam_x = built.tiles[1].origin_x; // == tile 0's own xmax
        let on_seam = WorldXy::new(seam_x, built.tiles[0].origin_y);
        assert_eq!(
            find_tile(&built, on_seam),
            Some(1),
            "the east tile owns its own west edge, not the west tile its east edge"
        );
        assert!(built.tiles[1].cell_of(on_seam).is_some());
        assert!(
            built.tiles[0].cell_of(on_seam).is_none(),
            "cell_of's own half-open rule must exclude the west tile here"
        );

        // snap_point must not report an internal seam as outside the region.
        let snap =
            snap_point(&built, on_seam).expect("an internal seam is still inside the region");
        assert_eq!(snap.tile, 1);
        assert_eq!(snap.col, 0);
    }

    #[test]
    fn snap_point_returns_the_lattices_own_canonical_cell_centre() {
        let built = open_row(2);
        let tile = built.tiles[1];
        let inside = WorldXy::new(
            tile.origin_x + tile.cell_world / 3,
            tile.origin_y + tile.cell_world / 3,
        );
        let snap = snap_point(&built, inside).expect("inside the built region");
        assert_eq!(snap.tile, 1);
        assert_eq!(snap.col, 0);
        assert_eq!(snap.row, 0);
        assert_eq!(snap.cell_centre, tile.centre_of(0, 0));
        assert_eq!(snap.global_index, global_index(&tile, 0, 0));

        let far_outside = WorldXy::new(
            built.tiles[0].origin_x - 10_000_000,
            built.tiles[0].origin_y - 10_000_000,
        );
        assert!(snap_point(&built, far_outside).is_none());
    }

    #[test]
    fn corridor_extent_covers_every_tile_the_route_actually_crossed() {
        let built = open_row(5);
        let comps = label_band(&built, 5.0);
        let portals = super::super::portals::detect_portals(&built, &comps);
        let route = topology_route(&built, &portals, 0, 4, 10).unwrap();

        let unpadded = corridor_extent(&built, &route, 0.0);
        for tile in &built.tiles {
            assert!(
                unpadded.includes(&tile.extent()),
                "corridor must cover every tile on the route: {tile:?}"
            );
        }
        let padded = corridor_extent(&built, &route, 500.0);
        assert!(padded.includes(&unpadded));
        assert_ne!(
            padded, unpadded,
            "a positive pad must actually grow the box"
        );
    }

    #[test]
    fn corridor_extent_on_a_same_tile_route_is_just_that_one_tile() {
        let built = open_row(3);
        let route = TopologyRoute {
            start_tile: 1,
            goal_tile: 1,
            hops: Vec::new(),
            cost_mm: 0,
            demoted_portals: Vec::new(),
            directional_penalized_portals: Vec::new(),
        };
        let corridor = corridor_extent(&built, &route, 0.0);
        assert_eq!(corridor, built.tiles[1].extent());
    }

    #[test]
    fn corridor_extent_clamps_bad_padding_rather_than_shrinking() {
        let built = open_row(2);
        let route = TopologyRoute {
            start_tile: 0,
            goal_tile: 0,
            hops: Vec::new(),
            cost_mm: 0,
            demoted_portals: Vec::new(),
            directional_penalized_portals: Vec::new(),
        };
        let plain = corridor_extent(&built, &route, 0.0);
        for bad in [-500.0, f64::NAN, f64::NEG_INFINITY] {
            assert_eq!(corridor_extent(&built, &route, bad), plain);
        }
    }

    #[test]
    fn corridor_extent_pad_is_real_metres_not_raw_world_units() {
        // `pad_m` is metres, while `Extent::expand` takes world units; checked against
        // `radius_world_units`.
        let built = open_row(1);
        let route = TopologyRoute {
            start_tile: 0,
            goal_tile: 0,
            hops: Vec::new(),
            cost_mm: 0,
            demoted_portals: Vec::new(),
            directional_penalized_portals: Vec::new(),
        };
        let unpadded = corridor_extent(&built, &route, 0.0);
        let pad_m = 500.0;
        let padded = corridor_extent(&built, &route, pad_m);
        let expected_units =
            crate::routing::hazards::radius_world_units(unpadded.midpoint(), pad_m).round() as i32;
        assert_eq!(padded.xmin, unpadded.xmin - expected_units);
        assert_eq!(padded.xmax, unpadded.xmax + expected_units);
        assert_eq!(padded.ymin, unpadded.ymin - expected_units);
        assert_eq!(padded.ymax, unpadded.ymax + expected_units);
        // Also assert the grown span is a substantial fraction of the requested metres,
        // which rules out a missing unit conversion.
        assert!(
            expected_units > 1000,
            "500 m must be far more than 500 world units at this latitude"
        );
    }

    // ── Corridor scoping ──────────────────────────────────────────────

    /// A featureless `Cell` that claims exactly `extent` at `scale`, which is all
    /// [`filter_cells_to_corridor`] reads.
    fn cell_claiming(extent: Extent, scale: u32) -> Cell {
        Cell {
            meta: crate::model::CellMeta {
                compilation_scale: scale,
                ..Default::default()
            },
            features: Vec::new(),
            extent,
        }
    }

    /// A world box `half_side_m` around (`lat`, `lon`).
    fn box_around(lat: f64, lon: f64, half_side_m: f64) -> Extent {
        let c = lat_lon_to_world(lat, lon);
        let r = radius_world_units(c, half_side_m).round() as i32;
        Extent::new(c.x - r, c.x + r, c.y - r, c.y + r)
    }

    #[test]
    fn filter_keeps_the_cells_the_scope_reaches_and_drops_the_rest() {
        // All three share the finest scale, so the compilation-scale guard cannot be
        // what keeps a cell here.
        let inside = cell_claiming(box_around(LAT, LON, 200.0), 10_000);
        let touching = cell_claiming(box_around(LAT, LON + 0.02, 200.0), 10_000);
        let far = cell_claiming(box_around(LAT, LON + 5.0, 200.0), 10_000);
        let cells = [&inside, &touching, &far];

        let scope = box_around(LAT, LON + 0.01, 1500.0);
        assert!(scope.intersects(&inside.extent) && scope.intersects(&touching.extent));
        assert!(!scope.intersects(&far.extent));

        let kept = filter_cells_to_corridor(&cells, scope);
        assert_eq!(kept.len(), 2, "the far cell must be dropped");
        assert!(std::ptr::eq(kept[0], &inside));
        assert!(
            std::ptr::eq(kept[1], &touching),
            "input order must survive — `constraints::build`'s M_QUAL \
             lookup is first-match per cell"
        );
    }

    #[test]
    fn filter_on_an_invalid_scope_returns_the_input_untouched() {
        // When the topology found no route, the candidate set must not be narrowed.
        let a = cell_claiming(box_around(LAT, LON, 200.0), 10_000);
        let b = cell_claiming(box_around(LAT, LON + 5.0, 200.0), 10_000);
        let cells = [&a, &b];
        let kept = filter_cells_to_corridor(&cells, Extent::invalid());
        assert_eq!(kept.len(), 2);
        assert!(std::ptr::eq(kept[0], &a) && std::ptr::eq(kept[1], &b));
    }

    #[test]
    fn filter_falls_back_rather_than_returning_an_empty_set() {
        let a = cell_claiming(box_around(LAT, LON, 200.0), 10_000);
        let cells = [&a];
        let elsewhere = box_around(LAT + 10.0, LON + 10.0, 200.0);
        assert!(!elsewhere.intersects(&a.extent));
        let kept = filter_cells_to_corridor(&cells, elsewhere);
        assert_eq!(
            kept.len(),
            1,
            "an empty filtered set means the scope was computed wrong, \
             not that the caller's cells are irrelevant"
        );
    }

    #[test]
    fn filter_falls_back_when_the_finest_compilation_scale_would_be_lost() {
        // Dropping the only 1:5000 cell would change `constraints::build`'s
        // `compilation_scale` and with it the grid resolution and the route.
        let near = cell_claiming(box_around(LAT, LON, 200.0), 40_000);
        let finest_but_far = cell_claiming(box_around(LAT, LON + 5.0, 200.0), 5_000);
        let cells = [&near, &finest_but_far];
        let scope = box_around(LAT, LON, 1500.0);
        assert!(!scope.intersects(&finest_but_far.extent));

        let kept = filter_cells_to_corridor(&cells, scope);
        assert_eq!(kept.len(), 2, "the finest-scale cell must not be lost");

        // Same geometry, but the finest scale is also present on a cell the scope keeps:
        // now the far one is droppable.
        let near_finest = cell_claiming(box_around(LAT, LON, 200.0), 5_000);
        let cells = [&near_finest, &finest_but_far];
        let kept = filter_cells_to_corridor(&cells, scope);
        assert_eq!(kept.len(), 1);
        assert!(std::ptr::eq(kept[0], &near_finest));
    }

    #[test]
    fn filter_always_keeps_a_cell_that_claims_no_extent() {
        // `Extent::intersects` answers `false` for an invalid operand,
        // which would silently drop a cell that made no claim at all.
        let quiet = cell_claiming(Extent::invalid(), 10_000);
        let near = cell_claiming(box_around(LAT, LON, 200.0), 10_000);
        let cells = [&quiet, &near];
        let kept = filter_cells_to_corridor(&cells, box_around(LAT, LON, 1500.0));
        assert_eq!(kept.len(), 2);
        assert!(std::ptr::eq(kept[0], &quiet));
    }

    #[test]
    fn scope_pad_adds_grace_and_lateral_margin_and_survives_nonsense() {
        assert_eq!(corridor_scope_pad_m(150.0, 20.0), 170.0);
        assert_eq!(corridor_scope_pad_m(0.0, 0.0), 0.0);
        // Bad input must contribute nothing, never a negative pad or a NaN.
        assert_eq!(corridor_scope_pad_m(-150.0, 20.0), 20.0);
        assert_eq!(corridor_scope_pad_m(f64::NAN, 20.0), 20.0);
        assert_eq!(corridor_scope_pad_m(150.0, f64::INFINITY), 150.0);
    }

    #[test]
    fn scope_contains_both_raw_endpoints_whatever_the_topology_snapped_to() {
        // Any cell containing either raw query point survives, because the scope is
        // extended over both points.
        let built = open_row(2);
        let route = TopologyRoute {
            start_tile: 0,
            goal_tile: 0,
            hops: Vec::new(),
            cost_mm: 0,
            demoted_portals: Vec::new(),
            directional_penalized_portals: Vec::new(),
        };
        let from = built.tiles[0].centre_of(1, 1);
        let to = built.tiles[1].centre_of(1, 1);

        let scope = corridor_scope_extent(&built, &route, from, to, 150.0);
        assert!(scope.valid);
        assert!(scope.contains_point(from) && scope.contains_point(to));
    }

    #[test]
    fn an_antimeridian_crossing_query_refuses_to_produce_a_scope_at_all() {
        // `worldx_to_lon` wraps into ±180°, so the recovered box would come back inside
        // out. Both crossing directions must refuse, which makes
        // `filter_cells_to_corridor` keep everything.
        for (lon_a, lon_b) in [(179.9, -179.9), (-179.9, 179.9)] {
            let from = lat_lon_to_world(60.0, lon_a);
            let to = lat_lon_to_world(60.0, lon_b);
            assert!(
                fine_search_corridor_extent(from, to).is_none(),
                "({lon_a}, {lon_b}) crosses the antimeridian and must not produce a box"
            );
            let built = open_row(1);
            let route = TopologyRoute {
                start_tile: 0,
                goal_tile: 0,
                hops: Vec::new(),
                cost_mm: 0,
                demoted_portals: Vec::new(),
                directional_penalized_portals: Vec::new(),
            };
            assert!(!corridor_scope_extent(&built, &route, from, to, 150.0).valid);
        }
    }

    /// Why [`filter_cells_to_corridor`] is not used by the query path. If this test ever
    /// fails, `routing::artifact` keeps its resolution across a cell drop and scoping
    /// has become possible.
    ///
    /// Two cells at backend defaults (`CatzocMode::Full`, `lateral_margin_m = 30.0`).
    /// The near cell is inside its own `M_QUAL` CATZOC=1 zone; the far cell is ~110 km
    /// east with an unzoned `LNDARE`, which contributes the 1000 m fallback to
    /// `constraints::build`'s `coarsest_horizontal_m`. Dropping it moves the grid from
    /// the 256 m rung to the 8 m one, and the route with it.
    #[test]
    fn dropping_a_distant_cell_can_change_the_route_via_the_catzoc_scalar() {
        use crate::model::{AttrValue, CellMeta, Feature, Geometry, Polygon};
        use crate::routing::artifact::{
            artifact_route_lonlat, ArtifactParams, ArtifactWeights, CatzocMode,
        };

        fn ring(lat: f64, lon: f64, half_m: f64) -> Vec<WorldXy> {
            let dlat = half_m / 111_320.0;
            let dlon = half_m / (111_320.0 * lat.to_radians().cos());
            vec![
                lat_lon_to_world(lat - dlat, lon - dlon),
                lat_lon_to_world(lat - dlat, lon + dlon),
                lat_lon_to_world(lat + dlat, lon + dlon),
                lat_lon_to_world(lat + dlat, lon - dlon),
            ]
        }
        fn area(class: &str, lat: f64, lon: f64, half_m: f64, attrs: &[(&str, i64)]) -> Feature {
            let mut map = BTreeMap::new();
            for (k, v) in attrs {
                map.insert((*k).to_string(), AttrValue::Int(*v));
            }
            Feature::new(
                1,
                class.into(),
                map,
                Some(Geometry::Areas(vec![Polygon {
                    outer: ring(lat, lon, half_m),
                    holes: vec![],
                }])),
            )
        }
        fn cell_of(features: Vec<Feature>) -> Cell {
            let mut extent = Extent::invalid();
            for f in &features {
                extent.extend(&f.extent);
            }
            Cell {
                meta: CellMeta {
                    compilation_scale: 10_000,
                    ..Default::default()
                },
                features,
                extent,
            }
        }

        let near = cell_of(vec![
            area("M_COVR", LAT, LON, 3000.0, &[("CATCOV", 1)]),
            area("M_QUAL", LAT, LON, 3000.0, &[("CATZOC", 1)]),
            area("LNDARE", LAT + 0.02, LON, 100.0, &[]),
        ]);
        let far = cell_of(vec![
            area("M_COVR", LAT, LON + 1.7, 3000.0, &[("CATCOV", 1)]),
            area("LNDARE", LAT, LON + 1.7, 100.0, &[]),
        ]);

        let from = (LON - 0.005, LAT - 0.004);
        let to = (LON + 0.005, LAT + 0.004);
        let params = ArtifactParams {
            required_depth_m: 1.0,
            avoid_depth_m: 0.0,
            soft_prefer_depth_m: 0.0,
            required_air_draft_m: 0.0,
            lateral_margin_m: 30.0,
            endpoint_grace_radius_m: 150.0,
            catzoc_mode: CatzocMode::Full,
            allow_restricted_entry: false,
            force_finest_resolution: false,
        };
        let weights = ArtifactWeights::default();

        // The far cell is droppable: the fine search's widest corridor does not reach
        // it.
        let from_w = lat_lon_to_world(from.1, from.0);
        let to_w = lat_lon_to_world(to.1, to.0);
        let term3 = fine_search_corridor_extent(from_w, to_w).expect("a well-formed corridor here");
        assert!(
            !term3.intersects(&far.extent),
            "the far cell must sit outside the fine search's own widest corridor, or this              test is not about the drop path at all"
        );

        let both: Vec<&Cell> = vec![&near, &far];
        let kept = filter_cells_to_corridor(&both, term3);
        assert_eq!(kept.len(), 1, "the far cell is dropped by the filter");

        let unscoped = artifact_route_lonlat(from.0, from.1, to.0, to.1, &both, &params, &weights)
            .expect("open water routes");
        let scoped = artifact_route_lonlat(from.0, from.1, to.0, to.1, &kept, &params, &weights)
            .expect("open water routes");

        assert_eq!(unscoped.diagnostics.catzoc_horizontal_m, 1000.0);
        assert_eq!(scoped.diagnostics.catzoc_horizontal_m, 5.0);
        assert_eq!(unscoped.diagnostics.ladder_cell_m, 256.0);
        assert_eq!(scoped.diagnostics.ladder_cell_m, 8.0);
        assert_ne!(
            unscoped, scoped,
            "dropping a cell 110 km from the route changed the answer. If this              ever stops being true, `routing::artifact::constraints::build` has learned to              keep its region-global scalars across a cell drop, and corridor scoping (see              `corridor_scope_extent`) can finally be wired up."
        );
    }

    #[test]
    fn the_recovered_search_corridor_never_comes_back_smaller_than_the_real_one() {
        // `fine_search_corridor_extent` recovers its box through degrees and must never
        // come back smaller than the box the fine search's widest attempt builds,
        // reconstructed here from the same constants
        // (`routing::raster::Corridor::with_pad`).
        use crate::coords::sm_from_world;
        use crate::routing::corridor::{
            CORRIDOR_PAD_CAP_M, CORRIDOR_PAD_FACTORS, CORRIDOR_PAD_FLOOR_M,
        };

        let widest_corridor = |from: WorldXy, to: WorldXy| -> Extent {
            let (ex, ey) = sm_from_world(to, from);
            let direct_m = (ex * ex + ey * ey).sqrt();
            let pad_m = (direct_m * CORRIDOR_PAD_FACTORS[CORRIDOR_PAD_FACTORS.len() - 1])
                .clamp(CORRIDOR_PAD_FLOOR_M, CORRIDOR_PAD_CAP_M);
            let centre = WorldXy::new(
                ((from.x as i64 + to.x as i64) / 2) as i32,
                ((from.y as i64 + to.y as i64) / 2) as i32,
            );
            let pad = radius_world_units(centre, pad_m) as i32;
            Extent::new(
                from.x.min(to.x).saturating_sub(pad),
                from.x.max(to.x).saturating_add(pad),
                from.y.min(to.y).saturating_sub(pad),
                from.y.max(to.y).saturating_add(pad),
            )
        };

        // Different regimes: a zero-length query, a few metres (the pad floor binds), a
        // few hundred metres, a coastal hop, and a leg long enough to hit the 50 km pad
        // cap. Southern hemisphere and a negative longitude included.
        for &(lat0, lon0, lat1, lon1) in &[
            (54.0, 11.0, 54.0, 11.0),
            (54.0, 11.0, 54.00003, 11.00003),
            (53.9930, 11.3711, 53.9896, 11.3711),
            (54.43632, 13.03045, 54.43316, 13.03667),
            (55.0, 12.0, 55.5, 12.9),
            (37.78, -122.59, 37.30, -123.40),
            (-33.86, 151.20, -34.20, 151.60),
            (60.0, -5.0, 59.0, 1.0),
        ] {
            let from = lat_lon_to_world(lat0, lon0);
            let to = lat_lon_to_world(lat1, lon1);
            let real = widest_corridor(from, to);
            let recovered =
                fine_search_corridor_extent(from, to).expect("a well-formed corridor here");
            assert!(
                recovered.includes(&real),
                "({lat0},{lon0})→({lat1},{lon1}): recovered {recovered:?} must cover the \
                 fine search's own widest corridor {real:?} — a degrees round trip that \
                 came back SHORT would let a real cell be dropped"
            );
            // The slack must stay small: no edge may be more than
            // `SCOPE_ROUND_TRIP_SLACK_UNITS` plus one rounding step out.
            let bound = SCOPE_ROUND_TRIP_SLACK_UNITS + 1;
            assert!(
                (real.xmin - recovered.xmin) <= bound
                    && (recovered.xmax - real.xmax) <= bound
                    && (real.ymin - recovered.ymin) <= bound
                    && (recovered.ymax - real.ymax) <= bound,
                "({lat0},{lon0})→({lat1},{lon1}): recovered {recovered:?} drifted far past \
                 the intended {SCOPE_ROUND_TRIP_SLACK_UNITS}-unit slack around {real:?}"
            );
        }
    }

    #[test]
    fn scope_grows_with_the_pad_but_never_below_the_search_corridor() {
        let built = open_row(2);
        let comps = label_band(&built, 5.0);
        let portals = super::super::portals::detect_portals(&built, &comps);
        let route = topology_route(&built, &portals, 0, 1, 10).expect("a route must exist");
        let from = built.tiles[0].centre_of(1, 1);
        let to = built.tiles[1].centre_of(1, 1);

        let tight = corridor_scope_extent(&built, &route, from, to, 0.0);
        // 20 km is far past the fine search's 2 km pad floor for a hop this short, so
        // the corridor term dominates and the pad must show in the answer.
        let loose = corridor_scope_extent(&built, &route, from, to, 20_000.0);
        assert!(loose.includes(&tight));
        assert_ne!(loose, tight, "a real pad must actually grow the scope");
    }

    #[test]
    fn a_cell_just_outside_the_raw_corridor_survives_the_padded_scope() {
        // A cell the tile corridor misses, but that a fine-search detour could need,
        // must stay in the slice.
        let built = open_row(2);
        let route = TopologyRoute {
            start_tile: 0,
            goal_tile: 0,
            hops: Vec::new(),
            cost_mm: 0,
            demoted_portals: Vec::new(),
            directional_penalized_portals: Vec::new(),
        };
        let raw = corridor_extent(&built, &route, 0.0);
        // A one-world-unit sliver hugging the corridor's east edge from
        // outside — inside nothing but the pad.
        let just_outside = Extent::new(raw.xmax + 1, raw.xmax + 2, raw.ymin, raw.ymax);
        assert!(!raw.intersects(&just_outside));

        let cell = cell_claiming(just_outside, 10_000);
        let other = cell_claiming(raw, 10_000);
        let cells = [&other, &cell];

        let padded = corridor_extent(&built, &route, 500.0);
        assert!(padded.intersects(&just_outside));
        assert_eq!(filter_cells_to_corridor(&cells, padded).len(), 2);
        // Without the pad it is dropped, so the assertion above is about the pad.
        assert_eq!(filter_cells_to_corridor(&cells, raw).len(), 1);
    }

    #[test]
    fn straight_line_lower_bound_grows_with_distance_and_is_symmetric() {
        let m = 1.0;
        let near = straight_line_lower_bound_mm((LON, LAT), (LON + 0.01, LAT), m);
        let far = straight_line_lower_bound_mm((LON, LAT), (LON + 0.10, LAT), m);
        assert!(near > 0);
        assert!(far > near);
        assert_eq!(
            straight_line_lower_bound_mm((LON, LAT), (LON + 0.10, LAT), m),
            straight_line_lower_bound_mm((LON + 0.10, LAT), (LON, LAT), m),
        );
        // Degenerate: same point → 0, never negative.
        assert_eq!(straight_line_lower_bound_mm((LON, LAT), (LON, LAT), m), 0);
        // Tighter floor → strictly larger bound.
        assert!(
            straight_line_lower_bound_mm((LON, LAT), (LON + 0.10, LAT), 1.0)
                > straight_line_lower_bound_mm((LON, LAT), (LON + 0.10, LAT), MIN_MULTIPLIER)
        );
    }

    #[test]
    fn effective_min_multiplier_is_one_without_preference_and_floors_at_min() {
        assert_eq!(effective_min_multiplier(0.0), 1.0);
        assert_eq!(effective_min_multiplier(0.3), 0.7);
        // Clamped at MIN_MULTIPLIER, never below.
        assert_eq!(effective_min_multiplier(5.0), MIN_MULTIPLIER);
        // Non-finite / negative → treated as no discount.
        assert_eq!(effective_min_multiplier(f64::NAN), 1.0);
        assert_eq!(effective_min_multiplier(-1.0), 1.0);
    }

    #[test]
    fn verification_status_wire_spellings_are_stable() {
        assert_eq!(VerificationStatus::Verified.as_str(), "verified");
        assert_eq!(
            VerificationStatus::ApproximateLegs.as_str(),
            "approximate_legs"
        );
        assert_eq!(VerificationStatus::Unverified.as_str(), "unverified");
    }

    #[test]
    fn route_result_gap_is_zero_at_the_bound_and_clamps_below_it() {
        // `from_fine_route` takes the route only for its cost and legs, so a minimal
        // hand-built one suffices.
        let route = crate::routing::ArtifactRoute {
            waypoints: vec![(0.0, 0.0), (1.0, 0.0)],
            distance_m: 0.0,
            approximate_legs: vec![false],
            check_manually_legs: vec![false],
            depth_band_legs: vec![false],
            start_snap_m: 0.0,
            end_snap_m: 0.0,
            diagnostics: crate::routing::ArtifactDiagnostics {
                grid_cols: 0,
                grid_rows: 0,
                cell_size_m: 0.0,
                ladder_cell_m: 0.0,
                finest_allowed_cell_m: 0.0,
                catzoc_horizontal_m: 0.0,
                compilation_scale: 0,
                blocked_cells: 0,
                unknown_cells: 0,
                nodes_expanded: 0,
                corridor_widen_attempts: 0,
                route_cost_mm: 1_000,
            },
        };
        // cost == bound → gap 0.
        assert_eq!(
            RouteResult::from_fine_route(&route, 1_000).optimality_gap,
            0.0
        );
        // cost above bound → positive gap.
        let g = RouteResult::from_fine_route(&route, 800).optimality_gap;
        assert!((g - 0.25).abs() < 1e-9, "{g}");
        // A bound above the cost cannot happen with an admissible bound, but is clamped,
        // not negative.
        assert_eq!(
            RouteResult::from_fine_route(&route, 5_000).optimality_gap,
            0.0
        );
        // no bound → gap 0, status Verified (no approximate legs).
        let r = RouteResult::from_fine_route(&route, 0);
        assert_eq!(r.optimality_gap, 0.0);
        assert_eq!(r.verification_status, VerificationStatus::Verified);
    }

    #[test]
    fn route_result_status_follows_the_approximate_legs() {
        let mut route = crate::routing::ArtifactRoute {
            waypoints: vec![(0.0, 0.0), (1.0, 0.0)],
            distance_m: 0.0,
            approximate_legs: vec![true],
            check_manually_legs: vec![false],
            depth_band_legs: vec![false],
            start_snap_m: 0.0,
            end_snap_m: 0.0,
            diagnostics: crate::routing::ArtifactDiagnostics {
                grid_cols: 0,
                grid_rows: 0,
                cell_size_m: 0.0,
                ladder_cell_m: 0.0,
                finest_allowed_cell_m: 0.0,
                catzoc_horizontal_m: 0.0,
                compilation_scale: 0,
                blocked_cells: 0,
                unknown_cells: 0,
                nodes_expanded: 0,
                corridor_widen_attempts: 0,
                route_cost_mm: 1_000,
            },
        };
        assert_eq!(
            RouteResult::from_fine_route(&route, 900).verification_status,
            VerificationStatus::ApproximateLegs
        );
        route.approximate_legs = vec![false];
        assert_eq!(
            RouteResult::from_fine_route(&route, 900).verification_status,
            VerificationStatus::Verified
        );
    }
}
