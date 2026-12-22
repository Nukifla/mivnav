// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! Planning on the network of ways ([`super::net`]): pick the way there,
//! which side of what, in milliseconds; lay the exact line along it with the
//! rubber band ([`super::band`]); compare exactly where two sides are close
//! in price ([`super::rivals`]); and look closer at the narrow parts
//! ([`super::closer`]). Other ways round come from the same two searches,
//! one from each end.

use std::collections::HashSet;
use std::sync::Mutex;

use rayon::prelude::*;

use super::band::{self, Bend};
use super::closer::look_closer;
use super::layer::{Layer, LayerParams};
use super::rivals::beat_rivals;
use super::search::{nearest_on, strict_first, End, MeshRoute, NoRoute, Search};
use super::store::OpenMesh;
use super::trip::{leaving, Tree, Trip};
use super::{dist, lerp, metres_per_unit, NONE, P};

/// Another way may cost this many times the best …
const DEARER: f64 = 2.0;
/// … and be worth giving when it is this close to the best, or that close
/// and shorter.
const CLOSE: f64 = 1.1;
const CLOSE_SHORTER: f64 = 1.25;
/// It must run farther from the other than `APART` of the other's length for
/// at least `OWN` of that length, and over `DIVIDED` of that stretch have
/// something in between one cannot sail through.
const OWN: f64 = 0.2;
const APART: f64 = 0.02;
const DIVIDED: f64 = 0.3;
/// What pleasant water is worth when choosing between ways that differ in
/// kind: this much of what it is worth to the line itself. At full price a
/// shallow fjord sent boats 193 nm round the top of a country instead of
/// 75 nm through it.
const GENTLE: f64 = 0.5;
/// To find the other ways worth giving, so many places off the best way are
/// looked at, for at most so many ways, the best of which are laid out.
const LOOKED_AT: usize = 200;
const KNOWN: usize = 12;
const LAID_OUT: usize = 4;
/// How far off the network's idea of a way may be.
const ROUGH: f64 = 1.1;

/// Shown the ways while none is finished, the likely best first.
pub type Sketch<'a> = &'a (dyn Fn(Vec<Vec<P>>) + Sync);

/// What [`Sketch`] is shown: every way as far as it has got.
struct Board<'a> {
    ways: Mutex<Vec<Vec<P>>>,
    max: usize,
    show: Sketch<'a>,
}

impl Board<'_> {
    /// Changes and showings stay in step: one at a time.
    fn change(&self, change: impl FnOnce(&mut Vec<Vec<P>>)) {
        let mut ways = self.ways.lock().unwrap_or_else(|p| p.into_inner());
        change(&mut ways);
        ways.truncate(self.max);
        (self.show)(ways.clone());
    }

    /// Way `i` is known (better) now.
    fn put(&self, i: usize, way: Vec<P>) {
        if i < self.max {
            self.change(|ways| match ways.get_mut(i) {
                Some(w) => *w = way,
                None => ways.push(way),
            });
        }
    }
}

/// Up to `max` ways from `from` to `to` that differ in kind, not in detail:
/// the best first, `Ok` never empty. `params.relaxed` is ignored: strict
/// first, relaxed when strict finds nothing (or would move an end where
/// relaxed need not). Ends move at most `snap_m`. `avoid`: points an earlier
/// answer was refused at; the triangles they lie in are closed. `sketch` is
/// shown the ways as they take shape: roughly, pulled tight, chosen.
#[allow(clippy::too_many_arguments)]
pub fn find_ways(
    mesh: &OpenMesh,
    params: &LayerParams,
    from: P,
    to: P,
    snap_m: f64,
    avoid: &[P],
    max: usize,
    sketch: Sketch,
) -> Result<Vec<MeshRoute>, NoRoute> {
    let banned = |layer: &Layer| {
        let at = |p: &P| {
            let mut near = layer.net().tris_near(*p, 0.0).into_iter();
            near.find(|t| layer.mesh.contains(*t, *p))
        };
        avoid.iter().filter_map(at).collect()
    };
    strict_first(mesh, params, from, to, snap_m, banned, |search, ends| {
        solve(search, ends, max, sketch)
    })
}

/// Of `ways`, best first, keep the best and up to `max` in all that are close
/// to it. With more than that the shorter ones go first: they say more.
/// `size`: length and worth. `slack`: how rough the worth is.
fn keep_useful<T>(ways: &mut Vec<T>, size: impl Fn(&T) -> (f64, f64), slack: f64, max: usize) {
    let Some((long, best)) = ways.first().map(&size) else {
        return;
    };
    ways.retain(|w| {
        let (l, worth) = size(w);
        let close = if l < long { CLOSE_SHORTER } else { CLOSE };
        worth <= best * close * slack
    });
    // Stable: each kind stays best first.
    ways[1..].sort_by_key(|w| size(w).0 >= long);
    ways.truncate(max);
}

fn worth(long: f64, cost: f64) -> f64 {
    long + GENTLE * (cost - long)
}

struct Laid {
    line: Vec<Bend>,
    cost: f64,
    long: f64,
    /// What it is compared with other ways by, metres.
    worth: f64,
}

impl Laid {
    /// `rough`: points, each with the triangle the leg leaving it starts in.
    fn new(search: &Search, rough: Vec<(P, u32)>) -> Option<Laid> {
        Laid::of(search, band::pull_tight(search, rough))
    }

    fn of(search: &Search, line: Vec<Bend>) -> Option<Laid> {
        let cost = band::cost(search, &line);
        let long: f64 = line.windows(2).map(|l| dist(l[0].at, l[1].at)).sum();
        (cost < band::BROKEN).then_some(Laid {
            line,
            cost,
            long,
            worth: worth(long, cost),
        })
    }

    fn points(&self) -> Vec<P> {
        self.line.iter().map(|b| b.at).collect()
    }

    fn spots(&self, search: &Search) -> Vec<(P, u32)> {
        let line: Vec<(P, u32)> = self.line.iter().map(|b| (b.at, b.tri)).collect();
        spots(search, &line)
    }
}

fn solve(search: &Search, ends: &(End, End), max: usize, sketch: Sketch) -> Vec<(Vec<P>, f64)> {
    let trip = Trip::new(search);
    let board = Board {
        ways: Mutex::new(vec![]),
        max,
        show: sketch,
    };
    let mut found: Vec<Laid> = direct(&trip, ends).into_iter().collect();
    let hooks = (trip.hooks(&ends.0), trip.hooks(&ends.1));
    let (out, back) = rayon::join(
        || Tree::grow(&trip, &hooks.0),
        || Tree::grow(&trip, &hooks.1),
    );
    if let Some(path) = out.best(&hooks.1) {
        let rough = |path: &Vec<u32>| -> Vec<P> {
            let anchors = path.iter().map(|p| trip.net.anchors[*p as usize].0);
            let from = [ends.0.at].into_iter();
            from.chain(anchors).chain([ends.1.at]).collect()
        };
        board.put(0, rough(&path));
        let lay = |p: &Vec<u32>| Laid::new(search, trip.line(ends, p)?);
        // The way itself, and what became of it: when a rival round the
        // other side of something big won, both are ways worth giving.
        let best = || {
            let first = lay(&path)?;
            board.put(0, first.points());
            let better = beat_rivals(&trip, &out, &back, &path, &first.line);
            Some([Some(first), better.and_then(|l| Laid::of(search, l))])
        };
        let rest = || {
            let paths = others(&trip, &out, &back, &path);
            board.change(|ways| ways.extend(paths.iter().map(rough)));
            let lay = |(i, p)| {
                let laid = lay(p)?;
                board.put(i + 1, laid.points());
                Some(laid)
            };
            let ways = paths.par_iter().enumerate();
            ways.filter_map(lay).collect::<Vec<Laid>>()
        };
        let (best, rest) = rayon::join(best, rest);
        found.extend(best.into_iter().flatten().flatten());
        found.extend(rest);
    }
    found.sort_by(|a, b| a.cost.total_cmp(&b.cost));

    // Laid out, two ways may turn out to be the same, or not worth it.
    let limit = found.first().map_or(0.0, |f| f.cost * DEARER);
    let mut out: Vec<(Laid, Vec<(P, u32)>)> = vec![];
    for f in found.into_iter().filter(|f| f.cost <= limit) {
        let line = f.spots(search);
        if out.iter().all(|o| differs(search, &line, &o.1)) {
            out.push((f, line));
        }
    }
    let mut out: Vec<Laid> = out.into_iter().map(|o| o.0).collect();
    out.sort_by(|a, b| a.worth.total_cmp(&b.worth));
    keep_useful(&mut out, |l| (l.long, l.worth), 1.0, max);
    board.change(|ways| *ways = out.iter().map(Laid::points).collect());
    let mut out: Vec<Laid> = out
        .into_par_iter()
        .filter_map(|l| Laid::of(search, look_closer(&trip, l.line)))
        .collect();
    out.sort_by(|a, b| a.worth.total_cmp(&b.worth));
    let way = |l: &Laid| (l.points(), l.worth);
    out.iter().map(way).collect()
}

/// Ends too close together for the network to say much: look at the water.
fn direct(trip: &Trip, ends: &(End, End)) -> Option<Laid> {
    let homes = [ends.0, ends.1].map(|e| trip.net.patch_of[e.tri as usize]);
    if !trip.around([homes[0]]).contains(&homes[1]) {
        return None;
    }
    let near = trip.around(homes);
    let kept = trip.search.within(&trip.net.patch_of, &near);
    let chain = kept.chain(ends.0, ends.1)?;
    let last = (ends.1.at, ends.1.tri);
    Laid::new(trip.search, leaving(&chain).chain([last]).collect())
}

/// Ways between the same ends that differ from the best, `path`, and from one
/// another, as anchors.
fn others(trip: &Trip, out: &Tree, back: &Tree, path: &[u32]) -> Vec<Vec<u32>> {
    let trunk: HashSet<u32> = path.iter().copied().collect();
    let (leave, join) = (out.leaves(&trunk), back.leaves(&trunk));
    let at = |t: &Tree, p: u32| if p == NONE { 0.0 } else { t.cost[p as usize] };
    let through = |p: u32| out.cost[p as usize] + back.cost[p as usize];
    let least = through(path[0]);
    let mut found: Vec<(f32, u32)> = out
        .plateaus(back)
        .filter_map(|(p, along)| {
            let own = through(p) - at(out, leave[p as usize]) - at(back, join[p as usize]);
            let fits = through(p) <= least * DEARER as f32 && own >= least * OWN as f32;
            // Cheap ways first, and of two alike the one more itself.
            fits.then_some((through(p) - 0.5 * along, p))
        })
        .collect();
    found.sort_by(|a, b| a.0.total_cmp(&b.0).then(a.1.cmp(&b.1)));
    let line = |way: &[u32]| -> Vec<(P, u32)> {
        let anchors = way.iter().map(|p| trip.net.anchors[*p as usize]);
        spots(trip.search, &anchors.collect::<Vec<_>>())
    };
    let size = |line: &[(P, u32)], cost: f32| {
        let long = line.windows(2).map(|l| dist(l[0].0, l[1].0)).sum();
        (long, worth(long, f64::from(cost)))
    };
    let mut known = vec![line(path)];
    let mut ways = vec![(size(&known[0], least), path.to_vec())];
    let points = |way: &[u32]| -> Vec<P> {
        let anchors = way.iter().map(|p| trip.net.anchors[*p as usize].0);
        anchors.collect()
    };
    let mut beaten = Beaten::new(&points(path));
    let mut looked_at = 0;
    for (_, p) in found {
        // Through water a way looked at before runs by.
        if beaten.has(trip.net.anchors[p as usize].0) {
            continue;
        }
        if ways.len() > KNOWN || looked_at > LOOKED_AT {
            break;
        }
        let mut way = out.path(p);
        way.extend(back.path(p).into_iter().rev().skip(1));
        let at = points(&way);
        if beaten.share_off(&at) < OWN {
            continue;
        }
        looked_at += 1;
        beaten.add(&at);
        let new = line(&way);
        if known.iter().all(|k| differs(trip.search, &new, k)) {
            ways.push((size(&new, through(p)), way));
            known.push(new);
        }
    }
    ways.sort_by(|a, b| a.0 .1.total_cmp(&b.0 .1));
    keep_useful(&mut ways, |w| w.0, ROUGH, LAID_OUT + 1);
    ways.retain(|w| w.1 != path);
    ways.into_iter().map(|w| w.1).collect()
}

/// The water near the ways looked at so far, roughly: a quick answer to
/// "that way again?" before [`differs`] looks closely.
struct Beaten {
    /// World units: half as far as counts as apart.
    cell: f64,
    cells: HashSet<(i64, i64)>,
}

impl Beaten {
    fn new(way: &[P]) -> Beaten {
        let long: f64 = way.windows(2).map(|l| dist(l[0], l[1])).sum();
        let mut new = Beaten {
            cell: (long * APART / 2.0 / metres_per_unit(way[0][1])).max(1.0),
            cells: HashSet::new(),
        };
        new.add(way);
        new
    }

    fn cell(&self, p: P) -> (i64, i64) {
        let k = |v: f64| (v / self.cell).floor() as i64;
        (k(p[0]), k(p[1]))
    }

    /// Points along `way` no farther apart than a cell, each with the metres
    /// it stands for.
    fn steps<'a>(&'a self, way: &'a [P]) -> impl Iterator<Item = (P, f64)> + 'a {
        way.windows(2).flat_map(|l| {
            let (a, b) = (l[0], l[1]);
            let n = ((b[0] - a[0]).hypot(b[1] - a[1]) / self.cell)
                .ceil()
                .max(1.0) as usize;
            let step = dist(a, b) / n as f64;
            (0..n).map(move |i| (lerp(a, b, (i as f64 + 0.5) / n as f64), step))
        })
    }

    fn add(&mut self, way: &[P]) {
        let on: HashSet<(i64, i64)> = self.steps(way).map(|s| self.cell(s.0)).collect();
        for (x, y) in on {
            for (dx, dy) in (-1..=1).flat_map(|dx| (-1..=1).map(move |dy| (dx, dy))) {
                self.cells.insert((x + dx, y + dy));
            }
        }
    }

    fn has(&self, p: P) -> bool {
        self.cells.contains(&self.cell(p))
    }

    /// The part of `way` that runs through other water.
    fn share_off(&self, way: &[P]) -> f64 {
        let (mut off, mut all) = (0.0, 0.0);
        for (p, m) in self.steps(way) {
            all += m;
            off += if self.has(p) { 0.0 } else { m };
        }
        off / f64::max(all, 1.0)
    }
}

/// Points along a line close enough together to compare it by, each with its
/// triangle. `line`: points with the triangle the leg leaving them starts in.
fn spots(search: &Search, line: &[(P, u32)]) -> Vec<(P, u32)> {
    let whole: f64 = line.windows(2).map(|l| dist(l[0].0, l[1].0)).sum();
    let leg = |l: &[(P, u32)]| {
        let ((a, tri), (b, _)) = (l[0], l[1]);
        let n = (dist(a, b) / whole * 200.0).ceil().max(1.0) as usize;
        // Past an obstacle (a link need not be straight) there are none.
        let spot = move |i| {
            let at = lerp(a, b, i as f64 / n as f64);
            Some((at, search.glide(a, tri, at, f64::MAX)?.1))
        };
        (0..n).filter_map(spot).collect::<Vec<_>>()
    };
    line.windows(2)
        .flat_map(leg)
        .chain(line.last().copied())
        .collect()
}

/// Is `a` another way than `b`, not the same one with a wiggle?
fn differs(search: &Search, a: &[(P, u32)], b: &[(P, u32)]) -> bool {
    // How far along `b` each of its points is.
    let mut so_far = vec![0.0];
    for l in b.windows(2) {
        so_far.push(so_far[so_far.len() - 1] + dist(l[0].0, l[1].0));
    }
    let whole = so_far[so_far.len() - 1];
    let square = |p: P, q: P| (p[0] - q[0]).powi(2) + (p[1] - q[1]).powi(2);
    // For each point of `a` the nearest of `b`: how far off, how far along.
    let near: Vec<(f64, f64)> = a
        .iter()
        .map(|&(p, _)| {
            let on = b.windows(2).enumerate().map(|(i, l)| {
                let q = nearest_on(l[0].0, l[1].0, p);
                (square(p, q), q, i)
            });
            let nearest = on.min_by(|x, y| x.0.total_cmp(&y.0));
            nearest.map_or((0.0, 0.0), |(_, q, i)| {
                (dist(p, q), so_far[i] + dist(b[i].0, q))
            })
        })
        .collect();
    let spot = |along: f64| {
        let i = so_far
            .partition_point(|s| *s <= along)
            .clamp(1, b.len() - 1);
        let leg = (so_far[i] - so_far[i - 1]).max(1e-6);
        lerp(
            b[i - 1].0,
            b[i].0,
            ((along - so_far[i - 1]) / leg).clamp(0.0, 1.0),
        )
    };
    let (mut own, mut divided) = (0.0, 0.0);
    let mut i = 0;
    while i < a.len() {
        let from = i;
        while i < a.len() && near[i].0 > whole * APART {
            i += 1;
        }
        // Sailed side by side, from where they part to where they meet: is
        // there anything between the two?
        let (part, meet) = (near[from.saturating_sub(1)].1, near[i.min(a.len() - 1)].1);
        for k in from.max(1)..i {
            let step = dist(a[k - 1].0, a[k].0);
            own += step;
            let t = (k + 1 - from) as f64 / (i + 1 - from) as f64;
            let beside = spot(part + (meet - part) * t);
            if search.glide(a[k].0, a[k].1, beside, f64::MAX).is_none() {
                divided += step;
            }
        }
        i += 1;
    }
    own >= whole * OWN && divided >= own * DIVIDED
}
