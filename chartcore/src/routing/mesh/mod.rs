// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! The mesh router: how routes are planned.
//!
//! Every charted outline (coast, depth areas, dangers,
//! bridges, traffic lanes, …) becomes an edge of one constrained Delaunay
//! triangulation, and every triangle carries the shallowest depth, the
//! clearance and the zone flags of the water it lies in. That mesh knows
//! no boat, so it is built once per chart edition ([`extract`], [`build`])
//! and stored sealed like a `.mivnav` ([`store`]). It is made of the charts of
//! every set at once, a square of the world at a time ([`squares`]): a trip
//! opens the squares round it as one mesh. A route then:
//!
//! 1. opens the triangles this draft and mast height can use and indexes
//!    the shoreline between them and the rest ([`layer`]);
//! 2. groups them into patches of connected water, small near things and
//!    large where there is nothing, linked into a network of the ways past
//!    and between everything charted ([`net`], [`trip`]). However coarse a
//!    patch is, it touches its neighbours exactly where the water does, so
//!    no passage is lost;
//! 3. picks the way there on that network, and other ways that differ in
//!    kind ([`ways`]); lays the exact line along each and pulls it tight
//!    like a rubber band, by cost rather than by length ([`band`]); and
//!    compares exactly where the network cannot tell ([`rivals`],
//!    [`closer`], on the triangles themselves with [`search`]);
//! 4. is checked, leg by leg, by the rules of what stops a boat
//!    ([`crate::routing::rules`]) on the current charts ([`check`]), kept so that
//!    none has to be decoded ([`cells`]). A leg that
//!    fails has its triangles banned and the search runs again; the caller
//!    never returns a route that still fails.
//!
//! Into a harbour less deep than asked for: [`harbour`].
//!
//! What the chart says of the depth along a finished line: [`profile`].
//!
//! Step 4 is what makes the mesh safe to be approximate: it guides, the
//! charts decide.
//!
//! Coordinates are the crate's world units (`coords`), y south, as `f64`
//! in the search and exact `i32` in the mesh.

use std::sync::LazyLock;

use rayon::prelude::*;

mod band;
pub mod build;
pub mod cells;
pub mod check;
mod closer;
pub mod extract;
pub mod harbour;
mod index;
pub mod layer;
mod net;
mod node;
pub mod passage;
pub mod profile;
mod ready;
mod rivals;
pub mod sea;
pub mod search;
mod sparse;
pub mod squares;
pub mod store;
mod straighten;
mod tacks;
mod trip;
pub mod ways;
pub mod weather;

pub use build::{build_mesh, BuildProgress, MeshStats};
pub use check::{LegCheck, Reason, RouteCheck, What};
pub use extract::{extract, extract_square, MeshInput};
pub use layer::{Layer, LayerParams, Weights};
pub use search::{may_lead_out, MeshRoute, NoRoute, Reach};
pub use ways::{better_at, find_ways, leaving_at, Leaving, Sketch, Water};

/// A point in world units.
pub type P = [f64; 2];

/// "No triangle": across the mesh's outer edge.
pub const NONE: u32 = u32::MAX;

/// Depth of what no boat ever crosses (land, structures).
pub(crate) const DEPTH_NEVER: f32 = -99.0;
/// Depth/clearance of what never blocks on that account.
pub(crate) const DEPTH_ANY: f32 = 999.0;

/// Inside a traffic-separation zone.
pub const FLAG_TSS: u16 = 1 << 0;
/// Inside a caution, anchorage or restricted area one may transit.
pub const FLAG_CAUTION: u16 = 1 << 1;
/// Inside an "area to be avoided" (`RESTRN` 14).
pub const FLAG_ATBA: u16 = 1 << 2;
/// Under a bridge that can open.
pub const FLAG_OPENABLE: u16 = 1 << 3;
/// The chart says what is here (depth, land, unsurveyed). Without it, never
/// routed through.
pub const FLAG_CHARTED: u16 = 1 << 4;
/// Low-confidence survey (`CATZOC` C/D/U) or `UNSARE`.
pub const FLAG_SURVEY: u16 = 1 << 5;
/// Entry restricted (`RESTRN` 8, or a point/line `MARCUL`/`FSHFAC`):
/// blocked unless the setting releases it.
pub const FLAG_RESTRICTED: u16 = 1 << 6;

/// One triangle. `v` runs in one winding order; `n[i]` lies across the edge
/// `v[i] -> v[i + 1]`. Depths and clearance are decimetres.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Tri {
    pub v: [u32; 3],
    pub n: [u32; 3],
    /// Shallowest charted depth: blocked unless deeper than the boat needs.
    pub lo: i16,
    /// The depth area's deep end: "may be deep enough".
    pub hi: i16,
    /// Overhead clearance.
    pub air: i16,
    pub flags: u16,
}

/// What a buoy or beacon asks. A colour-only mark waits for the configured
/// IALA region.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
#[repr(u8)]
pub enum Mark {
    Port = 1,
    Starboard = 2,
    North = 3,
    East = 4,
    South = 5,
    West = 6,
    Red = 7,
    Green = 8,
}

impl Mark {
    pub fn from_code(code: i32) -> Option<Mark> {
        use Mark::*;
        [Port, Starboard, North, East, South, West, Red, Green]
            .into_iter()
            .find(|m| *m as i32 == code)
    }
}

/// See [`Mesh::exit`].
pub(crate) enum Exit {
    /// It ends inside.
    Ends,
    /// Through this side, this far along the whole line (0..1).
    Through(usize, f64),
    /// Rounding: no side fits.
    Lost,
}

/// The precomputed mesh of one chart set.
#[derive(Debug, Default, PartialEq)]
pub struct Mesh {
    pub verts: Vec<[i32; 2]>,
    pub tris: Vec<Tri>,
    pub marks: Vec<([i32; 2], Mark)>,
}

impl Mesh {
    pub(crate) fn p(&self, v: u32) -> P {
        let q = self.verts[v as usize];
        [q[0] as f64, q[1] as f64]
    }

    pub(crate) fn corners(&self, t: u32) -> [P; 3] {
        self.tris[t as usize].v.map(|v| self.p(v))
    }

    /// Renumber triangles and vertices along a space-filling curve: what lies
    /// close by on the water then lies close by in memory, and every walk and
    /// search waits less for it.
    pub fn sort_by_place(&mut self) {
        // Interleave the bits of x and y.
        let spread = |v: u32| {
            let mut x = u64::from(v);
            for (s, m) in [
                (16, 0x0000_FFFF_0000_FFFF),
                (8, 0x00FF_00FF_00FF_00FF),
                (4, 0x0F0F_0F0F_0F0F_0F0F),
                (2, 0x3333_3333_3333_3333),
                (1, 0x5555_5555_5555_5555),
            ] {
                x = (x | x << s) & m;
            }
            x
        };
        let place = |p: [i32; 2]| {
            let [x, y] = p.map(|v| (v as u32) ^ (1 << 31));
            spread(x) | spread(y) << 1
        };
        let order = |keys: Vec<u64>| {
            let mut old: Vec<u32> = (0..keys.len() as u32).collect();
            old.par_sort_unstable_by_key(|i| (keys[*i as usize], *i));
            let mut new = vec![0u32; old.len()];
            old.iter().zip(0..).for_each(|(o, n)| new[*o as usize] = n);
            (old, new)
        };
        let (old_v, new_v) = order(self.verts.par_iter().map(|v| place(*v)).collect());
        let (old_t, new_t) = order(
            self.tris
                .par_iter()
                .map(|t| {
                    let v = t.v.map(|v| self.verts[v as usize]);
                    place(
                        [0, 1].map(|k| (v.iter().map(|p| i64::from(p[k])).sum::<i64>() / 3) as i32),
                    )
                })
                .collect(),
        );
        self.verts = old_v.par_iter().map(|o| self.verts[*o as usize]).collect();
        self.tris = old_t
            .par_iter()
            .map(|o| {
                let t = self.tris[*o as usize];
                Tri {
                    v: t.v.map(|v| new_v[v as usize]),
                    n: t.n
                        .map(|n| if n == NONE { NONE } else { new_t[n as usize] }),
                    ..t
                }
            })
            .collect();
    }

    pub(crate) fn contains(&self, t: u32, q: P) -> bool {
        let v = self.corners(t);
        (0..3).all(|i| cross(v[i], v[(i + 1) % 3], q) >= 0.0)
    }

    /// Where the line `a b` leaves triangle `t`, come into from `from`.
    #[inline]
    pub(crate) fn exit(&self, t: u32, from: u32, a: P, b: P) -> Exit {
        let v = self.corners(t);
        let (mut outside, mut exit) = (false, None::<(usize, f64)>);
        for i in 0..3 {
            let (u, w) = (v[i], v[(i + 1) % 3]);
            let off = cross(u, w, b);
            if off >= 0.0 || off >= -0.01 * length(w[0] - u[0], w[1] - u[1]) {
                continue;
            }
            outside = true;
            let back = from != NONE && self.tris[t as usize].n[i] == from;
            if back || cross(a, b, u) > 0.0 || cross(a, b, w) < 0.0 {
                continue;
            }
            let s = cross(u, w, a) / (cross(u, w, a) - cross(u, w, b));
            if exit.is_none_or(|(_, x)| s > x) {
                exit = Some((i, s));
            }
        }
        match exit {
            _ if !outside => Exit::Ends,
            None => Exit::Lost,
            Some((side, s)) => Exit::Through(side, s),
        }
    }

    /// `(min, max)` corner of every vertex.
    pub(crate) fn bounds(&self) -> (P, P) {
        let (mut lo, mut hi) = ([f64::MAX; 2], [f64::MIN; 2]);
        for p in &self.verts {
            for k in 0..2 {
                lo[k] = lo[k].min(p[k] as f64);
                hi[k] = hi[k].max(p[k] as f64);
            }
        }
        (lo, hi)
    }
}

/// Metres per world unit at world `y`. Every distance asks for it, so it comes
/// out of a table, right to a part in a billion.
pub(crate) fn metres_per_unit(y: f64) -> f64 {
    const WORLD: f64 = (1u64
        << (crate::coords::COORD_ZOOM_LEVEL
            + crate::coords::TILE_SIZE_BITS
            + crate::coords::SUB_PIXEL_BITS)) as f64;
    const EQUATOR_M: f64 = 40_075_016.686;
    const ROWS: usize = 1 << 16;
    static TABLE: LazyLock<Vec<f64>> = LazyLock::new(|| {
        let at = |i| (i as f64 / ROWS as f64 - 0.5) * std::f64::consts::TAU;
        (0..=ROWS)
            .map(|i| EQUATOR_M / WORLD / at(i).cosh())
            .collect()
    });
    let row = ((y / WORLD + 0.5) * ROWS as f64).clamp(0.0, ROWS as f64);
    let i = (row as usize).min(ROWS - 1);
    let (a, b) = (TABLE[i], TABLE[i + 1]);
    a + (b - a) * (row - i as f64)
}

/// The length of a vector.
pub(crate) fn length(x: f64, y: f64) -> f64 {
    (x * x + y * y).sqrt()
}

/// Metres between two points a chart-leg apart.
pub(crate) fn dist(a: P, b: P) -> f64 {
    length(a[0] - b[0], a[1] - b[1]) * metres_per_unit((a[1] + b[1]) / 2.0)
}

/// Twice the signed area of `o a b`.
pub(crate) fn cross(o: P, a: P, b: P) -> f64 {
    (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])
}

/// `a + (b - a) * t`.
pub(crate) fn lerp(a: P, b: P, t: f64) -> P {
    [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]
}

/// Do the segments `a b` and `c d` properly cross?
pub(crate) fn crosses(a: P, b: P, c: P, d: P) -> bool {
    (cross(a, b, c) > 0.0) != (cross(a, b, d) > 0.0)
        && (cross(c, d, a) > 0.0) != (cross(c, d, b) > 0.0)
}

#[cfg(test)]
mod tests;
