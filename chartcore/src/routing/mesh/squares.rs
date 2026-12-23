// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! All charts as one map, cut into squares.
//!
//! No machine on a boat has the memory to mesh every country at once, and no
//! trip needs all of it. So each square of the world is meshed by itself,
//! from the charts of every set that reach into it (the finest wins, whoever
//! made it), and [`join`] puts squares side by side together again: where a
//! line between two squares runs, both get the same vertices, and the
//! triangles on either side become neighbours. To a search the result is one
//! mesh; that a country, or a square, ended somewhere is nowhere in it.

use std::collections::HashMap;

use super::{Mesh, Tri, NONE};
use crate::routing::artifact::constraints::crop_polygon;

/// Side of a square, world units (~90 km at 56°N). A whole number of the
/// grid cells patches are cut along.
pub const SIDE: i32 = 1 << 21;
/// Vertices on a square's edge are at most this far apart, so open water
/// there is cut no coarser than elsewhere.
pub(super) const EDGE_STEP: i32 = 1 << 15;

/// A square, by column and row.
pub type Square = [i32; 2];

/// The square holding a point.
pub fn square_of(p: [i32; 2]) -> Square {
    p.map(|v| v.div_euclid(SIDE))
}

/// Does it lie on a line between squares?
pub(super) fn on_line(p: [i32; 2]) -> bool {
    p.iter().any(|v| v.rem_euclid(SIDE) == 0)
}

/// Low and high corner.
pub fn corners(s: Square) -> [[i32; 2]; 2] {
    let lo = s.map(|v| v * SIDE);
    [lo, lo.map(|v| v + SIDE)]
}

/// What of `pieces` lies in the box.
pub(super) fn clip(pieces: &mut Vec<geo::Polygon<f64>>, [lo, hi]: [[i32; 2]; 2]) {
    let at = |p: [i32; 2]| (f64::from(p[0]), f64::from(p[1]));
    let frame = geo::Rect::new(at(lo), at(hi));
    let inside = pieces.iter().filter_map(|p| crop_polygon(p, &frame));
    *pieces = inside.collect();
}

/// The box's own outline, as points a step apart.
pub(super) fn frame([lo, hi]: [[i32; 2]; 2]) -> Vec<[i32; 2]> {
    let steps = |a: i32, b: i32| (a..b).step_by(EDGE_STEP as usize);
    let mut out: Vec<[i32; 2]> = vec![];
    out.extend(steps(lo[0], hi[0]).map(|x| [x, lo[1]]));
    out.extend(steps(lo[1], hi[1]).map(|y| [hi[0], y]));
    // Backwards, from the same points as the side across.
    let mut back: Vec<[i32; 2]> = steps(lo[0], hi[0]).skip(1).map(|x| [x, hi[1]]).collect();
    back.push(hi);
    out.extend(back.into_iter().rev());
    let mut up: Vec<[i32; 2]> = steps(lo[1], hi[1]).skip(1).map(|y| [lo[0], y]).collect();
    up.push([lo[0], hi[1]]);
    out.extend(up.into_iter().rev());
    out
}

/// A side of a triangle on the line between two squares: lower end first.
type Side = ([i32; 2], [i32; 2]);

/// One mesh of squares that lie anywhere beside each other.
pub fn join(parts: Vec<Mesh>) -> Mesh {
    let mut out = Mesh::default();
    let mut ids: HashMap<[i32; 2], u32> = HashMap::new();
    for part in parts {
        let first = out.tris.len() as u32;
        let v: Vec<u32> = part
            .verts
            .iter()
            .map(|p| {
                let mut new = || {
                    out.verts.push(*p);
                    out.verts.len() as u32 - 1
                };
                if on_line(*p) {
                    *ids.entry(*p).or_insert_with(new)
                } else {
                    new()
                }
            })
            .collect();
        out.tris.extend(part.tris.iter().map(|t| Tri {
            v: t.v.map(|i| v[i as usize]),
            n: t.n.map(|n| if n == NONE { NONE } else { n + first }),
            ..*t
        }));
        out.marks.extend(part.marks);
    }
    out.marks.sort_unstable();
    out.marks.dedup();
    share_vertices(&mut out, &ids);
    link(&mut out);
    out
}

/// Per line between squares (axis, where), the places of vertices along it.
fn lines(ids: &HashMap<[i32; 2], u32>) -> HashMap<(usize, i32), Vec<(i32, u32)>> {
    let mut lines: HashMap<(usize, i32), Vec<(i32, u32)>> = HashMap::new();
    for (p, id) in ids {
        for k in (0..2).filter(|k| p[*k].rem_euclid(SIDE) == 0) {
            lines.entry((k, p[k])).or_default().push((p[1 - k], *id));
        }
    }
    lines.values_mut().for_each(|l| l.sort_unstable());
    lines
}

/// Cut every triangle at the edge of its square where the one across has a
/// vertex and it has none.
fn share_vertices(mesh: &mut Mesh, ids: &HashMap<[i32; 2], u32>) {
    let lines = lines(ids);
    let mut todo: Vec<u32> = (0..mesh.tris.len() as u32)
        .filter(|t| mesh.tris[*t as usize].n.contains(&NONE))
        .collect();
    while let Some(t) = todo.pop() {
        let tri = mesh.tris[t as usize];
        let missing = (0..3).filter(|i| tri.n[*i] == NONE).find_map(|i| {
            let [a, b] = [tri.v[i], tri.v[(i + 1) % 3]].map(|v| mesh.verts[v as usize]);
            let k = (0..2).find(|k| a[*k] == b[*k] && a[*k].rem_euclid(SIDE) == 0)?;
            let line = lines.get(&(k, a[k]))?;
            let (lo, hi) = (a[1 - k].min(b[1 - k]), a[1 - k].max(b[1 - k]));
            let from = line.partition_point(|x| x.0 <= lo);
            let to = line.partition_point(|x| x.0 < hi);
            (from < to).then(|| (i, line[(from + to) / 2].1))
        });
        let Some((i, new)) = missing else { continue };
        // a b c, cut from c to a spot on a b.
        let (b, c) = (tri.v[(i + 1) % 3], tri.v[(i + 2) % 3]);
        let (over_bc, other) = (tri.n[(i + 1) % 3], mesh.tris.len() as u32);
        mesh.tris.push(Tri {
            v: [new, b, c],
            n: [NONE, over_bc, t],
            ..tri
        });
        if over_bc != NONE {
            for n in &mut mesh.tris[over_bc as usize].n {
                if *n == t {
                    *n = other;
                }
            }
        }
        let old = &mut mesh.tris[t as usize];
        old.v[(i + 1) % 3] = new;
        old.n[(i + 1) % 3] = other;
        todo.extend([t, other]);
    }
}

/// Make neighbours of the triangles that now share a side.
fn link(mesh: &mut Mesh) {
    let mut open: HashMap<Side, (u32, usize)> = HashMap::new();
    for t in 0..mesh.tris.len() {
        for i in 0..3 {
            let tri = mesh.tris[t];
            if tri.n[i] != NONE {
                continue;
            }
            let [a, b] = [tri.v[i], tri.v[(i + 1) % 3]].map(|v| mesh.verts[v as usize]);
            if let Some((o, j)) = open.remove(&(a.min(b), a.max(b))) {
                mesh.tris[t].n[i] = o;
                mesh.tris[o as usize].n[j] = t as u32;
            } else {
                open.insert((a.min(b), a.max(b)), (t as u32, i));
            }
        }
    }
}
