// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! The network of ways ([`super::net`]) as one trip sees it: without what is
//! banned, and with the trip's two ends hooked on.

use std::collections::HashMap;

use rayon::prelude::*;

use super::net::{end, Link, Net};
use super::search::{End, Ids, Search};
use super::weather::{By, Weather};
use super::{crosses, dist, NONE, P};

/// The network minus the triangles banned for this trip.
pub(super) struct Trip<'a> {
    pub(super) net: &'a Net,
    pub(super) search: &'a Search<'a>,
    /// Patches holding a banned triangle: not used as such, but
    hurt: Ids,
    /// their neighbours are linked past what is banned in them.
    past: HashMap<u32, Vec<Link>>,
    shut: Vec<[P; 3]>,
}

impl<'a> Trip<'a> {
    pub(super) fn new(search: &'a Search<'a>) -> Trip<'a> {
        let layer = search.layer;
        let net = layer.net();
        let mut trip = Trip {
            net,
            search,
            hurt: Ids::default(),
            past: HashMap::new(),
            shut: search
                .banned
                .iter()
                .map(|t| layer.mesh.corners(*t))
                .collect(),
        };
        if trip.shut.is_empty() {
            return trip;
        }
        let of = |t: &u32| net.patch_of[*t as usize];
        trip.hurt = search
            .banned
            .iter()
            .map(of)
            .filter(|p| *p != NONE)
            .collect();
        // Round every group of hurt patches that touch: link what lies on its
        // rim right through it, pair by pair.
        let mut pairs: Vec<(u32, u32, Ids)> = vec![];
        let mut left = trip.hurt.clone();
        while let Some(&first) = left.iter().min() {
            left.remove(&first);
            let (mut group, mut rim) = (vec![first], Ids::default());
            let mut i = 0;
            while i < group.len() {
                for q in net.touching(layer, group[i]) {
                    if left.remove(&q) {
                        group.push(q);
                    } else if !trip.hurt.contains(&q) {
                        rim.insert(q);
                    }
                }
                i += 1;
            }
            let group: Ids = group.into_iter().collect();
            for &p in &rim {
                let higher = rim.iter().filter(|q| **q > p);
                pairs.extend(higher.map(|&q| (p, q, group.clone())));
            }
        }
        // Patches next to each other whose leg happens to cut a hurt one.
        for &p in &trip.around(trip.hurt.iter().copied()) {
            let cut = |l: &&Link| {
                l.to > p
                    && !trip.hurt.contains(&p)
                    && !trip.hurt.contains(&l.to)
                    && trip.is_shut(p, l.to)
            };
            pairs.extend(
                net.links_of(p)
                    .iter()
                    .filter(cut)
                    .map(|l| (p, l.to, Ids::default())),
            );
        }
        let mut links: Vec<(u32, u32, f32)> = pairs
            .into_par_iter()
            .filter_map(|(p, q, mut only)| {
                only.extend([p, q]);
                let kept = search.within(&net.patch_of, &only);
                let (cost, _) = kept.chain_cost(trip.anchor(p), trip.anchor(q), f64::MAX)?;
                Some((p, q, cost as f32))
            })
            .collect();
        // Sets come in any order; routes must not.
        links.sort_unstable_by(|a, b| (a.0, a.1).cmp(&(b.0, b.1)).then(a.2.total_cmp(&b.2)));
        for (p, q, cost) in links {
            trip.past.entry(p).or_default().push(Link { to: q, cost });
            trip.past.entry(q).or_default().push(Link { to: p, cost });
        }
        trip
    }

    /// The same trip, legs priced by `search`.
    pub(super) fn priced<'b>(self, search: &'b Search<'b>) -> Trip<'b>
    where
        'a: 'b,
    {
        Trip { search, ..self }
    }

    pub(super) fn anchor(&self, p: u32) -> End {
        let (at, tri) = self.net.anchors[p as usize];
        end(at, tri)
    }

    /// Is a link of no use: into a hurt patch, or by a leg through something
    /// banned?
    fn is_shut(&self, p: u32, q: u32) -> bool {
        if self.shut.is_empty() {
            return false;
        }
        if self.hurt.contains(&q) {
            return true;
        }
        let (a, b) = (
            self.net.anchors[p as usize].0,
            self.net.anchors[q as usize].0,
        );
        self.shut
            .iter()
            .any(|v| (0..3).any(|i| crosses(a, b, v[i], v[(i + 1) % 3])))
    }

    /// Some patches and all they are linked to.
    pub(super) fn around(&self, patches: impl IntoIterator<Item = u32>) -> Ids {
        let mut out = Ids::default();
        for p in patches {
            out.insert(p);
            out.extend(self.net.links_of(p).iter().map(|l| l.to));
        }
        out
    }

    /// The anchors one can start from at `e`, and what getting there costs.
    pub(super) fn hooks(&self, e: &End) -> Vec<(u32, f64)> {
        let home = self.net.patch_of[e.tri as usize];
        let near = self.around([home]);
        let mut to_try: Vec<u32> = near.iter().copied().collect();
        to_try.sort_unstable();
        let kept = self.search.within(&self.net.patch_of, &near);
        let mut out = vec![];
        for p in to_try.into_iter().filter(|p| !self.hurt.contains(p)) {
            let to = self.anchor(p);
            let leg = self.search.walk(e.at, e.tri, to.at, f64::MAX).map(|w| w.0);
            // One hook at least, however crooked: home, or all round a home
            // with something banned in it.
            let crooked = p == home || self.hurt.contains(&home);
            let cost = match leg {
                None if crooked => kept.chain_cost(*e, to, f64::MAX).map(|c| c.0),
                leg => leg,
            };
            out.extend(cost.map(|c| (p, c)));
        }
        out
    }

    /// The line along a way: from anchor to anchor, each point with the
    /// triangle the leg leaving it starts in.
    pub(super) fn line(&self, ends: &(End, End), path: &[u32]) -> Option<Vec<(P, u32)>> {
        let mut out = vec![];
        let mut here = ends.0;
        for next in path.iter().map(|p| self.anchor(*p)).chain([ends.1]) {
            if self
                .search
                .walk(here.at, here.tri, next.at, f64::MAX)
                .is_some()
            {
                out.push((here.at, here.tri));
            } else {
                let of = |e: End| self.net.patch_of[e.tri as usize];
                let mut only = self.around([of(here), of(next)]);
                only.extend(&self.hurt);
                let kept = self.search.within(&self.net.patch_of, &only);
                out.extend(leaving(&kept.chain(here, next)?));
            }
            here = next;
        }
        out.push((here.at, here.tri));
        Some(out)
    }
}

/// The points of a chain but its last, each with the triangle the leg leaving
/// it starts in: a chain names the one each point was reached through.
pub(super) fn leaving(chain: &[(P, u32)]) -> impl Iterator<Item = (P, u32)> + use<'_> {
    chain.windows(2).map(|c| (c[0].0, c[1].1))
}

/// The best way, and for every patch where the cheapest way to it from either
/// end leaves that.
pub(super) struct Trunk {
    pub(super) path: Vec<u32>,
    pub(super) on: Ids,
    pub(super) leave: Vec<u32>,
    pub(super) join: Vec<u32>,
}

impl Trunk {
    pub(super) fn new(out: &Tree, back: &Tree, path: Vec<u32>) -> Trunk {
        let on: Ids = path.iter().copied().collect();
        let (leave, join) = rayon::join(|| out.leaves(&on), || back.leaves(&on));
        Trunk {
            path,
            on,
            leave,
            join,
        }
    }
}

/// Costs this close count as the same while a [`Tree`] grows, metres.
const STEP_M: f32 = 100.0;

/// Cheapest cost from one end to every anchor, and through which.
pub(super) struct Tree {
    pub(super) cost: Vec<f32>,
    pub(super) via: Vec<u32>,
    /// The patches it got to: a small part of a big map.
    grown: Vec<u32>,
}

impl Tree {
    /// From one end's `hooks`, over all that ways at most `dearer` times the
    /// best one to the `goal`, hooked on by `goals`, may use.
    pub(super) fn grow(
        trip: &Trip,
        hooks: &[(u32, f64)],
        goal: P,
        goals: &[(u32, f64)],
        dearer: f64,
    ) -> Tree {
        let last: HashMap<u32, f64> = goals.iter().copied().collect();
        let mut enough = f32::INFINITY;
        let (net, n) = (trip.net, trip.net.len());
        let mut t = Tree {
            cost: vec![f32::INFINITY; n],
            via: vec![NONE; n],
            grown: vec![],
        };
        // By cost, in steps: a patch may be looked at again when a cheaper way
        // to it turns up within a step, but there is no order to keep up.
        let mut steps: Vec<Vec<(u32, f32)>> = vec![];
        let put = |steps: &mut Vec<Vec<(u32, f32)>>, p: u32, c: f32| {
            let step = (c / STEP_M) as usize;
            if step >= steps.len() {
                steps.resize_with(step + 64, Vec::new);
            }
            steps[step].push((p, c));
        };
        for &(p, c) in hooks {
            t.grown.push(p);
            t.cost[p as usize] = c as f32;
            put(&mut steps, p, c as f32);
        }
        let mut step = 0;
        while step < steps.len() {
            let Some((p, c)) = steps[step].pop() else {
                step += 1;
                continue;
            };
            if c > t.cost[p as usize] {
                continue;
            }
            if let Some(rest) = last.get(&p) {
                enough = enough.min(((f64::from(c) + rest) * dearer) as f32);
            }
            let mut relax = |l: &Link, through: bool| {
                let there = c + l.cost;
                let too_far = || {
                    enough.is_finite()
                        && there + 0.99 * dist(net.anchors[l.to as usize].0, goal) as f32 > enough
                };
                if there < t.cost[l.to as usize]
                    && (through || !trip.is_shut(p, l.to))
                    && !too_far()
                {
                    if t.cost[l.to as usize].is_infinite() {
                        t.grown.push(l.to);
                    }
                    t.cost[l.to as usize] = there;
                    t.via[l.to as usize] = p;
                    put(&mut steps, l.to, there);
                }
            };
            for l in net.links_of(p) {
                relax(l, false);
            }
            for l in trip.past.get(&p).into_iter().flatten() {
                relax(l, true);
            }
        }
        t
    }

    /// [`Self::grow`] in this weather. From the start (no `out`) every patch is
    /// priced with the wind at the time the boat gets there; those times come
    /// back too, seconds. From the goal, `out` is that first tree with its
    /// times: the wind is the one at the time the boat would be there.
    pub(super) fn sail(
        trip: &Trip,
        weather: &Weather,
        out: Option<(&Tree, &[f32])>,
        hooks: &[(u32, f64)],
        goal: P,
        goals: &[(u32, f64)],
        dearer: f64,
    ) -> (Tree, Vec<f32>) {
        let last: HashMap<u32, f64> = goals.iter().copied().collect();
        let (net, n) = (trip.net, trip.net.len());
        let mut when = vec![-1f32; if out.is_none() { n } else { 0 }];
        let mut enough = f32::INFINITY;
        if let Some((o, _)) = out {
            let whole = hooks.iter().map(|(p, c)| o.cost[*p as usize] + *c as f32);
            enough = whole.fold(enough, f32::min) * dearer as f32;
        }
        let mut t = Tree {
            cost: vec![f32::INFINITY; n],
            via: vec![NONE; n],
            grown: vec![],
        };
        let mut steps: Vec<Vec<(u32, f32)>> = vec![];
        let put = |steps: &mut Vec<Vec<(u32, f32)>>, p: u32, c: f32| {
            let step = (c / STEP_M) as usize;
            if step >= steps.len() {
                steps.resize_with(step + 64, Vec::new);
            }
            steps[step].push((p, c));
        };
        for &(p, c) in hooks {
            t.grown.push(p);
            t.cost[p as usize] = c as f32;
            if out.is_none() {
                when[p as usize] = weather.seconds(c) as f32;
            }
            put(&mut steps, p, c as f32);
        }
        let mut step = 0;
        while step < steps.len() {
            let Some((p, c)) = steps[step].pop() else {
                step += 1;
                continue;
            };
            if c > t.cost[p as usize] {
                continue;
            }
            if let (None, Some(rest)) = (out, last.get(&p)) {
                enough = enough.min(((f64::from(c) + rest) * dearer) as f32);
            }
            let at = net.anchors[p as usize].0;
            let mut relax = |l: &Link, through: bool| {
                let q = l.to as usize;
                // No wind makes a leg cheaper than still air at the best speed.
                let least = c + l.cost;
                if least >= t.cost[q] || (!through && trip.is_shut(p, l.to)) {
                    return;
                }
                let to = net.anchors[q].0;
                let rest = match out {
                    Some((o, _)) => o.cost[q],
                    None => 0.99 * dist(to, goal) as f32,
                };
                if enough.is_finite() && least + rest > enough || rest.is_infinite() {
                    return;
                }
                let (slow, took) = match out {
                    None => weather.slowness(at, to, f64::from(when[p as usize]), By::Either),
                    Some((_, when)) => weather.slowness(to, at, f64::from(when[q]), By::Either),
                };
                let there = c + l.cost * slow as f32;
                if there < t.cost[q] && there + rest <= enough {
                    if t.cost[q].is_infinite() {
                        t.grown.push(l.to);
                    }
                    t.cost[q] = there;
                    t.via[q] = p;
                    if out.is_none() {
                        when[q] = when[p as usize] + took as f32;
                    }
                    put(&mut steps, l.to, there);
                }
            };
            for l in net.links_of(p) {
                relax(l, false);
            }
            for l in trip.past.get(&p).into_iter().flatten() {
                relax(l, true);
            }
        }
        (t, when)
    }

    /// For every patch, the last of `trunk` on the way to it.
    pub(super) fn leaves(&self, trunk: &Ids) -> Vec<u32> {
        const UNKNOWN: u32 = NONE - 1;
        let mut at = vec![NONE; self.via.len()];
        for p in &self.grown {
            at[*p as usize] = UNKNOWN;
        }
        trunk.iter().for_each(|t| at[*t as usize] = *t);
        let mut chain = vec![];
        for &p in &self.grown {
            let mut p = p;
            while p != NONE && at[p as usize] == UNKNOWN {
                chain.push(p);
                p = self.via[p as usize];
            }
            let last = if p == NONE { NONE } else { at[p as usize] };
            chain.drain(..).for_each(|c| at[c as usize] = last);
        }
        at
    }

    /// Stretches where the cheapest ways out (this tree) and the cheapest
    /// ways back run along the same links: the first patch of each, and what
    /// the stretch costs. It belongs to a way nobody would leave for a short
    /// cut, so every way worth knowing has one.
    pub(super) fn plateaus<'a>(&'a self, back: &'a Tree) -> impl Iterator<Item = (u32, f32)> + 'a {
        let shared = |p: u32| {
            let next = back.via[p as usize];
            next != NONE && self.via[next as usize] == p
        };
        let first = move |p: &u32| {
            let before = self.via[*p as usize];
            shared(*p) && (before == NONE || !shared(before))
        };
        self.grown.iter().copied().filter(first).map(move |p| {
            let mut last = p;
            while shared(last) {
                last = back.via[last as usize];
            }
            (p, self.cost[last as usize] - self.cost[p as usize])
        })
    }

    /// To `p` from the last of `trunk` on the way, or from the root.
    pub(super) fn path_from(&self, mut p: u32, trunk: &Ids) -> Vec<u32> {
        let mut out = vec![p];
        while self.via[p as usize] != NONE && !trunk.contains(&p) {
            p = self.via[p as usize];
            out.push(p);
        }
        out.reverse();
        out
    }

    /// From the tree's root to `p`.
    pub(super) fn path(&self, p: u32) -> Vec<u32> {
        self.path_from(p, &Ids::default())
    }

    /// The cheapest way from the root to one of `hooks`.
    pub(super) fn best(&self, hooks: &[(u32, f64)]) -> Option<Vec<u32>> {
        hooks
            .iter()
            .map(|(p, c)| (*p, f64::from(self.cost[*p as usize]) + c))
            .filter(|x| x.1.is_finite())
            .min_by(|x, y| x.1.total_cmp(&y.1))
            .map(|x| self.path(x.0))
    }
}
