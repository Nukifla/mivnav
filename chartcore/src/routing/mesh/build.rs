// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! Tagged polygons → the triangle mesh. Takes minutes for a national set on a
//! Raspberry Pi, so it runs in the backend's build process, never on a
//! request.

use std::collections::HashMap;

use rayon::prelude::*;
use spade::{ConstrainedDelaunayTriangulation, Point2, Triangulation};

use super::extract::{MeshInput, Tagged};
use super::index::{PolyIndex, Rings};
use super::node::{node, open_water};
use super::straighten::straighten;
use super::{metres_per_unit, squares, Mesh, Tri, DEPTH_ANY, FLAG_CHARTED, NONE};

/// Spacing of the points added in open water, metres.
const OPEN_WATER_MIN_M: f64 = 120.0;
const OPEN_WATER_MAX_M: f64 = 3000.0;
/// An uncharted region thinner than this is a seam between two charts, not
/// unknown water.
const SEAM_M: f64 = 3.0;

/// Outlines are straightened by this much at most, metres.
const STRAIGHTEN_M: f64 = 2.0;

/// What a build saw and made.
#[derive(Clone, Copy, Debug, Default)]
pub struct MeshStats {
    pub polygons: usize,
    pub vertices: usize,
    pub triangles: usize,
    pub marks: usize,
    /// Chart edges the triangulation refused because they still crossed
    /// another: they do not separate the triangles beside them.
    pub dropped_edges: usize,
    pub seams_healed: usize,
}

/// Shallowest depth, deep end, clearance and flags of everything at a spot.
#[derive(Clone, Copy)]
struct Tag {
    lo: f32,
    hi: f32,
    air: f32,
    flags: u16,
}

fn tag_at(polys: &[Tagged<Rings>], index: &PolyIndex, x: f64, y: f64) -> Tag {
    let mut g = Tag {
        lo: DEPTH_ANY,
        hi: DEPTH_ANY,
        air: DEPTH_ANY,
        flags: 0,
    };
    index.at(x, y, |i| {
        let p = &polys[i];
        g.lo = g.lo.min(p.lo);
        g.hi = g.hi.min(p.hi);
        g.air = g.air.min(p.air);
        g.flags |= p.flags;
    });
    g
}

/// Triangles connected without crossing a chart edge: one tag for all.
struct Region {
    /// Its biggest triangle, where the tag is read.
    biggest: u32,
    area: f64,
    perimeter: f64,
}

/// How far a build is, for the one waiting for it.
pub trait BuildProgress: Sync {
    fn report(&self, phase: &str, done: u64, total: u64, note: Option<&str>);
}

/// Triangulate a chart set. `Err` when there is nothing to triangulate.
pub fn build_mesh(
    input: MeshInput,
    progress: Option<&dyn BuildProgress>,
) -> Result<(Mesh, MeshStats), String> {
    const STEPS: u64 = 5;
    let report = |step: u64, what: &str| {
        if let Some(p) = progress {
            p.report(what, step, STEPS, None);
        }
    };
    let MeshInput {
        mut polys,
        marks,
        square,
    } = input;
    let mut stats = MeshStats {
        polygons: polys.len(),
        marks: marks.len(),
        ..MeshStats::default()
    };

    report(0, "joining chart outlines");
    drop_harmless_points(&mut polys);
    let frame = square.map(|s| squares::frame(squares::corners(s)));
    let (pts, edges) = chart_edges(&polys, frame.as_ref());
    if (polys.is_empty() && square.is_none()) || pts.len() < 3 {
        return Err("the charts hold no outline to build a mesh from".into());
    }
    let (pts, edges) = node(pts, edges);
    let on_frame = |p: [i32; 2]| square.is_some() && squares::on_line(p);
    let (pts, edges) = straighten(pts, edges, STRAIGHTEN_M, on_frame);
    // A line drawn straight may now cross its neighbour.
    let (mut pts, edges) = node(pts, edges);

    report(1, "filling open water");
    let index = PolyIndex::new(polys.par_iter().map(|p| &p.shape));
    let filler = open_water(&pts, &polys, &index, OPEN_WATER_MIN_M, OPEN_WATER_MAX_M);
    pts.extend(filler);

    report(2, "triangulating");
    let cdt = ConstrainedDelaunayTriangulation::<Point2<f64>>::try_bulk_load_cdt(
        pts.iter()
            .map(|p| Point2::new(p[0] as f64, p[1] as f64))
            .collect(),
        edges
            .iter()
            .map(|e| [e[0] as usize, e[1] as usize])
            .collect(),
        |_| stats.dropped_edges += 1,
    )
    .map_err(|e| format!("triangulation failed: {e:?}"))?;
    drop((pts, edges));
    let (verts, mut tris, walls) = flatten(&cdt);
    drop(cdt);

    report(3, "reading depths");
    let (region_of, regions) = regions(&verts, &tris, &walls);
    drop(walls);
    let mut tags: Vec<Tag> = regions
        .par_iter()
        .map(|r| {
            let [a, b, c] = corners(&verts, &tris[r.biggest as usize]);
            let (x, y) = ((a[0] + b[0] + c[0]) / 3.0, (a[1] + b[1] + c[1]) / 3.0);
            tag_at(&polys, &index, x, y)
        })
        .collect();
    drop((index, polys));
    stats.seams_healed = heal_seams(&verts, &tris, &region_of, &regions, &mut tags);
    let dm = |v: f32| (v * 10.0).round().clamp(-990.0, 9990.0) as i16;
    tris.par_iter_mut().zip(&region_of).for_each(|(t, r)| {
        let g = tags[*r as usize];
        (t.lo, t.hi, t.air, t.flags) = (dm(g.lo), dm(g.hi), dm(g.air), g.flags);
    });

    report(4, "writing the mesh");
    stats.vertices = verts.len();
    stats.triangles = tris.len();
    let mut mesh = Mesh { verts, tris, marks };
    mesh.sort_by_place();
    Ok((mesh, stats))
}

/// A sounding no shallower than the depth area it lies in blocks nothing the
/// area does not: most soundings, and most of the would-be vertices.
fn drop_harmless_points(polys: &mut Vec<Tagged<Rings>>) {
    let areas: Vec<&Tagged<Rings>> = polys.iter().filter(|p| !p.point).collect();
    let index = PolyIndex::new(areas.par_iter().map(|p| &p.shape));
    let keep: Vec<bool> = polys
        .par_iter()
        .map(|p| {
            if !p.point || p.air < DEPTH_ANY || p.flags != 0 {
                return true;
            }
            let r = &p.shape[0];
            let mean = |k: usize| r.iter().map(|q| q[k] as f64).sum::<f64>() / r.len() as f64;
            let mut matters = true;
            index.at(mean(0), mean(1), |i| matters &= areas[i].lo > p.lo);
            matters
        })
        .collect();
    let mut k = keep.into_iter();
    polys.retain(|_| k.next().unwrap_or(true));
}

fn chart_edges(
    polys: &[Tagged<Rings>],
    frame: Option<&Vec<[i32; 2]>>,
) -> (Vec<[i32; 2]>, Vec<[u32; 2]>) {
    let (mut ids, mut pts, mut edges) = (HashMap::new(), vec![], vec![]);
    for ring in polys.iter().flat_map(|p| &p.shape).chain(frame) {
        let v: Vec<u32> = ring
            .iter()
            .map(|c| {
                *ids.entry(*c).or_insert_with(|| {
                    pts.push(*c);
                    pts.len() as u32 - 1
                })
            })
            .collect();
        for i in 0..v.len() {
            let (x, y) = (v[i], v[(i + 1) % v.len()]);
            if x != y {
                edges.push([x.min(y), x.max(y)]);
            }
        }
    }
    edges.par_sort_unstable();
    edges.dedup();
    (pts, edges)
}

type Flat = (Vec<[i32; 2]>, Vec<Tri>, Vec<[bool; 3]>);

/// spade's half-edge structure → plain arrays; the `bool`s say which edges
/// are chart outlines.
fn flatten(cdt: &ConstrainedDelaunayTriangulation<Point2<f64>>) -> Flat {
    let verts = cdt
        .vertices()
        .map(|v| [v.position().x.round() as i32, v.position().y.round() as i32])
        .collect();
    // spade's face 0 is the outer one.
    let id = |f: usize| if f == 0 { NONE } else { f as u32 - 1 };
    let n = cdt.num_inner_faces();
    let (mut tris, mut walls) = (Vec::with_capacity(n), Vec::with_capacity(n));
    for f in cdt.inner_faces() {
        debug_assert_eq!(id(f.fix().index()) as usize, tris.len());
        let e = f.adjacent_edges();
        tris.push(Tri {
            v: e.map(|x| x.from().fix().index() as u32),
            n: e.map(|x| id(x.rev().face().fix().index())),
            lo: 0,
            hi: 0,
            air: 0,
            flags: 0,
        });
        walls.push(e.map(|x| x.is_constraint_edge()));
    }
    (verts, tris, walls)
}

fn corners(verts: &[[i32; 2]], t: &Tri) -> [[f64; 2]; 3] {
    t.v.map(|i| verts[i as usize].map(f64::from))
}

fn regions(verts: &[[i32; 2]], tris: &[Tri], walls: &[[bool; 3]]) -> (Vec<u32>, Vec<Region>) {
    let mut of = vec![NONE; tris.len()];
    let mut out: Vec<Region> = vec![];
    let mut stack = vec![];
    for s in 0..tris.len() {
        if of[s] != NONE {
            continue;
        }
        let id = out.len() as u32;
        of[s] = id;
        stack.push(s as u32);
        let mut r = Region {
            biggest: s as u32,
            area: 0.0,
            perimeter: 0.0,
        };
        let mut best = -1.0;
        while let Some(x) = stack.pop() {
            let tr = &tris[x as usize];
            let c = corners(verts, tr);
            let area = super::cross(c[0], c[1], c[2]).abs() / 2.0;
            r.area += area;
            if area > best {
                best = area;
                r.biggest = x;
            }
            for i in 0..3 {
                let n = tr.n[i];
                if walls[x as usize][i] || n == NONE {
                    let (p, q) = (c[i], c[(i + 1) % 3]);
                    r.perimeter += (p[0] - q[0]).hypot(p[1] - q[1]);
                } else if of[n as usize] == NONE {
                    of[n as usize] = id;
                    stack.push(n);
                }
            }
        }
        out.push(r);
    }
    (of, out)
}

/// Hair-thin uncharted gaps between abutting charts take their deepest
/// charted neighbour's depth; else every chart border would be a wall.
fn heal_seams(
    verts: &[[i32; 2]],
    tris: &[Tri],
    region_of: &[u32],
    regions: &[Region],
    tags: &mut [Tag],
) -> usize {
    let mut fix: HashMap<u32, (f32, f32)> = HashMap::new();
    for (tr, &r) in tris.iter().zip(region_of) {
        let g = &regions[r as usize];
        let m = metres_per_unit(verts[tr.v[0] as usize][1] as f64);
        if tags[r as usize].flags & FLAG_CHARTED != 0 || 2.0 * g.area / g.perimeter * m >= SEAM_M {
            continue;
        }
        for n in tr.n.into_iter().filter(|n| *n != NONE) {
            let q = tags[region_of[n as usize] as usize];
            if q.flags & FLAG_CHARTED != 0 {
                let e = fix.entry(r).or_insert((q.lo, q.hi));
                if q.lo > e.0 {
                    *e = (q.lo, q.hi);
                }
            }
        }
    }
    let n = fix.len();
    for (r, (lo, hi)) in fix {
        let g = &mut tags[r as usize];
        g.lo = g.lo.min(lo);
        g.hi = g.hi.min(hi);
        g.flags |= FLAG_CHARTED;
    }
    n
}
