// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! The network prices a way to within a few per cent, so where two ways
//! round something cost nearly the same it may well pick the wrong one. Find
//! every such place along the chosen way, lay the other way round it out
//! exactly, and take it when it is the cheaper after all.

use rayon::prelude::*;

use super::band::{self, Bend};
use super::net::end;
use super::search::{nearest_on, End};
use super::trip::{Tree, Trip, Trunk};
use super::{dist, NONE, P};

/// A rival may look dearer by this much of the stretch it replaces, which is
/// at least so many metres (of cost) long.
const CLOSE: f32 = 0.05;
const LEAST_M: f32 = 1500.0;
/// This much of it must run where no way looked at so far does.
const NEW: f64 = 0.5;
/// So many are laid out at most, of so many looked at.
const LAID_OUT: usize = 8;
const LOOKED_AT: usize = 2000;
/// It must save this much, metres.
const WORTH_M: f64 = 10.0;

/// The better line, if there is one. `line` is the best way laid out; `out`
/// and `back` are the trees from the trip's two ends.
pub(super) fn beat_rivals(
    trip: &Trip,
    out: &Tree,
    back: &Tree,
    trunk: &Trunk,
    line: &[Bend],
) -> Option<Vec<Bend>> {
    let mut won: Vec<Detour> = rivals(trip, out, back, trunk)
        .par_iter()
        .filter_map(|r| detour(trip, line, r).filter(|d| d.saves > WORTH_M))
        .collect();
    if won.is_empty() {
        return None;
    }
    // The best first; one that overlaps a better one has to stand back.
    won.sort_by(|a, b| b.saves.total_cmp(&a.saves));
    let mut taken: Vec<Detour> = vec![];
    for d in won {
        if taken.iter().all(|t| d.to <= t.from || t.to <= d.from) {
            taken.push(d);
        }
    }
    taken.sort_by(|a, b| a.from.0.cmp(&b.from.0).then(a.from.1.total_cmp(&b.from.1)));
    let new = joined(trip, line, taken);
    (band::cost(trip.search, &new) < band::cost(trip.search, line)).then_some(new)
}

/// `line` by way of `detours`, which come in order and apart.
fn joined(trip: &Trip, line: &[Bend], detours: Vec<Detour>) -> Vec<Bend> {
    let mut new: Vec<Bend> = vec![];
    let mut next = 0;
    for d in detours {
        new.extend_from_slice(&line[next..=d.from.0]);
        new.extend(d.line);
        next = d.to.0 + 1;
    }
    new.extend_from_slice(&line[next..]);
    band::settle(trip.search, new, false)
}

/// The line along `way`, an other way than `path`, whose tight line is `line`:
/// only where they differ is there anything to do.
pub(super) fn branch(trip: &Trip, line: &[Bend], path: &[u32], way: &[u32]) -> Option<Vec<Bend>> {
    let same = |x: &mut dyn Iterator<Item = (&u32, &u32)>| x.take_while(|(a, b)| a == b).count();
    let before = same(&mut path.iter().zip(way));
    let after = same(&mut path.iter().rev().zip(way.iter().rev()));
    let to = (way.len() + 1 - after.max(1)).max(before);
    let rival = Rival {
        way: way[before.saturating_sub(1)..to].to_vec(),
        from_start: before == 0,
        to_end: after == 0,
    };
    Some(joined(trip, line, vec![detour(trip, line, &rival)?]))
}

/// Another way round part of the chosen one, from the anchor where it leaves
/// that to the one where it is back.
struct Rival {
    way: Vec<u32>,
    /// It shares no anchor with it at this end: it is another way from the
    /// trip's very start, or to its very end.
    from_start: bool,
    to_end: bool,
}

fn rivals(trip: &Trip, out: &Tree, back: &Tree, trunk: &Trunk) -> Vec<Rival> {
    let (path, leave, join) = (&trunk.path, &trunk.leave, &trunk.join);
    let least = out.cost[path[0] as usize] + back.cost[path[0] as usize];
    let at = |t: &Tree, p: u32| if p == NONE { 0.0 } else { t.cost[p as usize] };
    let mut found: Vec<(f32, u32)> = out
        .plateaus(back)
        .filter_map(|(p, along)| {
            let whole = out.cost[p as usize] + back.cost[p as usize];
            let own = whole - at(out, leave[p as usize]) - at(back, join[p as usize]);
            let dearer = whole - least;
            (own >= LEAST_M && dearer <= own * CLOSE).then_some((dearer - 0.05 * along, p))
        })
        .collect();
    found.sort_by(|a, b| a.0.total_cmp(&b.0).then(a.1.cmp(&b.1)));
    let mut seen = trip.around(path.iter().copied());
    let mut rivals = vec![];
    for (_, p) in found.into_iter().take(LOOKED_AT) {
        if rivals.len() == LAID_OUT {
            break;
        }
        let mut way = out.path_from(p, &trunk.on);
        let mut rest = back.path_from(p, &trunk.on);
        rest.pop();
        way.extend(rest.into_iter().rev());
        let new = way.iter().filter(|p| !seen.contains(p)).count();
        if new as f64 >= way.len() as f64 * NEW {
            seen.extend(trip.around(way.iter().copied()));
            rivals.push(Rival {
                way,
                from_start: leave[p as usize] == NONE,
                to_end: join[p as usize] == NONE,
            });
        }
    }
    rivals
}

/// A cheaper stretch: it leaves the line on leg `from.0` and joins it again
/// on leg `to.0`, each `.1` of the leg along.
struct Detour {
    from: (usize, f64),
    to: (usize, f64),
    line: Vec<Bend>,
    saves: f64,
}

fn detour(trip: &Trip, line: &[Bend], rival: &Rival) -> Option<Detour> {
    // Where the line passes an anchor: the leg, how far along it, the spot.
    let passes = |p: u32, legs: std::ops::Range<usize>| {
        let q = trip.anchor(p).at;
        let on = |i: usize| (i, nearest_on(line[i].at, line[i + 1].at, q));
        let far = |x: &(usize, P)| dist(x.1, q);
        let (i, spot) = legs.map(on).min_by(|a, b| far(a).total_cmp(&far(b)))?;
        let leg = dist(line[i].at, line[i + 1].at).max(1e-6);
        let (_, tri) = trip.search.glide(line[i].at, line[i].tri, spot, f64::MAX)?;
        Some(((i, dist(line[i].at, spot) / leg), end(spot, tri)))
    };
    let legs = line.len() - 1;
    let way = &rival.way;
    let (from, a) = if rival.from_start {
        ((0, 0.0), end(line[0].at, line[0].tri))
    } else {
        passes(*way.first()?, 0..legs)?
    };
    let (to, b) = if rival.to_end {
        ((legs - 1, 1.0), end(line[legs].at, line[legs].tri))
    } else {
        passes(*way.last()?, from.0..legs)?
    };
    if to <= from {
        return None;
    }
    let price =
        |a: &End, b: P| Some(trip.search.walk(a.at, a.tri, b, f64::MAX)?.0 + trip.search.turn_m());
    let (mut old, mut here) = (0.0, a);
    for bend in &line[from.0 + 1..=to.0] {
        old += price(&here, bend.at)?;
        here = end(bend.at, bend.tri);
    }
    old += price(&here, b.at)?;
    let line = band::pull_tight(trip.search, trip.line(&(a, b), way)?);
    let saves = old - band::cost(trip.search, &line);
    Some(Detour {
        from,
        to,
        line,
        saves,
    })
}
