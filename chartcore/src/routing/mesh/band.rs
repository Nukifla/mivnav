// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! The rubber band: pull a rough but legal line tight, by cost rather than
//! by length. Alternately keeps the cheapest subset of bends and nudges each
//! bend downhill. A leg between two bends that have not moved is priced once,
//! and a bend whose neighbours have not moved since it came to rest is left
//! alone, so all but the first rounds are cheap.

use rayon::prelude::*;

use super::search::Search;
use super::{dist, metres_per_unit, P};

/// How many bends ahead a straight leg is tried, and how many that do not pay
/// in a row end that.
const REACH: usize = 40;
const MISSES: usize = 8;
const ROUNDS: usize = 14;
/// Times the line's points are halved first, at most.
const THINNINGS: usize = 2;
/// Nudges start at most this far out and end below `STEP_MIN_M`.
const STEP_MAX_M: f64 = 1500.0;
const STEP_MIN_M: f64 = 4.0;
/// A nudge must save this many metres.
const WORTH_M: f64 = 0.3;
/// Cost of a leg that cannot be walked.
pub(super) const BROKEN: f64 = 1e9;

pub(super) struct Bend {
    /// Changes whenever the bend moves.
    id: u32,
    pub(super) at: P,
    /// The triangle the leg leaving it starts in.
    pub(super) tri: u32,
    /// Cost of the leg to the next bend, once the line is tight.
    leg: f64,
    /// Legs already priced: to which id, and its cost or the cap it broke.
    legs: Vec<(u32, Result<f64, f64>)>,
    /// Neighbours' ids when no nudge helped.
    rest: Option<(u32, u32)>,
    /// First step to try next time, metres.
    step: f64,
}

impl Bend {
    fn new(id: u32, at: P, tri: u32) -> Bend {
        Bend {
            id,
            at,
            tri,
            leg: 0.0,
            legs: vec![],
            rest: None,
            step: STEP_MAX_M,
        }
    }

    /// The leg from here to `b`, unless it costs more than `cap`.
    fn leg(&mut self, search: &Search, b: (u32, P), cap: f64) -> Option<f64> {
        let known = self.legs.iter().position(|l| l.0 == b.0);
        match known.map(|i| self.legs[i].1) {
            Some(Ok(c)) => return (c <= cap).then_some(c),
            Some(Err(broke)) if broke >= cap => return None,
            _ => {}
        }
        let cost = search.walk(self.at, self.tri, b.1, cap).map(|x| x.0);
        let entry = (b.0, cost.ok_or(cap));
        match known {
            Some(i) => self.legs[i] = entry,
            None => self.legs.push(entry),
        }
        cost
    }
}

/// What a tight line costs, waypoints included. A leg that cannot be walked
/// (so not a route) counts as [`BROKEN`].
pub(super) fn cost(search: &Search, line: &[Bend]) -> f64 {
    let turn = search.turn_m();
    line[..line.len() - 1].iter().map(|b| b.leg + turn).sum()
}

/// `rough`: points, each with the triangle the leg LEAVING it starts in.
pub(super) fn pull_tight(search: &Search, rough: Vec<(P, u32)>) -> Vec<Bend> {
    let mut next_id = rough.len() as u32;
    let mut w: Vec<Bend> = (0..)
        .zip(rough)
        .map(|(i, (at, tri))| Bend::new(i, at, tri))
        .collect();
    for _ in 0..THINNINGS {
        if !thin(search, &mut w) {
            break;
        }
    }
    for round in 0..ROUNDS {
        let n = w.len();
        cheapest_bends(search, &mut w);
        let mut gained = 0.0f64;
        // Odd and even bends in turn, so no two neighbours move at once.
        for first in [1, 2] {
            let bends: Vec<usize> = (first..w.len().saturating_sub(1)).step_by(2).collect();
            let moves: Vec<_> = bends
                .into_par_iter()
                .map(|i| (i, nudge(search, &w, i)))
                .collect();
            for (i, to) in moves {
                let ids = (w[i - 1].id, w[i + 1].id);
                match to {
                    Some((at, tri, gain, step)) => {
                        w[i] = Bend::new(next_id, at, tri);
                        w[i].step = step;
                        w[i].rest = Some(ids);
                        next_id += 1;
                        gained = gained.max(gain);
                    }
                    None => w[i].rest = Some(ids),
                }
            }
        }
        if w.len() == n && gained < 2.0 && round > 0 {
            break;
        }
    }
    for i in 1..w.len() {
        let to = (w[i].id, w[i].at);
        w[i - 1].leg = w[i - 1].leg(search, to, f64::MAX).unwrap_or(BROKEN);
    }
    w
}

/// Drop every second bend the line is no dearer without. Lines come with far
/// more points than bends, and [`cheapest_bends`] tries every point with
/// `REACH` others. `false` when little was dropped.
fn thin(search: &Search, w: &mut Vec<Bend>) -> bool {
    let (n, turn) = (w.len(), search.turn_m());
    let spots: Vec<(u32, P)> = w.iter().map(|b| (b.id, b.at)).collect();
    let legs: Vec<f64> = w[..n - 1]
        .par_iter_mut()
        .enumerate()
        .map(|(i, b)| b.leg(search, spots[i + 1], f64::MAX).unwrap_or(BROKEN))
        .collect();
    let drop_next: Vec<bool> = w
        .par_iter_mut()
        .enumerate()
        .map(|(i, b)| {
            i % 2 == 0 && i + 2 < n && {
                let as_is = legs[i] + legs[i + 1] + turn;
                b.leg(search, spots[i + 2], as_is.min(BROKEN)).is_some()
            }
        })
        .collect();
    let mut i = 0;
    w.retain(|_| {
        i += 1;
        i < 2 || !drop_next[i - 2]
    });
    w.len() * 5 < n * 4
}

fn cheapest_bends(search: &Search, w: &mut Vec<Bend>) {
    let (n, turn) = (w.len(), search.turn_m());
    let spots: Vec<(u32, P)> = w.iter().map(|b| (b.id, b.at)).collect();
    // The line as it stands: a longer leg must beat it. A leg that cannot be
    // walked still stands, as a last resort.
    let next: Vec<f64> = w[..n - 1]
        .par_iter_mut()
        .enumerate()
        .map(|(i, b)| b.leg(search, spots[i + 1], f64::MAX).unwrap_or(BROKEN) + turn)
        .collect();
    let legs: Vec<Vec<(usize, f64)>> = w[..n - 1]
        .par_iter_mut()
        .enumerate()
        .map(|(i, b)| {
            let (mut out, mut misses, mut as_is) = (vec![(i + 1, next[i])], 0, next[i]);
            for j in i + 2..n.min(i + 1 + REACH) {
                as_is += next[j - 1];
                match b.leg(search, spots[j], as_is.min(BROKEN) - turn) {
                    Some(c) => {
                        out.push((j, c + turn));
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
    let mut keep = vec![false; n];
    let mut i = n - 1;
    while i != 0 {
        keep[i] = true;
        i = parent[i];
    }
    keep[0] = true;
    let mut k = keep.into_iter();
    w.retain(|_| k.next() == Some(true));
}

/// The cheapest spot near bend `i`: where, in which triangle, what it saves
/// and how far to look next time. `None` when it is best where it is.
fn nudge(search: &Search, w: &[Bend], i: usize) -> Option<(P, u32, f64, f64)> {
    let (a, here, b) = (&w[i - 1], &w[i], &w[i + 1]);
    if here.rest == Some((a.id, b.id)) {
        return None;
    }
    let cost = |p: P, cap: f64| {
        let (x, t) = search.walk(a.at, a.tri, p, cap)?;
        let (y, _) = search.walk(p, t, b.at, cap - x)?;
        Some((x + y, t))
    };
    let mut p = here.at;
    let (before, mut t) = cost(p, f64::MAX)?;
    let mut best = before;
    let reach = dist(a.at, p).min(dist(p, b.at)) / 3.0;
    let mut r = reach.min(here.step).clamp(10.0, STEP_MAX_M);
    let mut far = 0.0f64;
    while r > STEP_MIN_M {
        let u = r / metres_per_unit(p[1]);
        let step = (0..8).find_map(|d| {
            let (s, c) = (f64::from(d) * std::f64::consts::FRAC_PI_4).sin_cos();
            let q = [p[0] + u * c, p[1] + u * s];
            cost(q, best - WORTH_M).map(|(x, t)| (q, x, t))
        });
        match step {
            Some((q, x, tri)) => {
                (p, best, t) = (q, x, tri);
                far = far.max(r);
            }
            None => r /= 2.0,
        }
    }
    (best < before - WORTH_M).then_some((p, t, before - best, far * 2.0))
}
