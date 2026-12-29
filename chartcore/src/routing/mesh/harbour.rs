// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! The last stretch into a harbour, where the chart does not promise the
//! depth a route is asked for but the boat may well float: most harbours are
//! charted 2–5 m. Within [`APPROACH_M`] of an end, and only there, water
//! counts that is deep enough at its deep end for the bare draught, as little
//! of it as will do.
//!
//! It is searched on a small mesh cut out round the end, so the big one is
//! prepared for one depth only.

use std::cmp::Reverse;
use std::collections::{BinaryHeap, HashMap};

use rayon::prelude::*;

use super::layer::{Layer, LayerParams};
use super::search::{End, Ids, MeshRoute, NoRoute, Reach, Search, NEARER_M};
use super::store::OpenMesh;
use super::ways::find_ways;
use super::{dist, lerp, metres_per_unit, Mesh, Tri, FLAG_CHARTED, NONE, P};

/// The longest approach, metres of way (2 nm).
pub const APPROACH_M: f64 = 3704.0;
/// Pieces are cut out round the middles of squares this wide, so that an end
/// dragged about stays on one.
const SQUARE_M: f64 = 2000.0;
/// Extra cost per metre in water that is not as deep as asked for.
const SHALLOW_COST: f64 = 20.0;
/// An approach begins this far inside the deep water, metres.
const INSIDE_M: f64 = 30.0;

/// The mesh round one place.
pub(super) struct Piece {
    mesh: OpenMesh,
    /// Its triangles' numbers in the whole one.
    of: Vec<u32>,
}

/// Which square `p` is in, and the box to cut out round it.
pub(super) fn square(p: P) -> ([i64; 2], [P; 2]) {
    // Of one size along a row: the row decides, not `p`.
    let row = (SQUARE_M / metres_per_unit(p[1])).log2().round().exp2();
    let k = p.map(|v| (v / row).floor());
    let pad = 1.2 * APPROACH_M / metres_per_unit(p[1]);
    let lo = k.map(|k| k * row - pad);
    let hi = k.map(|k| (k + 1.0) * row + pad);
    (k.map(|k| k as i64), [lo, hi])
}

impl Piece {
    pub(super) fn cut(whole: &Mesh, [lo, hi]: [P; 2]) -> Piece {
        let within = |t: &Tri| {
            let v = t.v.map(|v| whole.p(v));
            (0..2).all(|k| v.iter().any(|p| p[k] >= lo[k]) && v.iter().any(|p| p[k] <= hi[k]))
        };
        let all = whole.tris.par_iter().enumerate();
        let of: Vec<u32> = all
            .filter(|(_, t)| within(t))
            .map(|(i, _)| i as u32)
            .collect();
        let new: HashMap<u32, u32> = of.iter().copied().zip(0..).collect();
        let mut verts = vec![];
        let mut seen: HashMap<u32, u32> = HashMap::new();
        let mut vert = |v: u32| {
            *seen.entry(v).or_insert_with(|| {
                verts.push(whole.verts[v as usize]);
                verts.len() as u32 - 1
            })
        };
        let tris = of
            .iter()
            .map(|t| {
                let t = whole.tris[*t as usize];
                Tri {
                    v: t.v.map(&mut vert),
                    n: t.n.map(|n| new.get(&n).copied().unwrap_or(NONE)),
                    ..t
                }
            })
            .collect();
        let near = |p: &[i32; 2]| (0..2).all(|k| (lo[k]..=hi[k]).contains(&f64::from(p[k])));
        let marks = whole.marks.iter().filter(|(p, _)| near(p));
        let marks = marks.copied().collect();
        let mesh = OpenMesh::new(Mesh { verts, tris, marks });
        Piece { mesh, of }
    }
}

/// For the bare draught, where water not as deep as asked for is dear.
fn eased(params: &LayerParams, bare_dm: i16) -> LayerParams {
    let mut p = LayerParams {
        required_dm: bare_dm,
        avoid_dm: params.required_dm,
        relaxed: true,
        ..*params
    };
    p.weights.avoid_depth = SHALLOW_COST;
    p
}

/// Where an end's approach begins.
#[derive(Clone, Copy)]
struct Gate {
    at: P,
    /// How far from the end the approach stops.
    moved_m: f64,
}

/// Where a route as deep as `params` asks has to stop, or begin, for the
/// approaches to the two ends to do the rest: `None` for an end that needs no
/// approach; for both when the ends connect without, or cannot at all.
pub fn gates(
    mesh: &OpenMesh,
    params: &LayerParams,
    bare_dm: i16,
    ends: [P; 2],
    reach: Reach,
) -> [Option<P>; 2] {
    let none = Ids::default();
    let whole = |relaxed| mesh.layer(&LayerParams { relaxed, ..*params });
    let connect = |layer: &Layer, moves| Search::new(layer, &none).ends(ends[0], ends[1], moves);
    let strict = whole(false);
    let snap = [(0.0, reach.snap_m); 2];
    if bare_dm >= params.required_dm || connect(&strict, snap).is_some() {
        return [None; 2];
    }
    let relaxed = whole(true);
    if connect(&relaxed, snap).is_some() {
        return [None; 2];
    }
    let pieces = ends.map(|p| mesh.piece(p));
    let layers = [0, 1].map(|i| pieces[i].mesh.layer(&eased(params, bare_dm)));
    let water = |i: usize, t: u32| strict.net().water(pieces[i].of[t as usize]);
    let waters = |i: usize| -> Ids {
        let all = 0..pieces[i].of.len() as u32;
        all.map(|t| water(i, t)).filter(|w| *w != NONE).collect()
    };
    let (a, b) = (waters(0), waters(1));
    let moves = [0, 1].map(|i| {
        let q = ends[i];
        let charted = mesh
            .find(q)
            .is_some_and(|t| mesh.mesh.tris[t as usize].flags & FLAG_CHARTED != 0);
        let far = if charted { reach.far_m[i] } else { 0.0 };
        far.min(APPROACH_M).max(reach.snap_m)
    });
    let spots = [0, 1].map(|i| Search::new(&layers[i], &none).spots(ends[i], (0.0, moves[i])));
    let gate = |i: usize, w: u32| {
        let deep = |t: u32| water(i, t) == w;
        let way = ways_in(&layers[i], &deep, params.required_dm);
        let there = |e: &End| {
            let at = if deep(e.tri) {
                e.at
            } else {
                way.get(&e.tri)?.1
            };
            let moved_m = e.moved_m;
            Some(Gate { at, moved_m })
        };
        let all = spots[i].iter().filter_map(there);
        all.min_by(|x, y| x.moved_m.total_cmp(&y.moved_m))
    };
    let both = a
        .intersection(&b)
        .filter_map(|w| Some([gate(0, *w)?, gate(1, *w)?]));
    let moved = |g: &[Gate; 2]| g[0].moved_m + g[1].moved_m;
    let Some(found) = both.min_by(|x, y| moved(x).total_cmp(&moved(y))) else {
        return [None; 2];
    };
    // As near without? The water that may be deep enough does for that.
    let as_near = found.map(|g| (0.0, (g.moved_m + NEARER_M).max(reach.snap_m)));
    if connect(&relaxed, as_near).is_some() {
        return [None; 2];
    }
    [0, 1].map(|i| {
        let at = found[i].at;
        (dist(at, ends[i]) > reach.snap_m).then_some(at)
    })
}

/// From the `deep` triangles into what is open besides, no farther than
/// [`APPROACH_M`]: for each triangle the way there and the spot in the deep
/// water it comes from.
fn ways_in(layer: &Layer, deep: &impl Fn(u32) -> bool, asked_dm: i16) -> HashMap<u32, (f64, P)> {
    let mesh = &layer.mesh;
    let net = layer.net();
    let middle = |t: u32| {
        let v = mesh.corners(t);
        [0, 1].map(|k| (v[0][k] + v[1][k] + v[2][k]) / 3.0)
    };
    // By cost in centimetres, so as little of the shallow water as will do;
    // then the triangle, and what `steps` says of it.
    let mut heap = BinaryHeap::new();
    let mut steps: Vec<(f64, P, P)> = vec![];
    let mut done: HashMap<u32, (f64, P)> = HashMap::new();
    let sides = |t: u32| {
        let v = mesh.corners(t);
        let beside = mesh.tris[t as usize].n.into_iter().enumerate();
        let open = move |n: u32| n != NONE && !deep(n) && net.water(n) != NONE;
        beside
            .filter(move |(_, n)| open(*n) && net.water(*n) == net.water(t))
            .map(move |(i, n)| (n, lerp(v[i], v[(i + 1) % 3], 0.5)))
    };
    for t in (0..mesh.tris.len() as u32).filter(|t| deep(*t)) {
        let c = middle(t);
        for (n, edge) in sides(t) {
            let gate = lerp(edge, c, (INSIDE_M / dist(edge, c).max(1e-6)).min(1.0));
            heap.push((Reverse(0u64), n, steps.len()));
            steps.push((0.0, edge, gate));
        }
    }
    while let Some((Reverse(cost), t, i)) = heap.pop() {
        if done.contains_key(&t) {
            continue;
        }
        let (m, at, gate) = steps[i];
        done.insert(t, (m, gate));
        let shallow = mesh.tris[t as usize].lo < asked_dm;
        let dear = if shallow { 1.0 + SHALLOW_COST } else { 1.0 };
        for (n, edge) in sides(t) {
            let leg = dist(at, edge);
            if m + leg <= APPROACH_M && !done.contains_key(&n) {
                heap.push((Reverse(cost + (leg * dear * 100.0) as u64), n, steps.len()));
                steps.push((m + leg, edge, gate));
            }
        }
    }
    done
}

/// The way through the piece round `to`, for the bare draught. As
/// [`find_ways`]; `from` must lie within [`APPROACH_M`] of `to`.
pub fn approach(
    mesh: &OpenMesh,
    params: &LayerParams,
    bare_dm: i16,
    from: P,
    to: P,
    reach: Reach,
    avoid: &[P],
) -> Result<Vec<MeshRoute>, NoRoute> {
    let piece = mesh.piece(to);
    let params = eased(params, bare_dm);
    find_ways(
        &piece.mesh,
        &params,
        from,
        to,
        reach,
        avoid,
        1,
        None,
        &|_| (),
    )
}
