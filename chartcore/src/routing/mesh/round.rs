// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! A way that goes round where it was pulled out to. The user takes hold of
//! the line and lets go of it on the far side of a shoal: that says which
//! side to pass, not where to sail. So the way is laid by that spot, with the
//! shoal as good as closed there, and then pulled tight: the spot itself is
//! gone, and what it was pulled round stays rounded.

use std::collections::HashSet;

use super::band;
use super::closer::look_closer;
use super::layer::LayerParams;
use super::net::end;
use super::search::{nearest_on, solve_near, End, Ids, MeshRoute, NoRoute, Reach, Search};
use super::store::OpenMesh;
use super::trip::{leaving, Trip};
use super::ways::Laid;
use super::{dist, lerp, metres_per_unit, P};

/// Where the line was taken hold of, and where it was let go.
#[derive(Clone, Copy, Debug)]
pub struct Pull {
    pub from: P,
    pub to: P,
}

/// How far round the spot a pull has a say, in times its own length, and in
/// metres at least and at most.
const SAY: f64 = 4.0;
const SAY_LEAST_M: f64 = 3000.0;
const SAY_MOST_M: f64 = 20_000.0;
/// So far inside the water that will do the way is laid, metres.
const INSIDE_M: f64 = 30.0;

/// The best way from `from` to `to` by every pull, in this order. The rest is
/// as for [`super::find_ways`].
pub fn go_round(
    mesh: &OpenMesh,
    params: &LayerParams,
    [from, to]: [P; 2],
    reach: Reach,
    avoid: &[P],
    pulls: &[Pull],
) -> Result<Vec<MeshRoute>, NoRoute> {
    solve_near(mesh, params, [from, to], reach, avoid, |search, ends| {
        let way = solve(search, ends, pulls);
        way.map(|l| (l.points(), l.worth)).into_iter().collect()
    })
}

/// One pull on this water.
struct Spot {
    /// Where the way is laid through.
    by: End,
    at: P,
    /// World units.
    say: f64,
}

fn solve(search: &Search, ends: &(End, End), pulls: &[Pull]) -> Option<Laid> {
    let mut shoals = Ids::default();
    let spots: Vec<Spot> = pulls
        .iter()
        .filter_map(|p| spot(search, ends, p, &mut shoals))
        .collect();
    let search = &search.round(&shoals);
    let trip = Trip::new(search);
    let mut rough: Vec<(P, u32)> = vec![];
    let mut here = ends.0;
    for (i, next) in spots.iter().map(|s| s.by).chain([ends.1]).enumerate() {
        let way = Laid::best(search, &(here, next))?;
        let mut way: Vec<(P, u32)> = way.line.iter().map(|b| (b.at, b.tri)).collect();
        // The network does not know the shoals are closed: near them the
        // water itself is searched.
        if let Some(s) = i.checked_sub(1).map(|i| &spots[i]) {
            way = near_spot(&trip, way, s, false)?;
        }
        if let Some(s) = spots.get(i) {
            way = near_spot(&trip, way, s, true)?;
        }
        way.pop();
        rough.extend(way);
        here = next;
    }
    rough.push((ends.1.at, ends.1.tri));
    let line = band::pull_tight(search, rough);
    Laid::of(search, look_closer(&trip, line, &HashSet::new()))
}

/// Where a pull leads the way through, and into `shoals` what it goes round:
/// all water near there shallower than where it was let go, or than what the
/// boat prefers. Let go in the shoal, the way is laid past it, farther out.
fn spot(search: &Search, ends: &(End, End), pull: &Pull, shoals: &mut Ids) -> Option<Spot> {
    let layer = search.layer;
    let mesh = &layer.mesh;
    let at = pull.to;
    let pulled = dist(pull.from, at);
    let say = (pulled * SAY).clamp(SAY_LEAST_M, SAY_MOST_M) / metres_per_unit(at[1]);
    let water = layer.net().water(ends.0.tri);
    let near: Vec<u32> = layer.net().tris_near(at, say);
    let near: Vec<u32> = near
        .into_iter()
        .filter(|t| search.open(*t) && layer.net().water(*t) == water)
        .filter(|t| on_tri(search, *t, at).is_some_and(|q| flat(q, at) <= say))
        .collect();
    let lo = |t: u32| mesh.tris[t as usize].lo;
    let under = near.iter().find(|t| mesh.contains(**t, at)).copied();
    let (least, most) = (layer.params.avoid_dm, layer.params.prefer_dm);
    let limit = under.map_or(least, |t| lo(t).min(most).max(least));

    // No nearer to the old line than the finger was.
    let out = [at[0] - pull.from[0], at[1] - pull.from[1]];
    let beyond = |q: P| (q[0] - at[0]) * out[0] + (q[1] - at[1]) * out[1] >= 0.0;
    let deep = near.iter().filter(|t| lo(**t) >= limit);
    let past = deep
        .filter_map(|t| Some((on_tri(search, *t, at)?, *t)))
        .filter(|(q, _)| *q == at || beyond(*q))
        .min_by(|a, b| flat(a.0, at).total_cmp(&flat(b.0, at)));
    let (q, tri, limit) = match (past, under) {
        (Some((q, t)), _) => (q, t, limit),
        // Shoal all the way: at least nothing shallower than there.
        (None, Some(t)) => (at, t, lo(t)),
        (None, None) => return None,
    };
    shoals.extend(near.iter().filter(|t| lo(**t) < limit));
    Some(Spot {
        by: end(q, tri),
        at,
        say,
    })
}

/// World units, as the crow flies: near one spot they are all alike.
fn flat(a: P, b: P) -> f64 {
    (a[0] - b[0]).hypot(a[1] - b[1])
}

/// The spot in a triangle nearest to `p`, a little inside it.
fn on_tri(search: &Search, t: u32, p: P) -> Option<P> {
    let mesh = &search.layer.mesh;
    if mesh.contains(t, p) {
        return Some(p);
    }
    let v = mesh.corners(t);
    let c = [0, 1].map(|k| (v[0][k] + v[1][k] + v[2][k]) / 3.0);
    let near = (0..3)
        .map(|i| nearest_on(v[i], v[(i + 1) % 3], p))
        .min_by(|a, b| flat(*a, p).total_cmp(&flat(*b, p)))?;
    Some(lerp(near, c, (INSIDE_M / dist(near, c).max(1e-6)).min(1.0)))
}

/// `way` with the stretch near a spot, at its end or its beginning, searched
/// for on the water itself.
fn near_spot(trip: &Trip, way: Vec<(P, u32)>, s: &Spot, at_end: bool) -> Option<Vec<(P, u32)>> {
    let search = trip.search;
    let inside = |p: P| flat(p, s.at) < s.say;
    // The legs, from the spot outwards, until one leads out.
    let n = way.len();
    let order: Vec<usize> = if at_end {
        (0..n - 1).rev().collect()
    } else {
        (0..n - 1).collect()
    };
    let mut cut = None;
    for i in order {
        let far = if at_end { way[i] } else { way[i + 1] };
        if inside(far.0) {
            continue;
        }
        let (a, b) = (way[i], way[i + 1]);
        // On this leg, just inside.
        let (mut lo, mut hi) = if at_end { (1.0, 0.0) } else { (0.0, 1.0) };
        for _ in 0..20 {
            let mid = (lo + hi) / 2.0;
            if inside(lerp(a.0, b.0, mid)) {
                lo = mid;
            } else {
                hi = mid;
            }
        }
        let at = lerp(a.0, b.0, lo);
        let tri = search.glide(a.0, a.1, at, f64::MAX)?.1;
        cut = Some((i, (at, tri)));
        break;
    }
    let home = |t: u32| trip.net.patch_of[t as usize];
    let last = way[n - 1];
    // The last point's own triangle is where the last leg ends.
    let last_tri = search
        .glide(way[n - 2].0, way[n - 2].1, last.0, f64::MAX)?
        .1;
    let (from, to) = match (at_end, cut) {
        (true, Some((_, c))) => (c, (last.0, last_tri)),
        (true, None) => (way[0], (last.0, last_tri)),
        (false, Some((_, c))) => (way[0], c),
        (false, None) => (way[0], (last.0, last_tri)),
    };
    let tris = trip.net.tris_near(s.at, s.say);
    let mut only: Ids = tris.into_iter().map(home).collect();
    only.extend(trip.around([home(from.1), home(to.1)]));
    let kept = search.within(&trip.net.patch_of, &only);
    let chain = kept.chain(end(from.0, from.1), end(to.0, to.1))?;
    let mut new: Vec<(P, u32)> = leaving(&chain).chain([to]).collect();
    Some(match cut {
        Some((i, _)) if at_end => {
            let mut out = way[..=i].to_vec();
            out.append(&mut new);
            out
        }
        Some((i, _)) => {
            new.extend_from_slice(&way[i + 1..]);
            new
        }
        None => new,
    })
}
