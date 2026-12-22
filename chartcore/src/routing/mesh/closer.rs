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
use super::search::nearest_on;
use super::trip::{leaving, Trip};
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
/// A window's new line must save this much, metres.
const WORTH_M: f64 = 10.0;

type Spot = (P, u32);

pub(super) fn look_closer(trip: &Trip, line: Vec<Bend>) -> Vec<Bend> {
    let mut spots: Vec<Spot> = line.iter().map(|b| (b.at, b.tri)).collect();
    // Twice, so that every cut is once in the middle of a window.
    for first in [WINDOW_M, WINDOW_M / 2.0] {
        let windows = cut(trip, &spots, first);
        let better: Vec<Option<Vec<Spot>>> = windows.par_iter().map(|w| closer(trip, w)).collect();
        spots.clear();
        for (old, new) in windows.into_iter().zip(better) {
            // Windows share the point they meet at.
            spots.pop();
            spots.extend(new.unwrap_or(old));
        }
    }
    let new = band::pull_tight(trip.search, spots);
    if band::cost(trip.search, &new) < band::cost(trip.search, &line) {
        new
    } else {
        line
    }
}

/// Windows of `WINDOW_M`, the first of `first` metres. A cut inside a leg
/// adds a point to it.
fn cut(trip: &Trip, line: &[Spot], first: f64) -> Vec<Vec<Spot>> {
    let mut windows = vec![];
    let mut open = vec![line[0]];
    let mut left = first;
    for l in line.windows(2) {
        let ((a, tri), (b, _)) = (l[0], l[1]);
        let len = dist(a, b);
        let mut done = 0.0;
        while len - done > left {
            done += left;
            left = WINDOW_M;
            let at = lerp(a, b, done / len);
            if let Some((_, tri)) = trip.search.glide(a, tri, at, f64::MAX) {
                open.push((at, tri));
                windows.push(std::mem::replace(&mut open, vec![(at, tri)]));
            }
        }
        left -= len - done;
        open.push(l[1]);
    }
    windows.push(open);
    windows
}

/// A cheaper line between the ends of `w`, if there is one close by.
fn closer(trip: &Trip, w: &[Spot]) -> Option<Vec<Spot>> {
    let (mut old, mut metres) = (0.0, 0.0);
    for l in w.windows(2) {
        old += trip.search.walk(l[0].0, l[0].1, l[1].0, f64::MAX)?.0 + trip.search.turn_m();
        metres += dist(l[0].0, l[1].0);
    }
    if old < metres * PLAIN + PLAIN_M {
        return None;
    }
    let mut on = HashSet::new();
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
    let chain = kept.chain(end(from.0, from.1), end(to.0, to.1))?;
    if beside(trip, w, &chain) {
        return None;
    }
    let line = band::pull_tight(trip.search, leaving(&chain).chain([to]).collect());
    let spots = || line.iter().map(|b| (b.at, b.tri)).collect();
    (band::cost(trip.search, &line) + WORTH_M < old).then(spots)
}

/// Does `chain` run the same way as `line`: from each of its points, is the
/// line a short hop away, over nothing dear? Then the band has been there.
fn beside(trip: &Trip, line: &[Spot], chain: &[Spot]) -> bool {
    chain.iter().all(|(p, tri)| {
        let spots = line.windows(2).map(|l| nearest_on(l[0].0, l[1].0, *p));
        let near = spots.min_by(|a, b| dist(*a, *p).total_cmp(&dist(*b, *p)));
        near.is_none_or(|q| {
            let cap = HOP * dist(*p, q) + HOP_M;
            trip.search.walk(*p, *tri, q, cap).is_some()
        })
    })
}
