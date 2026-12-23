// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! Fewer points on the same outlines. Some charts trace every contour with a
//! point a metre; a route needs none of that, and the mesh is paid for in
//! triangles. Lines are thinned (Douglas-Peucker) between the spots where
//! outlines meet, so areas that share an edge go on sharing it. What a chart
//! really says is the final check's to read ([`super::check`]).

use rayon::prelude::*;

use super::{metres_per_unit, NONE};

type Pt = [i32; 2];
type Edge = [u32; 2];

/// Outlines moved by `tolerance_m` at most. A vertex `keep` names stays, as
/// does every ring too small to survive.
pub(super) fn straighten(
    pts: Vec<Pt>,
    edges: Vec<Edge>,
    tolerance_m: f64,
    keep: impl Fn(Pt) -> bool + Sync,
) -> (Vec<Pt>, Vec<Edge>) {
    // The (at most two) neighbours along a line, and how many there are.
    let mut near = vec![[NONE; 2]; pts.len()];
    let mut degree = vec![0u32; pts.len()];
    for e in &edges {
        for (a, b) in [(e[0], e[1]), (e[1], e[0])] {
            let d = &mut degree[a as usize];
            if *d < 2 {
                near[a as usize][*d as usize] = b;
            }
            *d += 1;
        }
    }
    let fixed: Vec<bool> = (0..pts.len())
        .into_par_iter()
        .map(|i| degree[i] != 2 || keep(pts[i]))
        .collect();

    let mut seen = vec![false; pts.len()];
    let mut lines: Vec<Vec<u32>> = vec![];
    let mut follow = |from: u32, first: u32, seen: &mut Vec<bool>| {
        let mut line = vec![from, first];
        let (mut last, mut at) = (from, first);
        while !fixed[at as usize] && at != from {
            seen[at as usize] = true;
            let [a, b] = near[at as usize];
            let next = if a == last { b } else { a };
            (last, at) = (at, next);
            line.push(at);
        }
        lines.push(line);
    };
    let mut out: Vec<Edge> = vec![];
    for e in &edges {
        match e.map(|v| fixed[v as usize]) {
            [true, true] => out.push(*e),
            [true, false] if !seen[e[1] as usize] => follow(e[0], e[1], &mut seen),
            [false, true] if !seen[e[0] as usize] => follow(e[1], e[0], &mut seen),
            _ => {}
        }
    }
    // Rings that touch nothing.
    for v in 0..pts.len() as u32 {
        if !fixed[v as usize] && !seen[v as usize] {
            seen[v as usize] = true;
            follow(v, near[v as usize][0], &mut seen);
        }
    }
    let thinned: Vec<Vec<u32>> = lines
        .into_par_iter()
        .map(|line| thin(&pts, line, tolerance_m))
        .collect();
    for line in &thinned {
        out.extend(line.windows(2).map(|w| [w[0].min(w[1]), w[0].max(w[1])]));
    }
    drop(thinned);
    out.par_sort_unstable();
    out.dedup();

    let mut new = vec![NONE; pts.len()];
    let mut left = vec![];
    for v in out.iter_mut().flatten() {
        let n = &mut new[*v as usize];
        if *n == NONE {
            *n = left.len() as u32;
            left.push(pts[*v as usize]);
        }
        *v = *n;
    }
    out.par_iter_mut().for_each(|e| e.sort_unstable());
    (left, out)
}

fn thin(pts: &[Pt], line: Vec<u32>, tolerance_m: f64) -> Vec<u32> {
    let at = |i: usize| pts[line[i] as usize].map(f64::from);
    let far = tolerance_m / metres_per_unit(at(0)[1]);
    let last = line.len() - 1;
    let mut kept = vec![false; line.len()];
    (kept[0], kept[last]) = (true, true);
    let mut stack = vec![(0, last)];
    while let Some((i, j)) = stack.pop() {
        if j < i + 2 {
            continue;
        }
        let (a, b) = (at(i), at(j));
        let (dx, dy) = (b[0] - a[0], b[1] - a[1]);
        let long = dx * dx + dy * dy;
        let off = |k: usize| {
            let p = at(k);
            let (px, py) = (p[0] - a[0], p[1] - a[1]);
            let t = if long > 0.0 {
                ((px * dx + py * dy) / long).clamp(0.0, 1.0)
            } else {
                0.0
            };
            (px - t * dx).hypot(py - t * dy)
        };
        let most = (i + 1..j)
            .map(|k| (off(k), k))
            .max_by(|x, y| x.0.total_cmp(&y.0));
        if let Some((d, k)) = most {
            if d > far {
                kept[k] = true;
                stack.extend([(i, k), (k, j)]);
            }
        }
    }
    let ring = line[0] == line[last];
    let left = kept.iter().filter(|k| **k).count();
    if ring && left < 4 {
        return line;
    }
    line.into_iter()
        .zip(kept)
        .filter_map(|(v, k)| k.then_some(v))
        .collect()
}
