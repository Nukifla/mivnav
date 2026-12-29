// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! Tacks, gybes and the engine. Until here a line runs straight on where the
//! boat cannot: it is priced as if tacking, or by engine where the sails make
//! too little. Now decide which it is for every leg, and lay the boards, in
//! water that lets it: two if they fit, else each half by itself. What a tack
//! costs makes them few; what starting the engine counts makes its runs long.

use super::band::{self, Bend};
use super::search::Search;
use super::weather::{By, Clock, Side};
use super::{dist, lerp, P};
use rayon::prelude::*;

/// No board is shorter than about this, metres: there the engine is used.
const SHORTEST_M: f64 = 400.0;
/// Longer legs are looked at in halves as well: the wind changes along them.
const LONG_M: f64 = 8000.0;
/// Two boards that cost no more than this times the price of the leg, tack
/// included, need no looking further.
const GOOD: f64 = 1.03;
/// So many legs at most are tried as two boards again when all are laid.
const AGAIN: usize = 6;
/// A round of that must save so many metres for there to be another.
const WORTH_M: f64 = 50.0;
/// A leg this much slower than it could be when the boat gets there is laid
/// anew.
const OFF: f64 = 1.15;
/// Times that is done.
pub(super) const ROUNDS: usize = 3;

/// A point, the triangle the leg from it starts in, and how that is sailed.
type Spot = (P, u32, By);

/// A way to sail a leg.
#[derive(Clone)]
struct Boards {
    cost: f64,
    /// Price of a metre in this water. In narrow water, where every metre is
    /// dear, a tack or a start counts for as much more.
    dear: f64,
    first: Side,
    last: Side,
    /// All points but the last.
    line: Vec<Spot>,
}

/// When the boat is where on `line`.
pub(super) fn times(search: &Search, line: &[Bend]) -> Clock {
    search.times(line.iter().map(|b| (b.at, b.by)))
}

/// `line` as it is sailed, roughly.
fn lay_once(search: &Search, line: &[Bend]) -> Vec<Bend> {
    // The price of a leg not laid yet is close to what it takes when it is.
    let first = times(search, line);
    let timed = &search.timed(&first);
    let ways: Vec<Vec<Boards>> = line
        .par_windows(2)
        .map(|l| boards(timed, (l[0].at, l[0].tri), l[1].at))
        .collect();
    let all = ways
        .into_iter()
        .reduce(|x, y| joined(timed, &x, &y, timed.turn_m()));
    let least = all
        .into_iter()
        .flatten()
        .min_by(|a, b| a.cost.total_cmp(&b.cost));
    let (Some(way), Some(end)) = (least, line.last()) else {
        return line.to_vec();
    };
    let points = way.line.into_iter().chain([(end.at, end.tri, By::Either)]);
    let bends = points.map(|(at, tri, by)| Bend::sailed((at, tri), by));
    in_time(search, bends.collect())
}

/// `line` as it is sailed, gone over at most `rounds` times.
pub(super) fn lay(search: &Search, line: &[Bend], rounds: usize) -> Vec<Bend> {
    let mut out = lay_once(search, line);
    for _ in 0..rounds {
        // From here on by the time this very line takes.
        let clock = times(search, &out);
        let search = &search.timed(&clock);
        let again = |l: Vec<Bend>| band::settle(search, l, true);
        let by_time = |b: &Bend| b.by_time(search.clock(b.at, b.tri));
        let before = price(search, &out);
        let mut new = again(out.iter().map(by_time).collect());
        let less = |l: &[Bend]| fewer(search, l);
        let more = |l: &[Bend]| band::bend_more(search, l, LONG_M / 2.0);
        for change in [&less as &dyn Fn(&[Bend]) -> Option<Vec<Bend>>, &more] {
            let other = change(&new).map(again);
            if let Some(l) = other.filter(|l| price(search, l) < price(search, &new) - 1.0) {
                new = l;
            }
        }
        // What was moved changes when the boat is where. Only what is better
        // by its own time is.
        let known = |b: Bend| {
            let when = search.clock(b.at, b.tri);
            b.priced_at(when)
        };
        let new = in_time(search, new.into_iter().map(known).collect());
        let clock = times(search, &new);
        let after = price(&search.timed(&clock), &new);
        if after < before {
            out = new;
        }
        if after > before - WORTH_M {
            break;
        }
    }
    let clock = times(search, &out);
    let out = one_run(&search.timed(&clock), out);
    let clock = times(search, &out);
    let fresh = out.iter().map(|b| Bend::sailed((b.at, b.tri), b.by));
    band::measured(&search.timed(&clock), fresh.collect())
}

/// Seconds along a line as they count: those under engine, its starts, rough water.
fn hours(search: &Search, line: &[Bend]) -> f64 {
    let leg = |l: &[Bend]| {
        let worth = search.worth(l[0].at, l[0].tri, l[1].at, l[0].by);
        search.seconds(dist(l[0].at, l[1].at) * worth)
    };
    let change = |s: &[Side]| search.seconds(search.change_m(s[0], s[1]));
    line.windows(2).map(leg).sum::<f64>()
        + band::sides(search, line)
            .windows(2)
            .map(change)
            .sum::<f64>()
}

/// Leave the engine on between two runs, where that costs less than starting
/// it once more.
fn one_run(search: &Search, mut line: Vec<Bend>) -> Vec<Bend> {
    let on = |line: &[Bend], i: usize| line[i].by == By::Engine;
    let mut from = 0;
    loop {
        // Legs `i..j` are under sail, with the engine on before and after.
        let legs = line.len() - 1;
        let Some(i) = (from + 1..legs).find(|i| on(&line, i - 1) && !on(&line, *i)) else {
            return line;
        };
        let Some(j) = (i + 1..legs).find(|j| on(&line, *j)) else {
            return line;
        };
        let engine = line[i..=j]
            .iter()
            .map(|b| Bend::sailed((b.at, b.tri), By::Engine));
        let mut new = band::settle(search, engine.collect(), true);
        let sailed = hours(search, &line[i - 1..=j + 1]);
        let mut whole = vec![line[i - 1].clone()];
        whole.append(&mut new);
        whole.push(line[j + 1].clone());
        from = i;
        if hours(search, &whole) < sailed && price(search, &whole) < band::BROKEN {
            from = i - 1 + whole.len() - 3;
            line.splice(i - 1..=j + 1, whole);
        }
    }
}

/// Along the line by the clock: a leg under sail that is no good when the boat
/// gets there is laid anew. Else it would crawl along, get to the next one
/// later still, and so on.
fn in_time(search: &Search, line: Vec<Bend>) -> Vec<Bend> {
    let mut out: Vec<Bend> = vec![];
    let (mut t, mut last) = (0.0, Side::Unknown);
    for l in line.windows(2) {
        let (a, b) = (&l[0], &l[1]);
        let from = vec![
            (a.at, t),
            (b.at, t + search.lasts(a.at, b.at, t, By::Either)),
        ];
        let from = Clock::new(from);
        let search = &search.timed(&from);
        let slow = |by| search.slowness(a.at, a.tri, b.at, by);
        let mut spots = vec![(a.at, a.tri, a.by)];
        let mut as_is = true;
        if a.by != By::Engine && slow(a.by) > slow(By::Either) * OFF {
            let cost = |w: &Boards| w.cost + w.dear * search.change_m(last, w.first);
            let ways = boards(search, (a.at, a.tri), b.at).into_iter();
            if let Some(w) = ways.min_by(|x, y| cost(x).total_cmp(&cost(y))) {
                spots = w.line;
                as_is = false;
            }
        }
        for (i, (at, tri, by)) in spots.iter().enumerate() {
            let to = spots.get(i + 1).map_or(b.at, |s| s.0);
            let side = search.side_at(*at, to, t, *by);
            t += search.tack_s(last, side);
            t += search.lasts(*at, to, t, *by);
            last = side;
            out.push(match as_is {
                true => a.clone(),
                false => Bend::sailed((*at, *tri), *by),
            });
        }
    }
    out.extend(line.last().cloned());
    out
}

/// Boards laid leg by leg do not know of one another: where two in place of
/// several in a row are cheaper, take them.
fn fewer(search: &Search, line: &[Bend]) -> Option<Vec<Bend>> {
    let mut out = line.to_vec();
    let mut legs: Vec<(f64, Side)> = line.windows(2).map(|l| leg(search, l)).collect();
    let mut changed = false;
    let mut i = 0;
    while i + 3 < out.len() {
        let mut best: Option<(f64, usize, Bend, [(f64, Side); 2])> = None;
        let before = i.saturating_sub(1);
        for j in i + 3..out.len().min(i + 1 + AGAIN) {
            if out[i..j].iter().any(|b| b.by != By::Sail) {
                break;
            }
            let (a, b) = (&out[i], &out[j]);
            // With the legs on either side: what they change to counts too.
            let after = (j + 1).min(legs.len());
            let old = in_all(search, &legs[before..after]);
            for c in search.corners(a.at, a.tri, b.at).into_iter().flatten() {
                let by = By::Sail;
                let Some((x, tri)) = search.walk_by(a.at, a.tri, c, old, by) else {
                    continue;
                };
                let Some((y, _)) = search.walk_by(c, tri, b.at, old - x, by) else {
                    continue;
                };
                let turn = search.turn_m();
                let two = [
                    (x + turn, search.side(a.at, a.tri, c, by)),
                    (y + turn, search.side(c, tri, b.at, by)),
                ];
                let new = [&legs[before..i], &two, &legs[j..after]].concat();
                let saves = old - in_all(search, &new);
                if saves > best.as_ref().map_or(1.0, |b| b.0) {
                    best = Some((saves, j, Bend::sailed((c, tri), by), two));
                }
            }
        }
        if let Some((_, j, corner, two)) = best {
            out.splice(i + 1..j, [corner]);
            legs.splice(i..j, two);
            changed = true;
        }
        i += 1;
    }
    changed.then_some(out)
}

/// Price of a leg with its bend, and the side the wind is on.
fn leg(search: &Search, l: &[Bend]) -> (f64, Side) {
    let walk = search.walk_by(l[0].at, l[0].tri, l[1].at, f64::MAX, l[0].by);
    let cost = walk.map_or(band::BROKEN, |w| w.0) + search.turn_m();
    (cost, search.side(l[0].at, l[0].tri, l[1].at, l[0].by))
}

/// Price of legs in a row, tacks and starts of the engine between them included.
fn in_all(search: &Search, legs: &[(f64, Side)]) -> f64 {
    let change = |l: &[(f64, Side)]| search.change_m(l[0].1, l[1].1);
    legs.iter().map(|l| l.0).sum::<f64>() + legs.windows(2).map(change).sum::<f64>()
}

fn price(search: &Search, line: &[Bend]) -> f64 {
    let legs: Vec<(f64, Side)> = line.windows(2).map(|l| leg(search, l)).collect();
    in_all(search, &legs)
}

/// The cheapest ways from `a` to `b` for each side to begin and to end on.
fn boards(search: &Search, a: (P, u32), b: P) -> Vec<Boards> {
    let mut out = vec![];
    let long = dist(a.0, b);
    let Some((still, _)) = search.walk_still(a.0, a.1, b, f64::MAX) else {
        // Not to be walked as it is: it stays, and is found out.
        let line = vec![(a.0, a.1, By::Engine)];
        let (first, last) = (Side::Engine, Side::Engine);
        return vec![Boards {
            cost: band::BROKEN,
            dear: 1.0,
            first,
            last,
            line,
        }];
    };
    let dear = (still / long.max(1.0)).max(1.0);
    for by in [By::Sail, By::Engine] {
        let cost = still * search.slowness(a.0, a.1, b, by);
        let side = search.side(a.0, a.1, b, by);
        keep(
            &mut out,
            Boards {
                cost,
                dear,
                first: side,
                last: side,
                line: vec![(a.0, a.1, by)],
            },
        );
    }
    let corners = search.corners(a.0, a.1, b);
    for c in corners.into_iter().flatten() {
        let two = || {
            let by = By::Sail;
            let (x, tri) = search.walk_by(a.0, a.1, c, f64::MAX, by)?;
            let (y, _) = search.walk_by(c, tri, b, f64::MAX, by)?;
            let (first, last) = (search.side(a.0, a.1, c, by), search.side(c, tri, b, by));
            let cost = x + y + search.turn_m() + dear * search.change_m(first, last);
            Some(Boards {
                cost,
                dear,
                first,
                last,
                line: vec![(a.0, a.1, by), (c, tri, by)],
            })
        };
        two().into_iter().for_each(|w| keep(&mut out, w));
    }
    let ideal = still * search.slowness(a.0, a.1, b, By::Either);
    let ideal = ideal + search.turn_m() + dear * search.change_m(Side::Port, Side::Starboard);
    let good = corners.is_none() || out.iter().any(|w| w.cost <= ideal * GOOD);
    if long < 2.0 * SHORTEST_M || (good && long < LONG_M) {
        return out;
    }
    let mid = lerp(a.0, b, 0.5);
    let Some((_, tri)) = search.glide(a.0, a.1, mid, f64::MAX) else {
        return out;
    };
    let (x, y) = rayon::join(|| boards(search, a, mid), || boards(search, (mid, tri), b));
    joined(search, &x, &y, 0.0)
        .into_iter()
        .for_each(|w| keep(&mut out, w));
    out
}

/// One after the other; `turn` for the bend between, if it is one.
fn joined(search: &Search, x: &[Boards], y: &[Boards], turn: f64) -> Vec<Boards> {
    let mut out: Vec<Boards> = vec![];
    for a in x {
        for b in y {
            let dear = a.dear.min(b.dear);
            let change = dear * search.change_m(a.last, b.first);
            let turn = if change > 0.0 { search.turn_m() } else { turn };
            let cost = a.cost + b.cost + turn + change;
            let better = |w: &Boards| (w.first, w.last) != (a.first, b.last) || cost < w.cost;
            if out.iter().all(better) {
                let line = a.line.iter().chain(&b.line).copied().collect();
                keep(
                    &mut out,
                    Boards {
                        cost,
                        dear: b.dear,
                        first: a.first,
                        last: b.last,
                        line,
                    },
                );
            }
        }
    }
    out
}

fn keep(all: &mut Vec<Boards>, new: Boards) {
    match all
        .iter_mut()
        .find(|w| (w.first, w.last) == (new.first, new.last))
    {
        Some(w) if w.cost <= new.cost => {}
        Some(w) => *w = new,
        None => all.push(new),
    }
}
