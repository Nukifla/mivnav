// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! The mesh router: a second, selectable route engine.
//!
//! Every charted outline of a chart set (coast, depth areas, dangers,
//! bridges, traffic lanes, …) becomes an edge of one constrained Delaunay
//! triangulation, and every triangle carries the shallowest depth, the
//! clearance and the zone flags of the water it lies in. That mesh knows
//! no boat, so it is built once per chart edition ([`extract`], [`build`])
//! and stored sealed like a `.mivnav` ([`store`]). A route then:
//!
//! 1. opens the triangles this draft and mast height can use and indexes
//!    the shoreline between them and the rest ([`layer`]);
//! 2. finds the cheapest chain of triangle-edge points (A*), and pulls it
//!    tight like a rubber band, by cost rather than by length ([`search`]);
//! 3. is checked, leg by leg, against the standard router's own hard
//!    constraints built from the current charts ([`check`]). A leg that
//!    fails has its triangles banned and the search runs again; the caller
//!    never returns a route that still fails.
//!
//! Step 3 is what makes the mesh safe to be approximate: it guides, the
//! charts decide.
//!
//! Coordinates are the crate's world units (`coords`), y south, as `f64`
//! in the search and exact `i32` in the mesh.

pub mod build;
pub mod check;
pub mod extract;
mod index;
pub mod layer;
mod node;
pub mod search;
pub mod store;

pub use build::{build_mesh, MeshStats};
pub use check::{LegCheck, RouteCheck};
pub use extract::{extract, MeshInput};
pub use layer::{Layer, LayerParams, Weights};
pub use search::{find_route, MeshRoute, NoRoute};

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

    pub(crate) fn contains(&self, t: u32, q: P) -> bool {
        let v = self.corners(t);
        (0..3).all(|i| cross(v[i], v[(i + 1) % 3], q) >= 0.0)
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

/// Metres per world unit at world `y`.
pub(crate) fn metres_per_unit(y: f64) -> f64 {
    const WORLD: f64 = (1u64
        << (crate::coords::COORD_ZOOM_LEVEL
            + crate::coords::TILE_SIZE_BITS
            + crate::coords::SUB_PIXEL_BITS)) as f64;
    const EQUATOR_M: f64 = 40_075_016.686;
    EQUATOR_M / WORLD / (y * std::f64::consts::TAU / WORLD).cosh()
}

/// Metres between two points a chart-leg apart.
pub(crate) fn dist(a: P, b: P) -> f64 {
    (a[0] - b[0]).hypot(a[1] - b[1]) * metres_per_unit((a[1] + b[1]) / 2.0)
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
