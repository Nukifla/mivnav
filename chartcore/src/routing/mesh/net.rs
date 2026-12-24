// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! The ways through one boat's water, as a network small enough to search
//! in milliseconds.
//!
//! The open triangles are grouped into connected *patches*: small ones where
//! something is in the way (shore, a mark, a change of cost), ever larger
//! ones the emptier the water. Each patch gets one *anchor*, the pleasantest
//! spot in it, and neighbouring anchors are linked by a leg that was really
//! walked and priced. Patches are connected and touch exactly where the
//! water does, so however coarse they are, no passage is ever lost: that is
//! what a plain zoomed-out map cannot promise.

use std::sync::atomic::{AtomicBool, Ordering::Relaxed};

use rayon::prelude::*;

use super::layer::{Layer, CELL};
use super::search::{End, Ids, Search};
use super::squares::on_line;
use super::{dist, NONE, P};

/// The smallest patch fills one of the layer's grid cells ([`CELL`]), the
/// largest a square `1 << MAX_LEVEL` of them wide.
const MAX_LEVEL: u32 = 4;
/// The largest where only the cost changes: `1 << CALM_LEVEL` wide.
const CALM_LEVEL: u32 = 1;
/// Pace links are priced at, metres.
const PACE_M: f64 = 40.0;
/// Where neighbouring anchors are this far apart, straight legs reach over
/// `WIDE_RINGS` patches, else over one.
const WIDE_M: f64 = 1500.0;
const WIDE_RINGS: usize = 3;
/// A straight leg is worth having when the way by neighbours is longer by
/// this, and costs at least that much more.
const BENT: f64 = 1.02;
const WORTH: f64 = 0.99;
/// A straight leg to a neighbour that costs this many times what clear water
/// would is compared with a chain through the two patches.
const DEAR: f64 = 3.0;
/// An opening narrower than this between two dangers is no passage.
pub(super) const GAP_M: f64 = 5.0;

/// A link's far end and price.
#[derive(Clone, Copy, Debug)]
pub(super) struct Link {
    pub to: u32,
    pub cost: f32,
}

pub struct Net {
    /// Per triangle its patch, [`NONE`] when closed.
    pub(super) patch_of: Vec<u32>,
    /// Triangles by patch: `tris[first[p]..first[p + 1]]`.
    pub(super) first: Vec<u32>,
    pub(super) tris: Vec<u32>,
    /// Per patch the box its triangles lie in.
    boxes: Vec<[P; 2]>,
    pub(super) anchors: Vec<(P, u32)>,
    pub(super) links: Links,
    /// Per patch the water it is part of: with the same number there is a way
    /// from one to the other.
    water: Vec<u32>,
}

/// Links by patch, both ways: `all[from[p]..from[p + 1]]`.
pub(super) struct Links {
    pub(super) from: Vec<u32>,
    pub(super) all: Vec<Link>,
}

/// Two patches and what the link between them costs.
pub(super) type Pair = (u32, u32, f32);

impl Links {
    /// Between `n` patches, from a list that names every link once.
    pub(super) fn new(n: usize, pairs: Vec<Pair>) -> Links {
        let mut from = vec![0u32; n + 1];
        for (p, q, _) in &pairs {
            from[*p as usize + 1] += 1;
            from[*q as usize + 1] += 1;
        }
        for p in 0..n {
            from[p + 1] += from[p];
        }
        let mut next = from.clone();
        let blank = Link { to: 0, cost: 0.0 };
        let mut all = vec![blank; from[n] as usize];
        let mut put = |p: u32, l: Link| {
            all[next[p as usize] as usize] = l;
            next[p as usize] += 1;
        };
        for (p, q, cost) in pairs {
            put(p, Link { to: q, cost });
            put(q, Link { to: p, cost });
        }
        // The same whatever order they came in.
        let mut rest = &mut all[..];
        let mut rows = Vec::with_capacity(n);
        for w in from.windows(2) {
            let (row, after) = rest.split_at_mut((w[1] - w[0]) as usize);
            rows.push(row);
            rest = after;
        }
        rows.into_par_iter()
            .for_each(|r| r.sort_unstable_by_key(|l| l.to));
        Links { from, all }
    }

    fn of(&self, p: u32) -> &[Link] {
        &self.all[self.from[p as usize] as usize..self.from[p as usize + 1] as usize]
    }

    /// Patches that reach each other get the same number.
    fn waters(&self) -> Vec<u32> {
        let mut of = vec![NONE; self.from.len() - 1];
        let mut stack = vec![];
        for p in 0..of.len() as u32 {
            if of[p as usize] == NONE {
                of[p as usize] = p;
                stack.push(p);
            }
            while let Some(q) = stack.pop() {
                for l in self.of(q) {
                    if of[l.to as usize] == NONE {
                        of[l.to as usize] = p;
                        stack.push(l.to);
                    }
                }
            }
        }
        of
    }
}

impl Net {
    pub(super) fn new(layer: &Layer) -> Net {
        let shore = shore_vertices(layer);
        let leaf = leaves(layer);
        let (patch_of, first, tris) = patches(layer, &leaf, &shore);
        let n = first.len() - 1;
        let members = |p: usize| &tris[first[p] as usize..first[p + 1] as usize];
        let near: Vec<Vec<u32>> = (0..n)
            .into_par_iter()
            .map(|p| neighbours(layer, &shore, &patch_of, members(p), p as u32))
            .collect();
        let boxes = boxes(layer, &first, &tris);
        let anchors: Vec<(P, u32)> = (0..n)
            .into_par_iter()
            .map(|p| anchor(layer, members(p)))
            .collect();

        let none = Ids::default();
        let search = Search::new(layer, &none).paced(PACE_M);
        let steps: Vec<Vec<Link>> = (0..n as u32)
            .into_par_iter()
            .map(|p| steps(&search, &patch_of, &near[p as usize], &anchors, p))
            .collect();
        drop(near);
        let pairs = |half: &[Vec<Link>]| -> Vec<Pair> {
            let of = |(p, ls): (u32, &Vec<Link>)| -> Vec<Pair> {
                ls.iter().map(|l| (p, l.to, l.cost)).collect()
            };
            (0..).zip(half).flat_map(of).collect()
        };
        let mut all = pairs(&steps);
        drop(steps);
        let step = Links::new(n, all.clone());
        let far: Vec<Vec<Link>> = (0..n as u32)
            .into_par_iter()
            .map(|p| strides(&search, &step, &anchors, p))
            .collect();
        drop(step);
        all.extend(pairs(&far));
        drop(far);
        let links = Links::new(n, all);
        Net {
            patch_of,
            first,
            tris,
            boxes,
            anchors,
            water: links.waters(),
            links,
        }
    }

    /// From what was worked out before.
    pub(super) fn kept(
        layer: &Layer,
        patch_of: Vec<u32>,
        first: Vec<u32>,
        tris: Vec<u32>,
        anchors: Vec<(P, u32)>,
        links: Links,
    ) -> Net {
        let boxes = boxes(layer, &first, &tris);
        Net {
            patch_of,
            first,
            tris,
            boxes,
            anchors,
            water: links.waters(),
            links,
        }
    }

    /// Waters that go on where the squares opened end.
    pub(super) fn cut_off(&self, layer: &Layer) -> Ids {
        let mesh = &layer.mesh;
        let at_edge = |t: u32| {
            let tri = &mesh.tris[t as usize];
            (0..3).any(|i| {
                let ends = [tri.v[i], tri.v[(i + 1) % 3]].map(|v| mesh.verts[v as usize]);
                tri.n[i] == NONE && ends.into_iter().all(on_line)
            })
        };
        let open = (0..mesh.tris.len() as u32)
            .into_par_iter()
            .filter(|t| self.patch_of[*t as usize] != NONE);
        open.filter(|t| at_edge(*t))
            .map(|t| self.water(t))
            .collect::<Vec<u32>>()
            .into_iter()
            .collect()
    }

    /// The water a triangle is part of, [`NONE`] when it is closed. Two with
    /// the same number are joined by some way: not merely by water, which can
    /// be too narrow.
    pub(super) fn water(&self, tri: u32) -> u32 {
        let p = self.patch_of[tri as usize];
        self.water.get(p as usize).copied().unwrap_or(NONE)
    }

    pub(super) fn links_of(&self, p: u32) -> &[Link] {
        self.links.of(p)
    }

    /// Patches one can sail into straight from `p`.
    pub(super) fn touching(&self, layer: &Layer, p: u32) -> Vec<u32> {
        let members =
            &self.tris[self.first[p as usize] as usize..self.first[p as usize + 1] as usize];
        let mut out: Vec<u32> = members
            .iter()
            .flat_map(|t| layer.mesh.tris[*t as usize].n)
            .filter(|n| *n != NONE && layer.open[*n as usize] != 0)
            .map(|n| self.patch_of[n as usize])
            .filter(|q| *q != p)
            .collect();
        out.sort_unstable();
        out.dedup();
        out
    }

    /// Open triangles that may touch the square `reach` (world units) round
    /// `q`, in order.
    pub(super) fn tris_near(&self, q: P, reach: f64) -> Vec<u32> {
        let near = |b: &[P; 2]| (0..2).all(|k| b[0][k] <= q[k] + reach && b[1][k] >= q[k] - reach);
        let mut out: Vec<u32> = (0..self.len())
            .filter(|p| near(&self.boxes[*p]))
            .flat_map(|p| &self.tris[self.first[p] as usize..self.first[p + 1] as usize])
            .copied()
            .collect();
        out.sort_unstable();
        out
    }

    pub(super) fn len(&self) -> usize {
        self.anchors.len()
    }
}

/// Links from `p` to its higher-numbered neighbours, by a chain when no
/// straight leg fits: with these alone every passage is there.
fn steps(
    search: &Search,
    patch_of: &[u32],
    near: &[u32],
    anchors: &[(P, u32)],
    p: u32,
) -> Vec<Link> {
    let (at, tri) = anchors[p as usize];
    let layer = search.layer;
    let step = |&q: &u32| {
        let (to, to_tri) = anchors[q as usize];
        let leg = search.walk(at, tri, to, f64::MAX).map(|w| w.0);
        let least = layer.tri_cost(tri).min(layer.tri_cost(to_tri));
        // Dear for its length: through a shoal's edge or past the wrong side
        // of a mark, perhaps for nothing.
        let dear = leg.is_none_or(|c| c > dist(at, to) * DEAR * least);
        let chain = || {
            let only = Ids::from_iter([p, q]);
            let kept = search.within(patch_of, &only);
            Some(kept.chain_cost(end(at, tri), end(to, to_tri), f64::MAX)?.0)
        };
        let cost = match (leg, dear.then(chain).flatten()) {
            (Some(a), Some(b)) => a.min(b),
            (a, b) => a.or(b)?,
        };
        Some(Link {
            to: q,
            cost: cost as f32,
        })
    };
    near.iter().filter(|q| **q > p).filter_map(step).collect()
}

/// Straight legs from `p` past its neighbours, where they save something
/// over going by way of them: without these every course is bent to the grid.
/// Out where patches are large they are few, and a wider choice of courses
/// matters more.
fn strides(search: &Search, step: &Links, anchors: &[(P, u32)], p: u32) -> Vec<Link> {
    let (at, tri) = anchors[p as usize];
    // Patches on the rim reached so far, with the least metres and the least
    // cost of getting there in steps.
    let mut rim: Vec<(u32, f64, f64)> = step
        .of(p)
        .iter()
        .map(|l| (l.to, dist(at, anchors[l.to as usize].0), f64::from(l.cost)))
        .collect();
    let spread = rim.iter().map(|r| r.1).sum::<f64>() / rim.len().max(1) as f64;
    let rings = if spread > WIDE_M { WIDE_RINGS } else { 1 };
    let mut seen: Ids = rim.iter().map(|r| r.0).chain([p]).collect();
    let mut out = vec![];
    for _ in 0..rings {
        let mut next: Vec<(u32, f64, f64)> = vec![];
        for &(q, m, c) in &rim {
            let from = anchors[q as usize].0;
            for l in step.of(q).iter().filter(|l| !seen.contains(&l.to)) {
                let m = m + dist(from, anchors[l.to as usize].0);
                next.push((l.to, m, c + f64::from(l.cost)));
            }
        }
        next.sort_unstable_by_key(|n| n.0);
        next.dedup_by(|b, a| {
            let same = a.0 == b.0;
            if same {
                (a.1, a.2) = (a.1.min(b.1), a.2.min(b.2));
            }
            same
        });
        seen.extend(next.iter().map(|n| n.0));
        for (q, metres, cost) in &mut next {
            let to = anchors[*q as usize].0;
            let direct = dist(at, to);
            if *metres < direct * BENT {
                continue;
            }
            // From here on count on this leg too (the other end sees to it
            // when its number is the lower one).
            *metres = direct;
            if *q < p {
                continue;
            }
            if let Some((cost, _)) = search.walk(at, tri, to, *cost * WORTH) {
                out.push(Link {
                    to: *q,
                    cost: cost as f32,
                });
            }
        }
        rim = next;
    }
    out
}

pub(super) fn end(at: P, tri: u32) -> End {
    End {
        tri,
        at,
        moved_m: 0.0,
    }
}

/// Vertices on the edge of the usable water.
fn shore_vertices(layer: &Layer) -> Vec<bool> {
    let mut out = vec![false; layer.mesh.verts.len()];
    for (t, open) in layer.mesh.tris.iter().zip(&layer.open) {
        if *open == 0 {
            continue;
        }
        for i in 0..3 {
            if t.n[i] == NONE || layer.open[t.n[i] as usize] == 0 {
                out[t.v[i] as usize] = true;
                out[t.v[(i + 1) % 3] as usize] = true;
            }
        }
    }
    out
}

/// Can one pass from open triangle `t` over side `i`? Where to.
fn across(layer: &Layer, shore: &[bool], t: u32, i: usize) -> Option<u32> {
    let tr = &layer.mesh.tris[t as usize];
    let n = tr.n[i];
    if n == NONE || layer.open[n as usize] == 0 {
        return None;
    }
    let (a, b) = (tr.v[i], tr.v[(i + 1) % 3]);
    let hair =
        shore[a as usize] && shore[b as usize] && dist(layer.mesh.p(a), layer.mesh.p(b)) < GAP_M;
    (!hair).then_some(n)
}

/// The grid patches are cut along: per smallest cell, the cell naming the
/// square it belongs to. Four empty squares make one of twice the size.
struct Leaves {
    origin: P,
    nx: usize,
    of: Vec<u32>,
}

impl Leaves {
    fn at(&self, p: P) -> u32 {
        let x = ((p[0] - self.origin[0]) / CELL) as usize;
        let y = ((p[1] - self.origin[1]) / CELL) as usize;
        self.of[y * self.nx + x]
    }
}

fn leaves(layer: &Layer) -> Leaves {
    let side = 1usize << MAX_LEVEL;
    let nx = layer.nx.next_multiple_of(side);
    let ny = layer.ny.next_multiple_of(side);
    let clean = || (0..nx * ny).map(|_| AtomicBool::new(false)).collect();
    let (busy, changed): (Vec<AtomicBool>, Vec<AtomicBool>) = rayon::join(clean, clean);
    let mark = |cells: &[AtomicBool], a: P, b: P, r: f64| {
        let cell = |v: f64, k: usize, max: usize| {
            (((v - layer.origin[k]) / CELL).max(0.0) as usize).min(max - 1)
        };
        for y in cell(a[1].min(b[1]) - r, 1, ny)..=cell(a[1].max(b[1]) + r, 1, ny) {
            for x in cell(a[0].min(b[0]) - r, 0, nx)..=cell(a[0].max(b[0]) + r, 0, nx) {
                cells[y * nx + x].store(true, Relaxed);
            }
        }
    };
    layer.shore.par_iter().for_each(|s| {
        let s = s.map(f64::from);
        mark(&busy, [s[0], s[1]], [s[2], s[3]], 0.0);
    });
    for z in &layer.zones {
        mark(&busy, z.at, z.at, z.radius);
    }
    layer.mesh.tris.par_iter().enumerate().for_each(|(t, tr)| {
        if layer.open[t] == 0 {
            return;
        }
        let cost = layer.tri_cost(t as u32);
        for i in 0..3 {
            let n = tr.n[i];
            let other = n != NONE
                && n as usize > t
                && layer.open[n as usize] != 0
                && layer.tri_cost(n) != cost;
            if other {
                let (a, b) = (tr.v[i], tr.v[(i + 1) % 3]);
                mark(&changed, layer.mesh.p(a), layer.mesh.p(b), 0.0);
            }
        }
    });

    // Per level, is the square empty? A change of cost alone still allows
    // squares of `CALM_LEVEL`: ways differ little there.
    let not = |b: &AtomicBool| !b.load(Relaxed);
    let mut empty = vec![busy.par_iter().map(not).collect::<Vec<bool>>()];
    let mut same = changed.par_iter().map(not).collect::<Vec<bool>>();
    for level in 1..=MAX_LEVEL {
        let (w, h) = (nx >> level, ny >> level);
        let join = |fine: &[bool]| -> Vec<bool> {
            (0..w * h)
                .into_par_iter()
                .map(|i| {
                    let j = i / w * 4 * w + i % w * 2;
                    fine[j] && fine[j + 1] && fine[j + 2 * w] && fine[j + 2 * w + 1]
                })
                .collect()
        };
        same = join(&same);
        let mut e = join(&empty[level as usize - 1]);
        if level > CALM_LEVEL {
            e.par_iter_mut().zip(&same).for_each(|(e, s)| *e &= s);
        }
        empty.push(e);
    }
    let of = (0..nx * ny)
        .into_par_iter()
        .map(|i| {
            let (x, y) = (i % nx, i / nx);
            let whole = |l: &usize| *l == 0 || empty[*l][(y >> l) * (nx >> l) + (x >> l)];
            let l = (0..empty.len()).rev().find(whole).unwrap_or(0);
            ((y >> l << l) * nx + (x >> l << l)) as u32
        })
        .collect();
    Leaves {
        origin: layer.origin,
        nx,
        of,
    }
}

/// Connected open triangles of one leaf each: `(patch_of, first, tris)`.
fn patches(layer: &Layer, leaves: &Leaves, shore: &[bool]) -> (Vec<u32>, Vec<u32>, Vec<u32>) {
    let n = layer.mesh.tris.len();
    let leaf: Vec<u32> = (0..n)
        .into_par_iter()
        .map(|t| {
            if layer.open[t] == 0 {
                return NONE;
            }
            let v = layer.mesh.corners(t as u32);
            leaves.at([0, 1].map(|k| (v[0][k] + v[1][k] + v[2][k]) / 3.0))
        })
        .collect();
    let mut patch_of = vec![NONE; n];
    let (mut first, mut tris) = (vec![0u32], vec![]);
    for i in 0..n {
        if leaf[i] == NONE || patch_of[i] != NONE {
            continue;
        }
        let p = first.len() as u32 - 1;
        let mut head = tris.len();
        patch_of[i] = p;
        tris.push(i as u32);
        while head < tris.len() {
            let t = tris[head];
            head += 1;
            for k in 0..3 {
                if let Some(m) = across(layer, shore, t, k) {
                    if leaf[m as usize] == leaf[i] && patch_of[m as usize] == NONE {
                        patch_of[m as usize] = p;
                        tris.push(m);
                    }
                }
            }
        }
        first.push(tris.len() as u32);
    }
    (patch_of, first, tris)
}

fn neighbours(
    layer: &Layer,
    shore: &[bool],
    patch_of: &[u32],
    members: &[u32],
    me: u32,
) -> Vec<u32> {
    let mut out: Vec<u32> = members
        .iter()
        .flat_map(|&t| (0..3).filter_map(move |i| across(layer, shore, t, i)))
        .map(|t| patch_of[t as usize])
        .filter(|p| *p != me)
        .collect();
    out.sort_unstable();
    out.dedup();
    out
}

fn boxes(layer: &Layer, first: &[u32], tris: &[u32]) -> Vec<[P; 2]> {
    first
        .par_windows(2)
        .map(|w| bounds(layer, &tris[w[0] as usize..w[1] as usize]))
        .collect()
}

fn bounds(layer: &Layer, members: &[u32]) -> [P; 2] {
    let (mut lo, mut hi) = ([f64::MAX; 2], [f64::MIN; 2]);
    for v in members.iter().flat_map(|t| layer.mesh.corners(*t)) {
        for k in 0..2 {
            lo[k] = lo[k].min(v[k]);
            hi[k] = hi[k].max(v[k]);
        }
    }
    [lo, hi]
}

/// The spot a boat would like best: cheap water away from everything, and
/// near the middle when there is a choice.
fn anchor(layer: &Layer, members: &[u32]) -> (P, u32) {
    const TRIED: usize = 12;
    let centre = |t: u32| {
        let v = layer.mesh.corners(t);
        [0, 1].map(|k| (v[0][k] + v[1][k] + v[2][k]) / 3.0)
    };
    let area = |t: u32| {
        let v = layer.mesh.corners(t);
        super::cross(v[0], v[1], v[2]).abs()
    };
    let (mut mid, mut sum) = ([0.0; 2], 0.0);
    for &t in members {
        let (c, a) = (centre(t), area(t) + 1.0);
        mid = [mid[0] + c[0] * a, mid[1] + c[1] * a];
        sum += a;
    }
    let mid = [mid[0] / sum, mid[1] / sum];
    // Try the biggest triangles only: that is where the room is.
    let mut big: Vec<(f64, u32)> = members.iter().map(|&t| (-area(t), t)).collect();
    if big.len() > TRIED {
        big.select_nth_unstable_by(TRIED, |a, b| a.0.total_cmp(&b.0).then(a.1.cmp(&b.1)));
        big.truncate(TRIED);
    }
    let size = dist(mid, [mid[0] + CELL, mid[1]]);
    big.into_iter()
        .map(|(_, t)| {
            let c = centre(t);
            let cost = layer.tri_cost(t) + layer.point_cost(c).0 + dist(c, mid) / size;
            (cost, c, t)
        })
        .min_by(|a, b| a.0.total_cmp(&b.0).then(a.2.cmp(&b.2)))
        .map(|(_, c, t)| (c, t))
        .unwrap_or(([0.0; 2], NONE))
}
