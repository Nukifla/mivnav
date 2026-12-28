// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! Searching the water itself: A* over points on triangle edges, and what a
//! straight leg costs. A trip is found on the network of ways
//! ([`super::ways`]); this lays out its parts.

use std::cell::Cell;
use std::cmp::Reverse;
use std::collections::{BinaryHeap, HashMap, HashSet};
use std::hash::{BuildHasherDefault, Hasher};

use rayon::prelude::*;

use super::layer::{Layer, LayerParams};
use super::store::OpenMesh;
use super::{cross, dist, lerp, metres_per_unit, Exit, FLAG_CHARTED, NONE, P};

/// Edge points are at most this far apart, up to [`MAX_EDGE_POINTS`].
const EDGE_POINT_M: f64 = 120.0;
const MAX_EDGE_POINTS: f64 = 5.0;
/// A route in world units. Not yet checked against the charts.
#[derive(Clone, Debug)]
pub struct MeshRoute {
    pub points: Vec<P>,
    /// Its length and some of what makes the water unpleasant, in metres:
    /// what ways are compared by ([`Layer::tri_worth`]).
    pub worth_m: f64,
    /// Goes through water that only MAY be deep enough (or tried to).
    pub relaxed: bool,
    /// Metres each end was moved to usable water.
    pub start_moved_m: f64,
    pub end_moved_m: f64,
}

/// Why there is no route.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NoRoute {
    /// The two ends have no usable water in common near them.
    NotConnected,
    /// Everything between them is blocked or banned.
    Blocked,
}

/// Triangle ids and edge ids are spread enough that one multiply mixes them.
#[derive(Default)]
pub(super) struct IdHasher(u64);

impl Hasher for IdHasher {
    fn finish(&self) -> u64 {
        self.0
    }
    fn write(&mut self, bytes: &[u8]) {
        for b in bytes {
            self.write_u64(self.0 ^ u64::from(*b));
        }
    }
    fn write_u32(&mut self, v: u32) {
        self.write_u64(u64::from(v));
    }
    fn write_u64(&mut self, v: u64) {
        let x = (v ^ (v >> 32)).wrapping_mul(0x9E37_79B9_7F4A_7C15);
        self.0 = x ^ (x >> 29);
    }
}

/// Triangles or patches.
pub(super) type Ids = HashSet<u32, BuildHasherDefault<IdHasher>>;

/// Water that only may be deep enough must bring the ends this much nearer to
/// where they were asked for to be worth it, metres.
pub(super) const NEARER_M: f64 = 20.0;

/// How far to look for usable water, one after the other, metres.
const FARTHER_M: [f64; 3] = [1_000.0, 5_000.0, 20_000.0];

/// How far the ends may be moved to usable water, metres.
#[derive(Clone, Copy, Debug)]
pub struct Reach {
    /// Always.
    pub snap_m: f64,
    /// The start and the end, when there is no way with less, and where the
    /// charts say that nobody can go there. (Where they say nothing, it may
    /// be fine water on other charts.)
    pub far_m: [f64; 2],
}

/// How far past a spot that led nowhere to look for the next, metres; twice
/// as far each time.
const PAST_M: f64 = 100.0;
const PASTS: usize = 8;

/// How far each end may, and must, be moved, metres.
type Moves = [(f64, f64); 2];

/// Solve with the ends moved as little as will do. `avoid`: as for
/// [`super::find_ways`].
pub(super) fn solve_near(
    mesh: &OpenMesh,
    params: &LayerParams,
    [from, to]: [P; 2],
    reach: Reach,
    avoid: &[P],
    solve: impl Fn(&Search, &(End, End)) -> Vec<(Vec<P>, f64)>,
) -> Result<Vec<MeshRoute>, NoRoute> {
    let banned = |layer: &Layer| {
        let at = |p: &P| {
            let mut near = layer.net().tris_near(*p, 0.0).into_iter();
            near.find(|t| layer.mesh.contains(*t, *p))
        };
        avoid.iter().filter_map(at).collect()
    };
    let tried = Cell::new(None);
    let noted = |search: &Search, ends: &(End, End)| {
        tried.set(Some(*ends));
        solve(search, ends)
    };
    let within = |moves: Moves| strict_first(mesh, params, from, to, moves, &banned, &noted);

    let mut moves = [(0.0, reach.snap_m); 2];
    let mut found = within(moves);
    let charted = |q: P| {
        let t = mesh.find(q).map(|t| mesh.mesh.tris[t as usize]);
        t.is_some_and(|t| t.flags & FLAG_CHARTED != 0)
    };
    for farther in FARTHER_M.into_iter().chain([f64::MAX]) {
        if !matches!(found, Err(NoRoute::NotConnected)) {
            break;
        }
        let before = moves;
        for (i, q) in [from, to].into_iter().enumerate() {
            let far = reach.far_m[i].min(farther);
            if far > moves[i].1 && charted(q) {
                moves[i].1 = far;
            }
        }
        if moves != before {
            found = within(moves);
        }
    }
    // The nearest water may lie behind a spot to avoid: look past it.
    let mut past = PAST_M;
    for _ in 0..PASTS {
        let Some((a, b)) = tried.get().filter(|_| found.is_err()) else {
            break;
        };
        let to_avoid = |e: &End| {
            avoid
                .iter()
                .map(|p| dist(*p, e.at))
                .fold(f64::MAX, f64::min)
        };
        let far = [a, b].into_iter().enumerate();
        let cut_off = far
            .filter(|(_, e)| e.moved_m > reach.snap_m && !avoid.is_empty())
            .min_by(|x, y| to_avoid(&x.1).total_cmp(&to_avoid(&y.1)));
        let Some((i, end)) = cut_off else {
            break;
        };
        moves[i] = (end.moved_m + past, reach.far_m[i]);
        past *= 2.0;
        found = within(moves);
    }
    found
}

/// When there is no way: does water near both ends go on into squares that are
/// not open, so that there may be one by those?
pub fn may_lead_out(mesh: &OpenMesh, params: &LayerParams, ends: [P; 2], reach: Reach) -> bool {
    let loose = mesh.layer(&LayerParams {
        relaxed: true,
        ..*params
    });
    let out = loose.net().cut_off(&loose);
    let shut = Ids::default();
    let search = Search::new(&loose, &shut);
    [0, 1].into_iter().all(|i| {
        let near = search.spots(ends[i], (0.0, reach.snap_m.max(reach.far_m[i])));
        near.iter().any(|e| out.contains(&loose.net().water(e.tri)))
    })
}

/// Solve on the strict layer, or on the relaxed one when strict finds nothing
/// or would move an end where relaxed need not. `solve` gives the lines it
/// finds, best first. Never `Ok` and empty.
fn strict_first(
    mesh: &OpenMesh,
    params: &LayerParams,
    from: P,
    to: P,
    moves: Moves,
    banned: impl Fn(&Layer) -> Ids,
    solve: impl Fn(&Search, &(End, End)) -> Vec<(Vec<P>, f64)>,
) -> Result<Vec<MeshRoute>, NoRoute> {
    let layer = |relaxed| mesh.layer(&LayerParams { relaxed, ..*params });
    let done = |lines: Vec<(Vec<P>, f64)>, relaxed, ends: &(End, End)| {
        let route = |(points, worth_m)| MeshRoute {
            points,
            worth_m,
            relaxed,
            start_moved_m: ends.0.moved_m,
            end_moved_m: ends.1.moved_m,
        };
        lines.into_iter().map(route).collect()
    };
    let moved = |e: &(End, End)| e.0.moved_m + e.1.moved_m;

    let strict = layer(false);
    let shut = banned(&strict);
    let search = Search::new(&strict, &shut);
    if let Some(e) = search.ends(from, to, moves) {
        let better = moved(&e) > NEARER_M && {
            let loose = layer(true);
            let shut = banned(&loose);
            Search::new(&loose, &shut)
                .ends(from, to, moves)
                .is_some_and(|l| moved(&l) + NEARER_M < moved(&e))
        };
        if !better {
            let lines = solve(&search, &e);
            if !lines.is_empty() {
                return Ok(done(lines, false, &e));
            }
        }
    }
    let loose = layer(true);
    let shut = banned(&loose);
    let search = Search::new(&loose, &shut);
    let e = search.ends(from, to, moves).ok_or(NoRoute::NotConnected)?;
    let lines = solve(&search, &e);
    if lines.is_empty() {
        return Err(NoRoute::Blocked);
    }
    Ok(done(lines, true, &e))
}

/// A route's end: a point, its triangle, and how far it was moved.
#[derive(Clone, Copy)]
pub(super) struct End {
    pub(super) tri: u32,
    pub(super) at: P,
    pub(super) moved_m: f64,
}

/// A layer minus the triangles banned for this trip.
#[derive(Clone, Copy)]
pub(super) struct Search<'a> {
    pub(super) layer: &'a Layer,
    pub(super) banned: &'a Ids,
    /// Only these patches of water ([`super::net`]), when set.
    within: Option<(&'a [u32], &'a Ids)>,
    /// To go round, dear as [`SHOAL_COST`] says, when set.
    round: Option<&'a Ids>,
    /// Longest pace between looks at shoals and marks, metres, where they are
    /// near. Longer is quicker and good enough to compare ways.
    pace: f64,
}

/// Extra cost per metre in water this trip is to go round ([`super::round`]):
/// a wall, but for an end that lies behind it.
const SHOAL_COST: f64 = 60.0;
/// The pace a finished route is priced at.
const PACE_M: f64 = 12.0;

impl<'a> Search<'a> {
    pub(super) fn new(layer: &'a Layer, banned: &'a Ids) -> Search<'a> {
        Search {
            layer,
            banned,
            within: None,
            round: None,
            pace: PACE_M,
        }
    }

    /// The same search kept to a few patches.
    pub(super) fn within(self, patch_of: &'a [u32], patches: &'a Ids) -> Search<'a> {
        Search {
            within: Some((patch_of, patches)),
            ..self
        }
    }

    /// The same search, but it goes round these triangles.
    pub(super) fn round(self, shoals: &'a Ids) -> Search<'a> {
        Search {
            round: (!shoals.is_empty()).then_some(shoals),
            ..self
        }
    }

    /// Cost per metre inside a triangle.
    fn tri_cost(&self, t: u32) -> f64 {
        let dear = self.round.is_some_and(|s| s.contains(&t));
        self.layer.tri_cost(t) + if dear { SHOAL_COST } else { 0.0 }
    }

    /// What a bend must save to be worth it, metres.
    pub(super) fn turn_m(&self) -> f64 {
        self.layer.params.weights.turn_m
    }

    pub(super) fn paced(self, pace: f64) -> Search<'a> {
        Search { pace, ..self }
    }

    pub(super) fn open(&self, t: u32) -> bool {
        t != NONE
            && self.layer.open[t as usize] != 0
            && (self.banned.is_empty() || !self.banned.contains(&t))
            && self
                .within
                .is_none_or(|(of, only)| only.contains(&of[t as usize]))
    }

    /// The nearest usable spot to `q` in every separate stretch of water
    /// within `max` metres and at least `min` away.
    pub(super) fn spots(&self, q: P, (min, max): (f64, f64)) -> Vec<End> {
        let mesh = &self.layer.mesh;
        let max_units = (max + 1.0) / metres_per_unit(q[1]);
        let net = self.layer.net();
        let found: Vec<End> = net
            .tris_near(q, max_units)
            .into_par_iter()
            .filter_map(|t| {
                if !self.open(t) {
                    return None;
                }
                let v = mesh.corners(t);
                let away = (0..2).any(|k| {
                    let lo = v[0][k].min(v[1][k]).min(v[2][k]);
                    let hi = v[0][k].max(v[1][k]).max(v[2][k]);
                    lo > q[k] + max_units || hi < q[k] - max_units
                });
                if away {
                    return None;
                }
                if min == 0.0 && mesh.contains(t, q) {
                    return Some(End {
                        tri: t,
                        at: q,
                        moved_m: 0.0,
                    });
                }
                let c = [0, 1].map(|k| (v[0][k] + v[1][k] + v[2][k]) / 3.0);
                let area = cross(v[0], v[1], v[2]).abs() / 2.0 * metres_per_unit(c[1]).powi(2);
                if area < 50.0 {
                    return None;
                }
                let near = (0..3)
                    .map(|i| nearest_on(v[i], v[(i + 1) % 3], q))
                    .min_by(|a, b| dist(*a, q).total_cmp(&dist(*b, q)))?;
                // A few metres in from the edge.
                let at = lerp(near, c, (5.0 / dist(near, c).max(1e-6)).min(1.0));
                let moved_m = dist(at, q);
                (moved_m >= min && moved_m < max).then_some(End {
                    tri: t,
                    at,
                    moved_m,
                })
            })
            .collect();
        let mut best: HashMap<u32, End> = HashMap::new();
        for e in found {
            let b = best.entry(net.water(e.tri)).or_insert(e);
            if (e.moved_m, e.tri) < (b.moved_m, b.tri) {
                *b = e;
            }
        }
        let mut out: Vec<End> = best.into_values().collect();
        out.sort_by_key(|e| e.tri);
        out
    }

    /// Both ends in the same connected water, moved as little as possible.
    pub(super) fn ends(&self, from: P, to: P, moves: Moves) -> Option<(End, End)> {
        let water = |e: &End| self.layer.net().water(e.tri);
        let b = self.spots(to, moves[1]);
        self.spots(from, moves[0])
            .into_iter()
            .filter_map(|x| Some((x, *b.iter().find(|y| water(y) == water(&x))?)))
            .min_by(|a, b| (a.0.moved_m + a.1.moved_m).total_cmp(&(b.0.moved_m + b.1.moved_m)))
    }

    /// An edge's one name: the triangle and side with the higher neighbour.
    fn edge(&self, t: u32, i: usize) -> (u32, usize) {
        let n = self.layer.mesh.tris[t as usize].n[i];
        if n == NONE || n > t {
            return (t, i);
        }
        let back = self.layer.mesh.tris[n as usize]
            .n
            .iter()
            .position(|x| *x == t);
        back.map_or((t, i), |j| (n, j))
    }

    /// The cheapest chain of edge points from `s` to `g`: each with the
    /// triangle it was reached through.
    pub(super) fn chain(&self, s: End, g: End) -> Option<Vec<(P, u32)>> {
        Some(self.chain_cost(s, g, f64::MAX)?.1)
    }

    /// The same and what it costs, if that is no more than `cap`.
    pub(super) fn chain_cost(&self, s: End, g: End, cap: f64) -> Option<(f64, Vec<(P, u32)>)> {
        struct Node {
            cost: f64,
            parent: u64,
            via: u32,
            at: P,
            /// Extra cost per metre at `at`.
            extra: f64,
            done: bool,
        }
        const GOAL: u64 = u64::MAX;
        const START: u64 = u64::MAX - 1;
        // An edge point's key: triangle, side (2 bits), number (10 bits).
        let key = |(t, i): (u32, usize)| u64::from(t) << 12 | (i as u64) << 10;

        let layer = self.layer;
        if s.tri == g.tri {
            let cost = dist(s.at, g.at) * self.tri_cost(s.tri);
            return Some((cost, vec![(s.at, s.tri), (g.at, g.tri)]));
        }
        let mut best: HashMap<u64, Node, BuildHasherDefault<IdHasher>> = HashMap::default();
        let mut heap = BinaryHeap::new();
        best.insert(
            START,
            Node {
                cost: 0.0,
                parent: START,
                via: NONE,
                at: s.at,
                extra: layer.point_cost(s.at).0,
                done: false,
            },
        );
        heap.push((Reverse(0u64), START));
        while let Some((_, k)) = heap.pop() {
            let e = best.get_mut(&k)?;
            if e.done {
                continue;
            }
            e.done = true;
            let (cost, via, at, extra) = (e.cost, e.via, e.at, e.extra);
            if k == GOAL {
                let mut out = vec![];
                let mut c = GOAL;
                while c != START {
                    let b = &best[&c];
                    out.push((b.at, b.via));
                    c = b.parent;
                }
                out.push((s.at, s.tri));
                out.reverse();
                return Some((cost, out));
            }
            let sides = if k == START {
                [s.tri, NONE]
            } else {
                let (t, i) = ((k >> 12) as u32, (k >> 10 & 3) as usize);
                [t, layer.mesh.tris[t as usize].n[i]]
            };
            for t in sides {
                if !self.open(t) || (t == via && k != START) {
                    continue;
                }
                let per_m = self.tri_cost(t);
                let mut relax = |key: u64, p: P| {
                    let len = dist(at, p);
                    let known = best.get(&key);
                    let least = cost + len * per_m;
                    if known.is_some_and(|e| e.done || least >= e.cost)
                        || least + dist(p, g.at) > cap
                    {
                        return;
                    }
                    let there = known.map_or_else(|| layer.point_cost(p).0, |e| e.extra);
                    let new =
                        cost + len * (per_m + (extra + there) / 2.0) + layer.fence_cost(at, p);
                    let e = best.entry(key).or_insert(Node {
                        cost: f64::MAX,
                        parent: 0,
                        via: 0,
                        at: p,
                        extra: there,
                        done: false,
                    });
                    if new < e.cost {
                        (e.cost, e.parent, e.via) = (new, k, t);
                        let guess = new + dist(p, g.at) * 0.995;
                        heap.push((Reverse((guess * 1000.0) as u64), key));
                    }
                };
                if t == g.tri {
                    relax(GOAL, g.at);
                }
                for i in 0..3 {
                    if !self.open(layer.mesh.tris[t as usize].n[i]) {
                        continue;
                    }
                    let c = self.edge(t, i);
                    if k != START && k >> 10 == key(c) >> 10 {
                        continue;
                    }
                    let v = layer.mesh.tris[c.0 as usize].v;
                    let (a, b) = (layer.mesh.p(v[c.1]), layer.mesh.p(v[(c.1 + 1) % 3]));
                    let len = dist(a, b);
                    // A gap of a few metres between two dangers.
                    if len < 5.0 && layer.at_edge(a) && layer.at_edge(b) {
                        continue;
                    }
                    let n = (len / EDGE_POINT_M).ceil().clamp(1.0, MAX_EDGE_POINTS) as u64;
                    for j in 0..n {
                        relax(key(c) | j, lerp(a, b, (j as f64 + 0.5) / n as f64));
                    }
                }
            }
        }
        None
    }

    /// Cost of the straight line `a b` starting in triangle `t`, and the
    /// triangle it ends in; `None` when it enters unusable water or costs
    /// more than `cap`.
    pub(super) fn walk(&self, a: P, t: u32, b: P, cap: f64) -> Option<(f64, u32)> {
        let (cost, t) = self.glide(a, t, b, cap)?;
        Some((self.near_things(a, b, cost, cap)?, t))
    }

    /// [`Self::walk`] but for the cost of being near shoals and marks.
    pub(super) fn glide(&self, a: P, t: u32, b: P, cap: f64) -> Option<(f64, u32)> {
        self.glide_by(a, t, b, cap, |t| self.tri_cost(t))
    }

    /// [`Self::glide`] at other prices: `price` per metre in a triangle, never below 1.
    pub(super) fn glide_by(
        &self,
        a: P,
        mut t: u32,
        b: P,
        cap: f64,
        price: impl Fn(u32) -> f64,
    ) -> Option<(f64, u32)> {
        let len = dist(a, b);
        if len < 1e-6 {
            return Some((0.0, t));
        }
        let layer = self.layer;
        let (mut cost, mut done) = (0.0, 0.0);
        let mut from = NONE;
        // The bound only stops a walk that rounding sends in circles.
        for _ in 0..200_000 {
            let per_m = price(t);
            let (i, s) = match layer.mesh.exit(t, from, a, b) {
                Exit::Ends => {
                    cost += per_m * (1.0 - done) * len;
                    break;
                }
                Exit::Lost => return None,
                Exit::Through(i, s) => (i, s),
            };
            let s = s.clamp(done, 1.0);
            cost += per_m * (s - done) * len;
            done = s;
            from = t;
            t = layer.mesh.tris[t as usize].n[i];
            // No metre of the rest costs less than a metre.
            if !self.open(t) || cost + (1.0 - done) * len > cap {
                return None;
            }
        }
        Some((cost, t))
    }

    /// `cost` and what shoals and marks add to it along `a b`.
    pub(super) fn near_things(&self, a: P, b: P, mut cost: f64, cap: f64) -> Option<f64> {
        let (layer, len) = (self.layer, dist(a, b));
        if len < 1e-6 {
            return Some(cost);
        }
        cost += layer.fence_cost(a, b);
        if cost > cap {
            return None;
        }
        // Shoals and marks: short steps near danger, long strides over
        // water that is certainly clear.
        let mut s = 0.0;
        let mut here = layer.point_cost(a);
        while s < len {
            let step = if layer.has_marks(lerp(a, b, s / len)) {
                self.pace
            } else {
                (here.1 / 2.0).clamp(self.pace, 100.0)
            };
            let step = step.min(len - s).max(1e-3);
            // At most a step farther off than here. Not when `here` found
            // nothing: then that is only as far as it looked.
            let next = layer.point_cost_within(lerp(a, b, (s + step) / len), here.1 + step + 0.1);
            cost += step * (here.0 + next.0) / 2.0;
            s += step;
            here = next;
            if cost > cap {
                return None;
            }
        }
        Some(cost)
    }
}

pub(super) fn nearest_on(a: P, b: P, q: P) -> P {
    let (dx, dy) = (b[0] - a[0], b[1] - a[1]);
    let t = ((q[0] - a[0]) * dx + (q[1] - a[1]) * dy) / (dx * dx + dy * dy).max(1e-9);
    lerp(a, b, t.clamp(0.0, 1.0))
}
