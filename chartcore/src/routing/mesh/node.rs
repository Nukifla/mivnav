// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! Chart outlines cross and overlap; a triangulation needs edges that meet
//! only at vertices. [`node`] splits every crossing pair, [`open_water`]
//! adds points where the chart has none, so triangles stay a sensible size.

use std::collections::{HashMap, HashSet};

use rayon::prelude::*;
use rstar::primitives::{GeomWithData, Rectangle};
use rstar::{RTree, AABB};

use super::extract::Tagged;
use super::index::{PolyIndex, Rings};
use super::{metres_per_unit, FLAG_CHARTED};

type Pt = [i32; 2];
type Edge = [u32; 2];

/// Passes, and passes without progress, before giving up on the last
/// crossings: rounding makes a handful chase each other for ever. What is
/// left over is dropped, and counted, by the triangulation.
const MAX_PASSES: usize = 25;
const MAX_STALLED: usize = 2;
/// World units a long diagonal is queried by at a time, so it does not ask
/// for its whole bounding box.
const PIECE: f64 = 20_000.0;

/// Exact sign of the turn `p q r`.
fn turn(p: Pt, q: Pt, r: Pt) -> i128 {
    (q[0] as i128 - p[0] as i128) * (r[1] as i128 - p[1] as i128)
        - (q[1] as i128 - p[1] as i128) * (r[0] as i128 - p[0] as i128)
}

/// Split every properly crossing pair of edges at the crossing, rounded to
/// the chart grid (~4 cm), and every edge at a vertex it passes within a
/// rounding of. Rounding can bend an edge across a neighbour, so repeat
/// until nothing crosses.
pub(super) fn node(mut pts: Vec<Pt>, mut edges: Vec<Edge>) -> (Vec<Pt>, Vec<Edge>) {
    let mut ids: HashMap<Pt, u32> = pts
        .iter()
        .enumerate()
        .map(|(i, p)| (*p, i as u32))
        .collect();
    // What the last pass made: only that can meet something new.
    let mut dirty: Vec<u32> = (0..edges.len() as u32).collect();
    let mut old_pts = pts.len();
    let (mut fewest, mut stalled) = (usize::MAX, 0);
    for _ in 0..MAX_PASSES {
        let ends = |e: &Edge| (pts[e[0] as usize], pts[e[1] as usize]);
        let bbox = |e: &Edge| {
            let (a, b) = ends(e);
            (
                [a[0].min(b[0]), a[1].min(b[1])],
                [a[0].max(b[0]), a[1].max(b[1])],
            )
        };
        let edge_tree = RTree::bulk_load(
            edges
                .iter()
                .enumerate()
                .map(|(i, e)| {
                    let (l, h) = bbox(e);
                    GeomWithData::new(Rectangle::from_corners(l, h), i as u32)
                })
                .collect(),
        );
        let vertex_tree = RTree::bulk_load(
            pts.iter()
                .enumerate()
                .map(|(i, p)| GeomWithData::new(*p, i as u32))
                .collect(),
        );
        // (edge, vertex lying on it)
        let mut touched: Vec<u32> = (old_pts..pts.len())
            .into_par_iter()
            .flat_map_iter(|v| {
                let p = pts[v];
                let around = AABB::from_corners([p[0] - 1, p[1] - 1], [p[0] + 1, p[1] + 1]);
                let near = edge_tree.locate_in_envelope_intersecting(&around);
                near.map(|g| g.data).collect::<Vec<_>>()
            })
            .chain(dirty.par_iter().copied())
            .collect();
        touched.par_sort_unstable();
        touched.dedup();
        old_pts = pts.len();
        let on_edge: Vec<(u32, u32)> = touched
            .into_par_iter()
            .flat_map_iter(|i| {
                let e = edges[i as usize];
                let (l, h) = bbox(&e);
                let a = pts[e[0] as usize].map(f64::from);
                let b = pts[e[1] as usize].map(f64::from);
                let (dx, dy) = (b[0] - a[0], b[1] - a[1]);
                let len2 = dx * dx + dy * dy;
                let mut found = vec![];
                let k = ((h[0] - l[0]).min(h[1] - l[1]) as f64 / PIECE)
                    .ceil()
                    .max(1.0) as usize;
                for s in 0..k {
                    let at = |t: f64| [a[0] + dx * t, a[1] + dy * t];
                    let (u, w) = (at(s as f64 / k as f64), at((s + 1) as f64 / k as f64));
                    let lo = [0, 1].map(|c| u[c].min(w[c]).floor() as i32 - 1);
                    let hi = [0, 1].map(|c| u[c].max(w[c]).ceil() as i32 + 1);
                    for g in vertex_tree.locate_in_envelope(&AABB::from_corners(lo, hi)) {
                        if g.data == e[0] || g.data == e[1] {
                            continue;
                        }
                        let c = g.geom().map(f64::from);
                        let (px, py) = (c[0] - a[0], c[1] - a[1]);
                        let t = (px * dx + py * dy) / len2;
                        let off = dx * py - dy * px;
                        if t > 0.0 && t < 1.0 && off * off <= 0.5 * len2 {
                            found.push((i, g.data));
                        }
                    }
                }
                found
            })
            .collect();
        drop(vertex_tree);
        // (edge, edge, where they cross)
        let crossings: Vec<(u32, u32, Pt)> = dirty
            .par_iter()
            .flat_map_iter(|&i| {
                let e = edges[i as usize];
                let (l, h) = bbox(&e);
                let (a, b) = ends(&e);
                let mut found = vec![];
                for g in edge_tree.locate_in_envelope_intersecting(&AABB::from_corners(l, h)) {
                    let f = edges[g.data as usize];
                    if g.data == i || f.contains(&e[0]) || f.contains(&e[1]) {
                        continue;
                    }
                    let (c, d) = ends(&f);
                    let (o3, o4) = (turn(c, d, a), turn(c, d, b));
                    if turn(a, b, c).signum() * turn(a, b, d).signum() < 0
                        && o3.signum() * o4.signum() < 0
                    {
                        let t = o3 as f64 / (o3 - o4) as f64;
                        let on = |k: usize| {
                            (a[k] as f64 + t * (b[k] as f64 - a[k] as f64)).round() as i32
                        };
                        found.push((i, g.data, [on(0), on(1)]));
                    }
                }
                found
            })
            .collect();
        drop(edge_tree);
        let left = crossings.len() + on_edge.len();
        stalled = if left < fewest { 0 } else { stalled + 1 };
        fewest = fewest.min(left);
        if left == 0 || stalled > MAX_STALLED {
            break;
        }
        let mut cuts: HashMap<u32, Vec<u32>> = HashMap::new();
        for (i, v) in on_edge {
            cuts.entry(i).or_default().push(v);
        }
        for (i, j, p) in crossings {
            let id = *ids.entry(p).or_insert_with(|| {
                pts.push(p);
                pts.len() as u32 - 1
            });
            cuts.entry(i).or_default().push(id);
            cuts.entry(j).or_default().push(id);
        }
        let mut out: Vec<Edge> = Vec::with_capacity(edges.len() + cuts.len());
        let mut new: Vec<Edge> = vec![];
        for (i, e) in edges.iter().enumerate() {
            let Some(cut) = cuts.get_mut(&(i as u32)) else {
                out.push(*e);
                continue;
            };
            let a = pts[e[0] as usize].map(f64::from);
            let from_a = |v: u32| {
                let q = pts[v as usize].map(f64::from);
                (q[0] - a[0]).hypot(q[1] - a[1])
            };
            cut.sort_by(|x, y| from_a(*x).total_cmp(&from_a(*y)).then(x.cmp(y)));
            cut.dedup();
            let mut prev = e[0];
            for &v in cut.iter().chain([&e[1]]) {
                if v != prev {
                    new.push([prev.min(v), prev.max(v)]);
                    prev = v;
                }
            }
        }
        let fresh: HashSet<Edge> = new.iter().copied().collect();
        out.extend(new);
        out.sort_unstable();
        out.dedup();
        dirty = out
            .iter()
            .enumerate()
            .filter(|(_, e)| fresh.contains(*e))
            .map(|(i, _)| i as u32)
            .collect();
        edges = out;
    }
    (pts, edges)
}

/// Points filling open water, spaced by how far the nearest chart vertex is:
/// a quadtree whose leaves are about 0.7 x that distance across, between
/// `min_m` and `max_m`. None on land or uncharted ground.
pub(super) fn open_water(
    pts: &[Pt],
    polys: &[Tagged<Rings>],
    index: &PolyIndex,
    min_m: f64,
    max_m: f64,
) -> Vec<Pt> {
    const ROOT: f64 = 1_048_576.0;
    let tree = RTree::bulk_load(pts.iter().map(|p| p.map(f64::from)).collect());
    let (mut lo, mut hi) = ([f64::MAX; 2], [f64::MIN; 2]);
    for p in pts {
        for k in 0..2 {
            lo[k] = lo[k].min(p[k] as f64);
            hi[k] = hi[k].max(p[k] as f64);
        }
    }
    let mut roots = vec![];
    let mut x = (lo[0] / ROOT).floor() * ROOT;
    while x < hi[0] {
        let mut y = (lo[1] / ROOT).floor() * ROOT;
        while y < hi[1] {
            roots.push([x + ROOT / 2.0, y + ROOT / 2.0, ROOT]);
            y += ROOT;
        }
        x += ROOT;
    }
    roots
        .into_par_iter()
        .flat_map_iter(|root| {
            let (mut stack, mut out) = (vec![root], vec![]);
            while let Some([x, y, w]) = stack.pop() {
                let m = metres_per_unit(y);
                if w * m < min_m {
                    continue;
                }
                let Some(q) = tree.nearest_neighbor(&[x, y]) else {
                    continue;
                };
                let r = (q[0] - x).hypot(q[1] - y);
                if w * m <= max_m && w <= 0.7 * r {
                    let (mut charted, mut land) = (false, false);
                    index.at(x, y, |i| {
                        charted |= polys[i].flags & FLAG_CHARTED != 0;
                        land |= polys[i].lo < -90.0;
                    });
                    if charted && !land {
                        out.push([x as i32, y as i32]);
                    }
                } else {
                    let h = w / 4.0;
                    for (a, b) in [(-h, -h), (h, -h), (-h, h), (h, h)] {
                        stack.push([x + a, y + b, w / 2.0]);
                    }
                }
            }
            out
        })
        .collect()
}
