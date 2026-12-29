// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! The rubber band: pull a rough but legal line tight, by cost rather than
//! by length. Alternately keeps the cheapest subset of bends and nudges each
//! bend downhill. A leg between two bends that have not moved is priced once,
//! and a bend whose neighbours have not moved since it came to rest is left
//! alone, so all but the first rounds are cheap.

use std::sync::atomic::{AtomicU64, Ordering};

use rayon::prelude::*;

use super::search::Search;
use super::weather::{By, Side};
use super::{dist, lerp, metres_per_unit, P};

/// How many bends ahead a straight leg is tried, and how many that do not pay
/// in a row end that.
const REACH: usize = 40;
const MISSES: usize = 8;
const ROUNDS: usize = 14;
/// For a line that is worked on again later: the last rounds only move bends of
/// long legs a little to and fro, at a price.
const ROUNDS_ROUGH: usize = 4;
/// Times the line's points are halved first, at most.
const THINNINGS: usize = 8;
/// Nudges start at most this far out, or this far when only a neighbour has
/// moved since the last ones.
const STEP_MAX_M: f64 = 1500.0;
const STEP_AGAIN_M: f64 = 100.0;
/// They end below this, for a line that is worked on again later or for good.
const STEP_ROUGH_M: f64 = 40.0;
const STEP_MIN_M: f64 = 12.0;
/// A nudge must save this many metres, and a round of them that many.
const WORTH_M: f64 = 2.0;
const DONE_M: f64 = 10.0;
/// The wind is the same for so many seconds.
const SAME_S: f64 = 300.0;
/// Shortest pace for pricing a nudge roughly.
const PACE_M: f64 = 24.0;
/// Cost of a leg that cannot be walked.
pub(super) const BROKEN: f64 = 1e9;

#[derive(Clone)]
pub(super) struct Bend {
    /// Another one whenever the bend moves; no two bends ever share one.
    pub(super) id: u64,
    pub(super) at: P,
    /// The triangle the leg leaving it starts in.
    pub(super) tri: u32,
    /// How the leg leaving it is sailed.
    pub(super) by: By,
    /// Cost of the leg to the next bend, once the line is tight.
    leg: f64,
    /// Legs already priced: to which id, and its cost or the cap it broke.
    legs: Vec<(u64, Result<f64, f64>)>,
    /// Neighbours' ids when no nudge helped.
    rest: Option<(u64, u64)>,
    /// First step to try next time, metres.
    step: f64,
    /// The shortest step tried when it came to rest.
    least: f64,
    /// When the boat was taken to be here for all this, seconds.
    when: f64,
}

impl Bend {
    pub(super) fn new(spot: (P, u32)) -> Bend {
        Bend::sailed(spot, By::Either)
    }

    pub(super) fn sailed((at, tri): (P, u32), by: By) -> Bend {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        Bend {
            id: NEXT.fetch_add(1, Ordering::Relaxed),
            at,
            tri,
            by,
            leg: 0.0,
            legs: vec![],
            rest: None,
            step: STEP_MAX_M,
            least: f64::MAX,
            when: f64::NAN,
        }
    }

    /// Priced for a boat that is here at `when`.
    pub(super) fn priced_at(self, when: f64) -> Bend {
        Bend { when, ..self }
    }

    /// For a boat that is here at `when`: what is known of it stays, unless
    /// that was for quite another time.
    pub(super) fn by_time(&self, when: f64) -> Bend {
        match (self.when - when).abs() < SAME_S {
            true => self.clone(),
            false => Bend::sailed((self.at, self.tri), self.by),
        }
    }

    /// The leg from here to `b`, unless it costs more than `cap`.
    fn leg(&mut self, search: &Search, b: (u64, P), cap: f64) -> Option<f64> {
        let known = self.legs.iter().position(|l| l.0 == b.0);
        match known.map(|i| self.legs[i].1) {
            Some(Ok(c)) => return (c <= cap).then_some(c),
            Some(Err(broke)) if broke >= cap => return None,
            _ => {}
        }
        let cost = search
            .walk_by(self.at, self.tri, b.1, cap, self.by)
            .map(|x| x.0);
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
    let legs: f64 = line[..line.len() - 1].iter().map(|b| b.leg + turn).sum();
    let change = |s: &[Side]| search.change_m(s[0], s[1]);
    legs + sides(search, line).windows(2).map(change).sum::<f64>()
}

pub(super) fn sides(search: &Search, line: &[Bend]) -> Vec<Side> {
    let side = |l: &[Bend]| search.side(l[0].at, l[0].tri, l[1].at, l[0].by);
    line.windows(2).map(side).collect()
}

/// `rough`: points, each with the triangle the leg leaving it starts in.
pub(super) fn pull_tight(search: &Search, rough: Vec<(P, u32)>) -> Vec<Bend> {
    let mut w: Vec<Bend> = rough.into_iter().map(Bend::new).collect();
    for _ in 0..THINNINGS {
        if !thin(search, &mut w) {
            break;
        }
    }
    settle(search, w, false)
}

/// Tighten a line put together from tight ones: where nothing changed this
/// costs next to nothing. `fine`: to the last metres, for a line that is
/// finished otherwise.
pub(super) fn settle(search: &Search, mut w: Vec<Bend>, fine: bool) -> Vec<Bend> {
    let (least, rounds) = if fine {
        (STEP_MIN_M, ROUNDS)
    } else {
        (STEP_ROUGH_M, ROUNDS_ROUGH)
    };
    for round in 0..rounds {
        let n = w.len();
        cheapest_bends(search, &mut w);
        let mut gained = 0.0f64;
        // Odd and even bends in turn, so no two neighbours move at once.
        for first in [1, 2] {
            let bends: Vec<usize> = (first..w.len().saturating_sub(1)).step_by(2).collect();
            let moves: Vec<_> = bends
                .into_par_iter()
                .map(|i| (i, nudge(search, &w, i, least)))
                .collect();
            for (i, to) in moves {
                let ids = (w[i - 1].id, w[i + 1].id);
                match to {
                    Some((at, tri, gain, step)) => {
                        w[i] = Bend::sailed((at, tri), w[i].by);
                        w[i].step = step;
                        w[i].least = least;
                        w[i].rest = Some(ids);
                        gained = gained.max(gain);
                    }
                    None => {
                        w[i].rest = Some(ids);
                        w[i].step = w[i].step.min(STEP_AGAIN_M);
                        w[i].least = least;
                    }
                }
            }
        }
        if w.len() == n && gained < DONE_M && round > 0 {
            break;
        }
    }
    measured(search, w)
}

/// With the price of every leg.
pub(super) fn measured(search: &Search, mut w: Vec<Bend>) -> Vec<Bend> {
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
    let spots: Vec<(u64, P)> = w.iter().map(|b| (b.id, b.at)).collect();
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
    let spots: Vec<(u64, P)> = w.iter().map(|b| (b.id, b.at)).collect();
    let by: Vec<By> = w.iter().map(|b| b.by).collect();
    // The line as it stands: a longer leg must beat it. A leg that cannot be
    // walked still stands, as a last resort.
    let next: Vec<f64> = w[..n - 1]
        .par_iter_mut()
        .enumerate()
        .map(|(i, b)| b.leg(search, spots[i + 1], f64::MAX).unwrap_or(BROKEN) + turn)
        .collect();
    let legs: Vec<Vec<(usize, f64, Side)>> = w[..n - 1]
        .par_iter_mut()
        .enumerate()
        .map(|(i, b)| {
            let (mut out, mut misses, mut as_is) = (vec![(i + 1, next[i])], 0, next[i]);
            let spare = search.dearest_change_m();
            for j in i + 2..n.min(i + 1 + REACH) {
                // One leg is sailed one way.
                if by[j - 1] != by[i] {
                    break;
                }
                as_is += next[j - 1];
                match b.leg(search, spots[j], (as_is + spare).min(BROKEN) - turn) {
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
            out.into_iter()
                .map(|(j, c)| (j, c, search.side(b.at, b.tri, spots[j].1, b.by)))
                .collect()
        })
        .collect();
    // By the side the wind was on when the boat got there.
    const SIDES: [Side; 4] = [Side::Unknown, Side::Port, Side::Starboard, Side::Engine];
    let mut cost = vec![[f64::MAX; 4]; n];
    let mut parent = vec![[(0, 0); 4]; n];
    cost[0][0] = 0.0;
    for i in 0..n - 1 {
        for &(j, c, side) in &legs[i] {
            let to = SIDES.iter().position(|s| *s == side).unwrap_or(0);
            for from in 0..4 {
                let there = cost[i][from]
                    + c
                    + if i == 0 {
                        0.0
                    } else {
                        search.change_m(SIDES[from], side)
                    };
                if cost[i][from] < f64::MAX && there < cost[j][to] {
                    cost[j][to] = there;
                    parent[j][to] = (i, from);
                }
            }
        }
    }
    let mut keep = vec![false; n];
    let last = (0..4).min_by(|a, b| cost[n - 1][*a].total_cmp(&cost[n - 1][*b]));
    let (mut i, mut side) = (n - 1, last.unwrap_or(0));
    while i != 0 {
        keep[i] = true;
        (i, side) = parent[i][side];
    }
    keep[0] = true;
    let mut k = keep.into_iter();
    w.retain(|_| k.next() == Some(true));
}

/// Bend long legs under sail where the wind turns along them: a new point half
/// way, where moving it saves more than a turn costs. `None`: nowhere.
pub(super) fn bend_more(search: &Search, line: &[Bend], longer_m: f64) -> Option<Vec<Bend>> {
    let halves: Vec<Option<Bend>> = line
        .par_windows(2)
        .map(|l| {
            if l[0].by != By::Sail || dist(l[0].at, l[1].at) < longer_m {
                return None;
            }
            let mid = lerp(l[0].at, l[1].at, 0.5);
            let (_, tri) = search.glide(l[0].at, l[0].tri, mid, f64::MAX)?;
            let three = [
                l[0].clone(),
                Bend::sailed((mid, tri), By::Sail),
                l[1].clone(),
            ];
            let (at, tri, saves, _) = nudge(search, &three, 1, STEP_ROUGH_M)?;
            let side = |a: &Bend, b: P| search.side(a.at, a.tri, b, By::Sail);
            let new = Bend::sailed((at, tri), By::Sail);
            let same = side(&l[0], at) == side(&new, l[1].at);
            (same && saves > search.turn_m()).then_some(new)
        })
        .collect();
    if halves.iter().all(Option::is_none) {
        return None;
    }
    let mut out = vec![];
    for (i, b) in line.iter().enumerate() {
        out.push(b.clone());
        out.extend(halves.get(i).cloned().flatten());
    }
    Some(out)
}

/// The cheapest spot near bend `i`: where, in which triangle, what it saves
/// and how far to look next time. `None` when it is best where it is.
fn nudge(search: &Search, w: &[Bend], i: usize, least: f64) -> Option<(P, u32, f64, f64)> {
    let (a, here, b) = (&w[i - 1], &w[i], &w[i + 1]);
    if here.rest == Some((a.id, b.id)) && here.least <= least {
        return None;
    }
    let cost = |search: &Search, p: P, cap: f64| {
        // No metre costs less than a metre.
        let (long, on) = (dist(a.at, p), dist(p, b.at));
        if long + on > cap {
            return None;
        }
        let slow = search.slowness(a.at, a.tri, p, a.by);
        let (x, t) = search.glide(a.at, a.tri, p, (cap - on) / slow)?;
        let slower = search.slowness(p, t, b.at, here.by);
        let (y, _) = search.glide(p, t, b.at, (cap - x * slow) / slower)?;
        let x = slow * search.near_things(a.at, p, x, (cap - y * slower) / slow)?;
        Some((
            x + slower * search.near_things(p, b.at, y, (cap - x) / slower)?,
            t,
        ))
    };
    let mut p = here.at;
    let (before, mut t) = cost(search, p, f64::MAX)?;
    let mut best = before;
    let reach = dist(a.at, p).min(dist(p, b.at)) / 3.0;
    let mut r = reach.min(here.step).clamp(10.0, STEP_MAX_M);
    let mut far = 0.0f64;
    let mut last = 0u32;
    while r > least {
        let u = r / metres_per_unit(p[1]);
        // A long step need not be priced to the metre to be seen not to pay.
        let quick = search.paced((r / 2.0).clamp(PACE_M, 100.0));
        let step = (0..8).map(|i| (last + i) % 8).find_map(|d| {
            let (s, c) = (f64::from(d) * std::f64::consts::FRAC_PI_4).sin_cos();
            let q = [p[0] + u * c, p[1] + u * s];
            cost(&quick, q, best - WORTH_M)?;
            cost(search, q, best - WORTH_M).map(|(x, t)| (q, x, t, d))
        });
        match step {
            Some((q, x, tri, d)) => {
                last = d;
                (p, best, t) = (q, x, tri);
                far = far.max(r);
            }
            None => r /= 2.0,
        }
    }
    (best < before - WORTH_M).then_some((p, t, before - best, far * 2.0))
}
