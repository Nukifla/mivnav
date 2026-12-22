// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! Finding a route: A* over points on triangle edges, then the rubber band.

use std::cmp::Reverse;
use std::collections::{BinaryHeap, HashMap, HashSet};
use std::hash::{BuildHasherDefault, Hasher};

use rayon::prelude::*;

use super::layer::{Layer, LayerParams};
use super::store::OpenMesh;
use super::{cross, dist, lerp, metres_per_unit, NONE, P};

/// The heuristic is scaled up by this: a third of the time, for a chain at
/// most this much dearer than the best — which the band then pulls tight.
const GREED: f64 = 1.5;
/// Edge points are at most this far apart, up to [`MAX_EDGE_POINTS`].
const EDGE_POINT_M: f64 = 120.0;
const MAX_EDGE_POINTS: f64 = 5.0;
/// Every extra waypoint must earn this many metres.
const TURN_M: f64 = 15.0;
/// How many chain points ahead a straight leg is tried, and how many
/// failures in a row end that.
const REACH: usize = 40;
const MISSES: usize = 8;
const BAND_ROUNDS: usize = 14;

/// A route in world units. Not yet checked against the charts.
#[derive(Clone, Debug)]
pub struct MeshRoute {
    pub points: Vec<P>,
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
struct IdHasher(u64);

impl Hasher for IdHasher {
    fn finish(&self) -> u64 {
        self.0
    }
    fn write(&mut self, bytes: &[u8]) {
        for b in bytes {
            self.write_u64(self.0 ^ u64::from(*b));
        }
    }
    fn write_u64(&mut self, v: u64) {
        let x = (v ^ (v >> 32)).wrapping_mul(0x9E37_79B9_7F4A_7C15);
        self.0 = x ^ (x >> 29);
    }
}

/// Find a route from `from` to `to`. `params.relaxed` is ignored: strict
/// first, relaxed when strict finds nothing (or would move an end where
/// relaxed need not). Ends move at most `snap_m`. `avoid`: points an earlier
/// answer was refused at; the triangles they lie in are closed.
pub fn find_route(
    mesh: &OpenMesh,
    params: &LayerParams,
    from: P,
    to: P,
    snap_m: f64,
    avoid: &[P],
) -> Result<MeshRoute, NoRoute> {
    let strict = mesh.layer(&LayerParams {
        relaxed: false,
        ..*params
    });
    let mut banned = HashSet::new();
    if !avoid.is_empty() {
        let locator = strict.locator_for(avoid);
        banned.extend(avoid.iter().filter_map(|p| locator.find(&strict, *p)));
    }
    let relaxed = || {
        mesh.layer(&LayerParams {
            relaxed: true,
            ..*params
        })
    };

    let search = Search::new(&strict, &banned);
    let ends = search.ends(from, to, snap_m);
    let moved = |e: &(End, End)| e.0.moved_m + e.1.moved_m;
    if let Some(e) = &ends {
        let better = moved(e) > 0.0 && {
            let loose = relaxed();
            Search::new(&loose, &banned)
                .ends(from, to, snap_m)
                .is_some_and(|l| moved(&l) + 20.0 < moved(e))
        };
        if !better {
            if let Some(points) = search.route(e) {
                return Ok(done(points, false, e));
            }
        }
    }
    let loose = relaxed();
    let search = Search::new(&loose, &banned);
    let e = search.ends(from, to, snap_m).ok_or(NoRoute::NotConnected)?;
    let points = search.route(&e).ok_or(NoRoute::Blocked)?;
    Ok(done(points, true, &e))
}

fn done(points: Vec<P>, relaxed: bool, ends: &(End, End)) -> MeshRoute {
    MeshRoute {
        points,
        relaxed,
        start_moved_m: ends.0.moved_m,
        end_moved_m: ends.1.moved_m,
    }
}

/// A route's end: a point, its triangle, and how far it was moved.
#[derive(Clone, Copy)]
struct End {
    tri: u32,
    at: P,
    moved_m: f64,
}

/// A layer minus the triangles banned for this trip.
struct Search<'a> {
    layer: &'a Layer,
    banned: &'a HashSet<u32>,
}

impl<'a> Search<'a> {
    fn new(layer: &'a Layer, banned: &'a HashSet<u32>) -> Search<'a> {
        Search { layer, banned }
    }

    fn open(&self, t: u32) -> bool {
        t != NONE
            && self.layer.open[t as usize] != 0
            && (self.banned.is_empty() || !self.banned.contains(&t))
    }

    fn route(&self, ends: &(End, End)) -> Option<Vec<P>> {
        Some(self.pull_tight(self.chain(ends.0, ends.1)?))
    }

    /// The nearest usable spot to `q` in every separate stretch of water
    /// within `max` metres.
    fn spots(&self, q: P, max: f64) -> Vec<End> {
        let mesh = &self.layer.mesh;
        let max_units = (max + 1.0) / metres_per_unit(q[1]);
        let found: Vec<End> = (0..mesh.tris.len() as u32)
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
                if mesh.contains(t, q) {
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
                (moved_m < max).then_some(End {
                    tri: t,
                    at,
                    moved_m,
                })
            })
            .collect();
        let mut best: HashMap<u32, End> = HashMap::new();
        for e in found {
            let b = best
                .entry(self.layer.component[e.tri as usize])
                .or_insert(e);
            if (e.moved_m, e.tri) < (b.moved_m, b.tri) {
                *b = e;
            }
        }
        let mut out: Vec<End> = best.into_values().collect();
        out.sort_by_key(|e| e.tri);
        out
    }

    /// Both ends in the same connected water, moved as little as possible.
    fn ends(&self, from: P, to: P, max: f64) -> Option<(End, End)> {
        let component = |e: &End| self.layer.component[e.tri as usize];
        let b = self.spots(to, max);
        self.spots(from, max)
            .into_iter()
            .filter_map(|x| Some((x, *b.iter().find(|y| component(y) == component(&x))?)))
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
    fn chain(&self, s: End, g: End) -> Option<Vec<(P, u32)>> {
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
            return Some(vec![(s.at, s.tri), (g.at, g.tri)]);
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
                return Some(out);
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
                let per_m = layer.tri_cost(t);
                let mut relax = |key: u64, p: P| {
                    let len = dist(at, p);
                    let known = best.get(&key);
                    if known.is_some_and(|e| e.done || cost + len * per_m >= e.cost) {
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
                        let guess = new + dist(p, g.at) * 0.995 * GREED;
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
    fn walk(&self, a: P, mut t: u32, b: P, cap: f64) -> Option<(f64, u32)> {
        let len = dist(a, b);
        if len < 1e-6 {
            return Some((0.0, t));
        }
        let layer = self.layer;
        let (mut cost, mut done) = (0.0, 0.0);
        let mut from = NONE;
        // The bound only stops a walk that rounding sends in circles.
        for _ in 0..200_000 {
            let tr = &layer.mesh.tris[t as usize];
            let v = layer.mesh.corners(t);
            let (mut outside, mut exit) = (false, None::<(usize, f64)>);
            for i in 0..3 {
                let (u, w) = (v[i], v[(i + 1) % 3]);
                let edge = (w[0] - u[0]).hypot(w[1] - u[1]);
                if cross(u, w, b) >= -0.01 * edge {
                    continue;
                }
                outside = true;
                let back = tr.n[i] == from && from != NONE;
                if back || cross(a, b, u) > 0.0 || cross(a, b, w) < 0.0 {
                    continue;
                }
                let s = cross(u, w, a) / (cross(u, w, a) - cross(u, w, b));
                if exit.is_none_or(|(_, x)| s > x) {
                    exit = Some((i, s));
                }
            }
            let per_m = layer.tri_cost(t);
            if !outside {
                cost += per_m * (1.0 - done) * len;
                break;
            }
            let (i, s) = exit?;
            let s = s.clamp(done, 1.0);
            cost += per_m * (s - done) * len;
            done = s;
            from = t;
            t = tr.n[i];
            if !self.open(t) || cost > cap {
                return None;
            }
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
                12.0
            } else {
                (here.1 / 2.0).clamp(12.0, 100.0)
            };
            let step = step.min(len - s).max(1e-3);
            let next = layer.point_cost(lerp(a, b, (s + step) / len));
            cost += step * (here.0 + next.0) / 2.0;
            s += step;
            here = next;
            if cost > cap {
                return None;
            }
        }
        Some((cost, t))
    }

    /// The rubber band, by cost: keep the cheapest subset of bends, nudge
    /// each bend downhill, repeat until nothing moves.
    fn pull_tight(&self, chain: Vec<(P, u32)>) -> Vec<P> {
        // Each point with the triangle the leg leaving it starts in.
        let mut w: Vec<(P, u32)> = (0..chain.len())
            .map(|i| (chain[i].0, chain[(i + 1).min(chain.len() - 1)].1))
            .collect();
        for round in 0..BAND_ROUNDS {
            let n = w.len();
            w = self.cheapest_bends(&w);
            let mut gained = 0.0f64;
            // Odd and even bends in turn, so no two neighbours move at once.
            for first in [1, 2] {
                let bends: Vec<usize> = (first..w.len().saturating_sub(1)).step_by(2).collect();
                let moves: Vec<_> = bends
                    .into_par_iter()
                    .filter_map(|i| self.nudge(&w, i))
                    .collect();
                for (i, to, gain) in moves {
                    w[i] = to;
                    gained = gained.max(gain);
                }
            }
            if w.len() == n && gained < 2.0 && round > 0 {
                break;
            }
        }
        w.into_iter().map(|x| x.0).collect()
    }

    fn cheapest_bends(&self, w: &[(P, u32)]) -> Vec<(P, u32)> {
        let n = w.len();
        let legs: Vec<Vec<(usize, f64)>> = (0..n)
            .into_par_iter()
            .map(|i| {
                let (mut out, mut misses, mut along) = (vec![], 0, 0.0);
                for j in i + 1..n.min(i + 1 + REACH) {
                    along += dist(w[j - 1].0, w[j].0);
                    match self.walk(w[i].0, w[i].1, w[j].0, along * 40.0 + 5000.0) {
                        Some((c, _)) => {
                            out.push((j, c + TURN_M));
                            misses = 0;
                        }
                        None => {
                            misses += 1;
                            if misses > MISSES {
                                break;
                            }
                        }
                    }
                }
                // The chain itself always stands, as a last resort.
                if out.first().is_none_or(|l| l.0 != i + 1) {
                    out.push((i + 1, 1e9));
                }
                out
            })
            .collect();
        let mut cost = vec![f64::MAX; n];
        let mut parent = vec![0; n];
        cost[0] = 0.0;
        for i in 0..n - 1 {
            for &(j, c) in &legs[i] {
                if cost[i] + c < cost[j] {
                    cost[j] = cost[i] + c;
                    parent[j] = i;
                }
            }
        }
        let mut keep = vec![n - 1];
        while keep[keep.len() - 1] != 0 {
            keep.push(parent[keep[keep.len() - 1]]);
        }
        keep.into_iter().rev().map(|i| w[i]).collect()
    }

    /// Move bend `i` to the cheapest spot near it: where to, and what that
    /// saves. `None` when it is best where it is.
    fn nudge(&self, w: &[(P, u32)], i: usize) -> Option<(usize, (P, u32), f64)> {
        let ((a, start), (b, _)) = (w[i - 1], w[i + 1]);
        let cost = |p: P, cap: f64| {
            let (x, t) = self.walk(a, start, p, cap)?;
            let (y, _) = self.walk(p, t, b, cap - x)?;
            Some((x + y, t))
        };
        let mut p = w[i].0;
        let (before, mut t) = cost(p, f64::MAX)?;
        let mut best = before;
        let mut r = (dist(a, p).min(dist(p, b)) / 3.0).clamp(10.0, 1500.0);
        while r > 4.0 {
            let u = r / metres_per_unit(p[1]);
            let step = (0..8).find_map(|d| {
                let (s, c) = (f64::from(d) * std::f64::consts::FRAC_PI_4).sin_cos();
                let q = [p[0] + u * c, p[1] + u * s];
                cost(q, best - 0.3).map(|(x, t)| (q, x, t))
            });
            match step {
                Some((q, x, tri)) => (p, best, t) = (q, x, tri),
                None => r /= 2.0,
            }
        }
        (best < before - 0.3).then_some((i, (p, t), before - best))
    }
}

fn nearest_on(a: P, b: P, q: P) -> P {
    let (dx, dy) = (b[0] - a[0], b[1] - a[1]);
    let t = ((q[0] - a[0]) * dx + (q[1] - a[1]) * dy) / (dx * dx + dy * dy).max(1e-9);
    lerp(a, b, t.clamp(0.0, 1.0))
}
