// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! A second look at a tight line. The network knows a way only by its
//! anchors, so the line may be stuck on the wrong side of something small.
//! Cut it in short windows, search each on the water itself, close by, and
//! keep what is cheaper. Windows are independent, so this uses every core.

use std::collections::HashSet;

use rayon::prelude::*;

use super::band::{self, Bend};
use super::net::end;
use super::search::{nearest_on, Ids};
use super::trip::{leaving, Trip};
use super::weather::By;
use super::{dist, lerp, P};

/// Length of a window, metres.
const WINDOW_M: f64 = 4000.0;
/// A window that costs less than this many times its length, or so little
/// more, holds nothing to improve.
const PLAIN: f64 = 1.1;
const PLAIN_M: f64 = 50.0;
/// The patches a window's own patch are found by looking this often.
const LOOK_M: f64 = 300.0;
/// What a hop between two lines may cost, times its length and a bit, when
/// nothing worth going round lies between them.
const HOP: f64 = 3.0;
const HOP_M: f64 = 20.0;
/// The way through a window may cost this many times the old line before it is
/// pulled tight.
const CROOKED: f64 = 1.1;
/// A window's new line must save this much, metres.
const WORTH_M: f64 = 10.0;

type Spot = (P, u32);

/// A point of the line, and whether it is only there because a window was cut
/// at it.
type Point = (Bend, bool);

/// The legs of a line, by the ids of their bends.
pub(super) fn legs(line: &[Bend]) -> HashSet<(u64, u64)> {
    line.windows(2).map(|l| (l[0].id, l[1].id)).collect()
}

/// `seen`: legs that have been looked at already.
pub(super) fn look_closer(trip: &Trip, line: Vec<Bend>, seen: &HashSet<(u64, u64)>) -> Vec<Bend> {
    let mut points: Vec<Point> = line.iter().map(|b| (b.clone(), false)).collect();
    // Twice, so that every cut is once in the middle of a window.
    for first in [WINDOW_M, WINDOW_M / 2.0] {
        let windows = cut(trip, &points, first, seen);
        let better: Vec<Option<Vec<Bend>>> = windows
            .par_iter()
            .map(|(w, seen)| if *seen { None } else { closer(trip, w) })
            .collect();
        points.clear();
        for ((mut window, _), new) in windows.into_iter().zip(better) {
            if let Some(new) = new {
                let ends = (window[0].0.clone(), window.pop());
                window = new.into_iter().map(|b| (b, false)).collect();
                // The bends at its ends are still the same ones.
                window[0].0 = ends.0;
                window.pop();
                window.extend(ends.1.map(|e| (e.0, false)));
            }
            // Windows share the point they meet at.
            if let Some((_, only_cut)) = points.pop() {
                window[0].1 &= only_cut;
            }
            points.extend(window);
        }
        points.retain(|p| !p.1);
    }
    let new = band::settle(trip.search, points.into_iter().map(|p| p.0).collect(), true);
    if band::cost(trip.search, &new) < band::cost(trip.search, &line) {
        new
    } else {
        line
    }
}

/// Windows of `WINDOW_M`, the first of `first` metres, and whether all of it
/// has been `seen`. A cut inside a leg adds a point to it.
fn cut(
    trip: &Trip,
    line: &[Point],
    first: f64,
    seen: &HashSet<(u64, u64)>,
) -> Vec<(Vec<Point>, bool)> {
    let mut windows = vec![];
    let mut open = (vec![line[0].clone()], true);
    let mut left = first;
    for l in line.windows(2) {
        let (a, tri, b) = (l[0].0.at, l[0].0.tri, l[1].0.at);
        let known = seen.contains(&(l[0].0.id, l[1].0.id));
        let len = dist(a, b);
        let mut done = 0.0;
        while len - done > left {
            done += left;
            left = WINDOW_M;
            let at = lerp(a, b, done / len);
            if let Some((_, tri)) = trip.search.glide(a, tri, at, f64::MAX) {
                let here = (Bend::new((at, tri)), true);
                open.0.push(here.clone());
                open.1 &= known;
                windows.push(std::mem::replace(&mut open, (vec![here], true)));
            }
        }
        left -= len - done;
        open.0.push(l[1].clone());
        open.1 &= known;
    }
    windows.push(open);
    windows
}

/// A cheaper line between the ends of `w`, if there is one close by.
fn closer(trip: &Trip, w: &[Point]) -> Option<Vec<Bend>> {
    let w: Vec<Spot> = w.iter().map(|(b, _)| (b.at, b.tri)).collect();
    let (mut old, mut still, mut metres) = (0.0, 0.0, 0.0);
    for l in w.windows(2) {
        let cost = trip.search.walk_still(l[0].0, l[0].1, l[1].0, f64::MAX)?.0;
        old +=
            cost * trip.search.slowness(l[0].0, l[0].1, l[1].0, By::Either) + trip.search.turn_m();
        still += cost + trip.search.turn_m();
        metres += dist(l[0].0, l[1].0);
    }
    if still < metres * PLAIN + PLAIN_M {
        return None;
    }
    let mut on = Ids::default();
    for l in w.windows(2) {
        let ((a, tri), (b, _)) = (l[0], l[1]);
        let n = (dist(a, b) / LOOK_M).ceil().max(1.0);
        let spots = (0..=n as usize).map(|i| lerp(a, b, i as f64 / n));
        let tris = spots.filter_map(|at| Some(trip.search.glide(a, tri, at, f64::MAX)?.1));
        on.extend(tris.map(|t| trip.net.patch_of[t as usize]));
    }
    let near = trip.around(on);
    let (from, to) = (w[0], w[w.len() - 1]);
    let kept = trip.search.within(&trip.net.patch_of, &near);
    let ends = (end(from.0, from.1), end(to.0, to.1));
    let (_, chain) = kept.chain_cost(ends.0, ends.1, still * CROOKED)?;
    if beside(trip, &w, &chain) {
        return None;
    }
    let line = band::pull_tight(trip.search, leaving(&chain).chain([to]).collect());
    (band::cost(trip.search, &line) + WORTH_M < old).then_some(line)
}

/// Does `chain` run the same way as `line`: from each of its points, is the
/// line a short hop away, over nothing dear? Then the band has been there.
fn beside(trip: &Trip, line: &[Spot], chain: &[Spot]) -> bool {
    chain.iter().all(|(p, tri)| {
        let spots = line.windows(2).map(|l| nearest_on(l[0].0, l[1].0, *p));
        let near = spots.min_by(|a, b| dist(*a, *p).total_cmp(&dist(*b, *p)));
        near.is_none_or(|q| {
            let cap = HOP * dist(*p, q) + HOP_M;
            trip.search.walk_still(*p, *tri, q, cap).is_some()
        })
    })
}
