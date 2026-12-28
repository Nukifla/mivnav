// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! Planning on the network of ways ([`super::net`]): pick the way there,
//! which side of what, in milliseconds; lay the exact line along it with the
//! rubber band ([`super::band`]); compare exactly where two sides are close
//! in price ([`super::rivals`]); and look closer at the narrow parts
//! ([`super::closer`]). Other ways round come from the same two searches,
//! one from each end.

use std::collections::HashSet;
use std::hash::BuildHasherDefault;
use std::sync::Mutex;

use rayon::prelude::*;

use super::band::{self, Bend};
use super::closer::{legs, look_closer};
use super::layer::{Kind, LayerParams, GENTLE};
use super::rivals::{beat_rivals, branch};
use super::search::{
    nearest_on, solve_near, End, Found, IdHasher, MeshRoute, NoRoute, Reach, Search,
};
use super::store::OpenMesh;
use super::trip::{leaving, Tree, Trip, Trunk};
use super::{dist, length, lerp, metres_per_unit, NONE, P};

/// Another way may cost this many times the best …
const DEARER: f64 = 2.0;
/// … and be worth giving when it is this close to the best, or that close
/// and shorter.
const CLOSE: f64 = 1.1;
const CLOSE_SHORTER: f64 = 1.25;
/// … or this close when it is better at something ([`better_at`]).
const FAIR: f64 = 1.35;
const FAIR_SHORTER: f64 = 1.5;
/// To be better at something a way has at least so many metres less of it,
/// and this part less.
const LESS_M: f64 = 300.0;
const LESS: f64 = 0.25;
/// Shorter: by this part.
const SHORTER: f64 = 0.03;
/// What a metre of water shallower than is preferred counts, where one of
/// water to be avoided counts 1.
const SHALLOWISH: f64 = 0.3;
/// It must run farther from the other than `APART` of the other's length for
/// at least `OWN` of that length, and over `DIVIDED` of that stretch have
/// something in between one cannot sail through.
const OWN: f64 = 0.2;
const APART: f64 = 0.02;
const DIVIDED: f64 = 0.3;
/// To find the other ways worth giving, so many places off the best way are
/// looked at, for at most so many ways, the best of which are laid out.
const LOOKED_AT: usize = 200;
const KNOWN: usize = 12;
const LAID_OUT: usize = 4;
/// So many places between two ways are looked at together.
const LOOKED_AT_ONCE: usize = 8;
/// Ways are compared by about this many points each.
const SPOTS: f64 = 120.0;
/// How far off the network's idea of a way may be: more in a narrow channel.
const ROUGH: f64 = 1.25;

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
/// relaxed need not). Ends move no farther than `reach`. `avoid`: points an
/// earlier answer was refused at; the triangles they lie in are closed.
/// `sketch` is shown the ways as they take shape: roughly, pulled tight,
/// chosen.
#[allow(clippy::too_many_arguments)]
pub fn find_ways(
    mesh: &OpenMesh,
    params: &LayerParams,
    from: P,
    to: P,
    reach: Reach,
    avoid: &[P],
    max: usize,
    sketch: Sketch,
) -> Result<Vec<MeshRoute>, NoRoute> {
    solve_near(mesh, params, [from, to], reach, avoid, |search, ends| {
        solve(search, ends, max, sketch)
    })
}

/// How much of a way runs through what kind of water, metres.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Water {
    pub long: f64,
    pub shallow: f64,
    pub lanes: f64,
    pub caution: f64,
    pub survey: f64,
}

/// What `a` is better at than `b`, the most telling first: `less_shallow`,
/// `less_traffic`, `less_caution`, `better_surveyed`, `shorter`.
pub fn better_at(a: &Water, b: &Water) -> Vec<&'static str> {
    let less = |a: f64, b: f64| b - a >= LESS_M && a <= b * (1.0 - LESS);
    [
        ("less_shallow", less(a.shallow, b.shallow)),
        ("less_traffic", less(a.lanes, b.lanes)),
        ("less_caution", less(a.caution, b.caution)),
        ("better_surveyed", less(a.survey, b.survey)),
        ("shorter", a.long <= b.long * (1.0 - SHORTER)),
    ]
    .into_iter()
    .filter_map(|(what, is)| is.then_some(what))
    .collect()
}

/// Of `ways`, best first, keep the best and up to `max` in all that are close
/// to it. With more than that the shorter ones go first: they say more.
/// `size`: length and worth. `slack`: how rough the worth is. `better`: is a
/// way better than the best at something?
fn keep_useful<T>(
    ways: &mut Vec<T>,
    size: impl Fn(&T) -> (f64, f64),
    better: impl Fn(&T, &T) -> bool,
    slack: f64,
    max: usize,
) {
    if ways.is_empty() {
        return;
    }
    let first = ways.remove(0);
    let (long, best) = size(&first);
    ways.retain(|w| {
        let (l, worth) = size(w);
        let (close, fair) = match l < long {
            true => (CLOSE_SHORTER, FAIR_SHORTER),
            false => (CLOSE, FAIR),
        };
        let within = |times: f64| worth <= best * times * slack;
        within(close) || within(fair) && better(w, &first)
    });
    ways.insert(0, first);
    // Stable: each kind stays best first.
    ways[1..].sort_by_key(|w| size(w).0 >= long);
    ways.truncate(max);
}

/// What ways are compared by, metres. Not how near shoals and marks a way
/// goes: every channel has them on both sides, and that is no reason to go
/// round the country instead.
pub(super) fn worth(search: &Search, line: &[Bend]) -> f64 {
    let price = |t| search.layer.tri_worth(t);
    line.windows(2)
        .filter_map(|l| search.glide_by(l[0].at, l[0].tri, l[1].at, f64::MAX, price))
        .map(|leg| leg.0)
        .sum()
}

fn water(search: &Search, line: &[Bend]) -> Water {
    // A walk's prices start at 1 a metre.
    let metres = |of: &dyn Fn(&Kind) -> f64| -> f64 {
        let price = |t| 1.0 + of(&search.layer.kind(t));
        line.windows(2)
            .filter_map(|l| {
                let walk = search.glide_by(l[0].at, l[0].tri, l[1].at, f64::MAX, price)?;
                Some(walk.0 - dist(l[0].at, l[1].at))
            })
            .sum::<f64>()
            .max(0.0)
    };
    let part = |is: bool| f64::from(u8::from(is));
    Water {
        long: line.windows(2).map(|l| dist(l[0].at, l[1].at)).sum(),
        shallow: metres(&|k| match k.shallow {
            true => 1.0,
            false => SHALLOWISH * part(k.shallowish),
        }),
        lanes: metres(&|k| part(k.lane)),
        caution: metres(&|k| part(k.caution)),
        survey: metres(&|k| part(k.poor_survey)),
    }
}

/// The same as [`worth`] for a way the network prices at `cost`, shoals and marks included.
fn roughly_worth(long: f64, cost: f64) -> f64 {
    long + GENTLE * (cost - long).max(0.0)
}

struct Laid {
    line: Vec<Bend>,
    cost: f64,
    long: f64,
    /// What it is compared with other ways by, metres.
    worth: f64,
    water: Water,
}

impl Laid {
    /// `rough`: points, each with the triangle the leg leaving it starts in.
    fn new(search: &Search, rough: Vec<(P, u32)>) -> Option<Laid> {
        Laid::of(search, band::pull_tight(search, rough))
    }

    fn of(search: &Search, line: Vec<Bend>) -> Option<Laid> {
        let cost = band::cost(search, &line);
        let long: f64 = line.windows(2).map(|l| dist(l[0].at, l[1].at)).sum();
        (cost < band::BROKEN).then(|| Laid {
            worth: worth(search, &line),
            water: water(search, &line),
            line,
            cost,
            long,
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

fn solve(search: &Search, ends: &(End, End), max: usize, sketch: Sketch) -> Vec<Found> {
    let trip = Trip::new(search);
    let board = Board {
        ways: Mutex::new(vec![]),
        max,
        show: sketch,
    };
    let mut found: Vec<Laid> = direct(&trip, ends).into_iter().collect();
    let hooks = (trip.hooks(&ends.0), trip.hooks(&ends.1));
    let (out, back) = rayon::join(
        || Tree::grow(&trip, &hooks.0, ends.1.at, &hooks.1, DEARER),
        || Tree::grow(&trip, &hooks.1, ends.0.at, &hooks.0, DEARER),
    );
    let mut seen = HashSet::new();
    if let Some(path) = out.best(&hooks.1) {
        let rough = |path: &Vec<u32>| -> Vec<P> {
            let anchors = path.iter().map(|p| trip.net.anchors[*p as usize].0);
            let from = [ends.0.at].into_iter();
            from.chain(anchors).chain([ends.1.at]).collect()
        };
        board.put(0, rough(&path));
        let trunk = Trunk::new(&out, &back, path);

        // The best way is finished first: the others share stretches of it,
        // where nothing is left to do then. When a rival round the other side
        // of something big won, both are ways worth giving.
        let best = || {
            let first = Laid::new(search, trip.line(ends, &trunk.path)?)?;

            board.put(0, first.points());
            let better = beat_rivals(&trip, &out, &back, &trunk, &first.line);
            let closer = |l: &Vec<Bend>| look_closer(&trip, l.clone(), &HashSet::new());
            let best = Laid::of(search, closer(better.as_ref().unwrap_or(&first.line)))?;
            board.put(0, best.points());
            Some((best, better.map(|_| first)))
        };
        let rest = || {
            let paths = others(&trip, &out, &back, &trunk);

            board.change(|ways| ways.extend(paths.iter().map(rough)));
            paths
        };
        let (best, paths) = rayon::join(best, rest);
        if let Some((best, first)) = best {
            seen = legs(&best.line);
            let lay = |(i, p): (usize, &Vec<u32>)| {
                let whole = || Laid::new(search, trip.line(ends, p)?);
                let branch = branch(&trip, &best.line, &trunk.path, p);
                let laid = branch.and_then(|l| Laid::of(search, l)).or_else(whole)?;
                board.put(i + 1, laid.points());
                Some(laid)
            };
            found.par_extend(paths.par_iter().enumerate().filter_map(lay));
            found.extend(first);
            found.push(best);
        }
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
    let better = |a: &Laid, b: &Laid| !better_at(&a.water, &b.water).is_empty();
    keep_useful(&mut out, |l| (l.long, l.worth), better, 1.0, max);
    board.change(|ways| *ways = out.iter().map(Laid::points).collect());
    let mut out: Vec<Laid> = out
        .into_par_iter()
        .filter_map(|l| Laid::of(search, look_closer(&trip, l.line, &seen)))
        .collect();
    out.sort_by(|a, b| a.worth.total_cmp(&b.worth));
    let way = |l: &Laid| (l.points(), l.worth, l.water);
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
fn others(trip: &Trip, out: &Tree, back: &Tree, trunk: &Trunk) -> Vec<Vec<u32>> {
    let (path, leave, join) = (&trunk.path[..], &trunk.leave, &trunk.join);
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
        (long, roughly_worth(long, f64::from(cost)))
    };
    let mut known = vec![line(path)];
    let mut ways = vec![(size(&known[0], least), path.to_vec())];
    let points = |way: &[u32]| -> Vec<P> {
        let anchors = way.iter().map(|p| trip.net.anchors[*p as usize].0);
        anchors.collect()
    };
    let mut beaten = Beaten::new(&points(path));
    let mut shares = [0; 2].map(|_| Shares::new(trip.net.len()));
    let mut looked_at = 0;
    for (_, p) in found {
        // Through water a way looked at before runs by.
        if beaten.has(trip.net.anchors[p as usize].0) {
            continue;
        }
        if ways.len() > KNOWN || looked_at > LOOKED_AT {
            break;
        }
        let (off_out, long_out) = shares[0].of(out, p, &beaten, trip);
        let (off_back, long_back) = shares[1].of(back, p, &beaten, trip);
        if (off_out + off_back) / f64::max(long_out + long_back, 1.0) < OWN {
            continue;
        }
        let mut way = out.path(p);
        way.extend(back.path(p).into_iter().rev().skip(1));
        let at = points(&way);
        looked_at += 1;
        beaten.add(&at);
        shares.iter_mut().for_each(Shares::forget);
        let new = line(&way);
        if known.par_iter().all(|k| differs(trip.search, &new, k)) {
            ways.push((size(&new, through(p)), way));
            known.push(new);
        }
    }
    ways.sort_by(|a, b| a.0 .1.total_cmp(&b.0 .1));
    // What it is better at shows once it is laid out.
    keep_useful(&mut ways, |w| w.0, |_, _| true, ROUGH, LAID_OUT + 1);
    ways.retain(|w| w.1 != path);
    ways.into_iter().map(|w| w.1).collect()
}

/// The water near the ways looked at so far, roughly: a quick answer to
/// "that way again?" before [`differs`] looks closely.
type Cells = HashSet<u64, BuildHasherDefault<IdHasher>>;

struct Beaten {
    /// World units: half as far as counts as apart.
    cell: f64,
    cells: Cells,
}

impl Beaten {
    fn new(way: &[P]) -> Beaten {
        let long: f64 = way.windows(2).map(|l| dist(l[0], l[1])).sum();
        let mut new = Beaten {
            cell: (long * APART / 2.0 / metres_per_unit(way[0][1])).max(1.0),
            cells: Cells::default(),
        };
        new.add(way);
        new
    }

    fn cell(&self, p: P) -> [i32; 2] {
        p.map(|v| (v / self.cell).floor() as i32)
    }

    /// Points along `way` no farther apart than a cell, each with the metres
    /// it stands for.
    fn steps<'a>(&'a self, way: &'a [P]) -> impl Iterator<Item = (P, f64)> + 'a {
        way.windows(2).flat_map(|l| {
            let (a, b) = (l[0], l[1]);
            let n = (length(b[0] - a[0], b[1] - a[1]) / self.cell)
                .ceil()
                .max(1.0) as usize;
            let step = dist(a, b) / n as f64;
            (0..n).map(move |i| (lerp(a, b, (i as f64 + 0.5) / n as f64), step))
        })
    }

    fn add(&mut self, way: &[P]) {
        let mut last = [i32::MAX; 2];
        let on: Vec<[i32; 2]> = self.steps(way).map(|s| self.cell(s.0)).collect();
        for c in on {
            if c != last {
                let near = (0..9).map(|i| packed([c[0] + i % 3 - 1, c[1] + i / 3 - 1]));
                self.cells.extend(near);
                last = c;
            }
        }
    }

    fn has(&self, p: P) -> bool {
        self.cells.contains(&packed(self.cell(p)))
    }

    /// Metres from `a` to `b` through other water, and in all.
    fn off(&self, a: P, b: P) -> (f64, f64) {
        let (mut off, mut all) = (0.0, 0.0);
        for (p, m) in self.steps(&[a, b]) {
            all += m;
            off += if self.has(p) { 0.0 } else { m };
        }
        (off, all)
    }
}

/// For patches of a tree, how much of the way to them from its root runs
/// through water no way looked at before does ([`Beaten::off`]). Thousands of
/// ways share most of theirs, so each link is measured once.
struct Shares {
    known: Vec<[f64; 2]>,
    /// In which round each was measured.
    when: Vec<u32>,
    round: u32,
    chain: Vec<u32>,
}

impl Shares {
    fn new(n: usize) -> Shares {
        Shares {
            // All zeros costs nothing until it is used.
            known: vec![[0.0; 2]; n],
            when: vec![0; n],
            round: 1,
            chain: vec![],
        }
    }

    /// Another way has been looked at.
    fn forget(&mut self) {
        self.round += 1;
    }

    fn of(&mut self, tree: &Tree, mut p: u32, beaten: &Beaten, trip: &Trip) -> (f64, f64) {
        while self.when[p as usize] != self.round && tree.via[p as usize] != NONE {
            self.chain.push(p);
            p = tree.via[p as usize];
        }
        let [mut off, mut all] = match self.when[p as usize] == self.round {
            true => self.known[p as usize],
            false => [0.0; 2],
        };
        let at = |p: u32| trip.net.anchors[p as usize].0;
        while let Some(q) = self.chain.pop() {
            let link = beaten.off(at(p), at(q));
            (off, all) = (off + link.0, all + link.1);
            self.known[q as usize] = [off, all];
            self.when[q as usize] = self.round;
            p = q;
        }
        (off, all)
    }
}

fn packed(cell: [i32; 2]) -> u64 {
    u64::from(cell[0] as u32) << 32 | u64::from(cell[1] as u32)
}

/// Points along a line close enough together to compare it by, each with its
/// triangle. `line`: points with the triangle the leg leaving them starts in.
fn spots(search: &Search, line: &[(P, u32)]) -> Vec<(P, u32)> {
    let whole: f64 = line.windows(2).map(|l| dist(l[0].0, l[1].0)).sum();
    let leg = |l: &[(P, u32)]| {
        let ((a, tri), (b, _)) = (l[0], l[1]);
        let n = (dist(a, b) / whole * SPOTS).ceil().max(1.0) as usize;
        let mut here = Some((a, tri));
        (0..n).map_while(move |i| {
            // Past an obstacle (a link need not be straight) there are none.
            let (from, tri) = here?;
            let at = lerp(a, b, i as f64 / n as f64);
            here = search.glide(from, tri, at, f64::MAX).map(|g| (at, g.1));
            here
        })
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
    // Legs of `b` come in bundles, each with a box round it, to skip most.
    const BUNDLE: usize = 12;
    let bundles: Vec<(usize, [P; 2])> = (0..b.len() - 1)
        .step_by(BUNDLE)
        .map(|i| {
            let on = &b[i..b.len().min(i + BUNDLE + 1)];
            let corner = |f: fn(f64, f64) -> f64| {
                let both = |c: P, x: &(P, u32)| [f(c[0], x.0[0]), f(c[1], x.0[1])];
                on.iter().fold(on[0].0, both)
            };
            (i, [corner(f64::min), corner(f64::max)])
        })
        .collect();
    let near: Vec<(f64, f64)> = a
        .iter()
        .map(|&(p, _)| {
            let mut best = (f64::MAX, p, 0);
            for (first, [lo, hi]) in &bundles {
                let off = |k: usize| (lo[k] - p[k]).max(p[k] - hi[k]).max(0.0);
                if off(0).powi(2) + off(1).powi(2) >= best.0 {
                    continue;
                }
                for i in *first..(first + BUNDLE).min(b.len() - 1) {
                    let q = nearest_on(b[i].0, b[i + 1].0, p);
                    let d = square(p, q);
                    if d < best.0 {
                        best = (d, q, i);
                    }
                }
            }
            let (_, q, i) = best;
            (dist(p, q), so_far[i] + dist(b[i].0, q))
        })
        .collect();
    let off = |i: usize| near[i].0 > whole * APART;
    let apart = |i: &usize| off(*i);
    let own: f64 = (1..a.len())
        .filter(apart)
        .map(|i| dist(a[i - 1].0, a[i].0))
        .sum();
    if own < whole * OWN {
        return false;
    }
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
    // Sailed side by side, from where they part to where they meet: is there
    // anything between the two? The places to look, and the metres each says
    // something about.
    let mut places: Vec<(usize, P, f64)> = vec![];
    let mut i = 0;
    while i < a.len() {
        let from = i;
        while i < a.len() && off(i) {
            i += 1;
        }
        let (part, meet) = (near[from.saturating_sub(1)].1, near[i.min(a.len() - 1)].1);
        for k in from.max(1)..i {
            let t = (k + 1 - from) as f64 / (i + 1 - from) as f64;
            let beside = spot(part + (meet - part) * t);
            places.push((k, beside, dist(a[k - 1].0, a[k].0)));
        }
        i += 1;
    }
    // Far apart that is a long way to look: no more than settles it.
    let (mut divided, mut left) = (0.0, places.iter().map(|p| p.2).sum::<f64>());
    for some in places.chunks(LOOKED_AT_ONCE) {
        let between: Vec<bool> = some
            .par_iter()
            .map(|(k, beside, _)| {
                let glide = search.glide(a[*k].0, a[*k].1, *beside, f64::MAX);
                glide.is_none()
            })
            .collect();
        for ((_, _, long), between) in some.iter().zip(between) {
            left -= long;
            divided += if between { *long } else { 0.0 };
        }
        if divided >= own * DIVIDED {
            return true;
        }
        if divided + left < own * DIVIDED * 0.999 {
            return false;
        }
    }
    false
}
