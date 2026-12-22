// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! The last word on a mesh route: is every leg legal on the current charts?
//!
//! The polygons are the standard router's own
//! (`routing::artifact::constraints`, finest chart wins), built from the
//! cells the route passes through for this very boat — not from the mesh.

use super::index::{edges, PolyIndex, Rings};
use super::{cross, dist, lerp, P};
use crate::model::Cell;
use crate::routing::artifact::constraints::build_cells_ring_clipped;
use crate::routing::ConstraintParams;

/// Legs are looked up in pieces this long.
const PIECE_M: f64 = 500.0;
/// Spacing of the points reported inside an obstruction.
const HIT_STEP_M: f64 = 2.0;

/// What one leg runs into.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct LegCheck {
    /// Crosses something this boat must never cross.
    pub blocked: bool,
    /// Crosses a depth area whose shallow end is too shallow and whose deep
    /// end is not.
    pub depth_band: bool,
    /// Crosses something needing a human's judgement (an opening bridge,
    /// unsurveyed water).
    pub check_manually: bool,
}

struct Shapes {
    rings: Vec<Rings>,
    index: PolyIndex,
}

impl Shapes {
    fn new(polys: impl Iterator<Item = geo::Polygon<f64>>) -> Shapes {
        use rayon::prelude::*;
        let rings: Vec<Rings> = polys
            .map(|p| {
                std::iter::once(p.exterior())
                    .chain(p.interiors())
                    .map(|r| {
                        r.0.iter()
                            .map(|c| [c.x.round() as i32, c.y.round() as i32])
                            .collect()
                    })
                    .collect()
            })
            .collect();
        let index = PolyIndex::new(rings.par_iter());
        Shapes { rings, index }
    }

    fn hit(&self, a: P, b: P) -> bool {
        let n = (dist(a, b) / PIECE_M).ceil().max(1.0) as usize;
        (0..n).any(|i| {
            let p = lerp(a, b, i as f64 / n as f64);
            let q = lerp(a, b, (i + 1) as f64 / n as f64);
            self.index.any_at(p) || self.index.any_at(q) || self.crossings(p, q).next().is_some()
        })
    }

    /// Where outlines properly cross `p q`.
    fn crossings(&self, p: P, q: P) -> impl Iterator<Item = P> + '_ {
        let lo = [p[0].min(q[0]), p[1].min(q[1])];
        let hi = [p[0].max(q[0]), p[1].max(q[1])];
        self.index.in_box(lo, hi).flat_map(move |k| {
            edges(&self.rings[k]).filter_map(move |(c, d)| {
                let (o1, o2) = (cross(p, q, c), cross(p, q, d));
                let (o3, o4) = (cross(c, d, p), cross(c, d, q));
                (o1 * o2 < 0.0 && o3 * o4 < 0.0).then(|| lerp(p, q, o3 / (o3 - o4)))
            })
        })
    }
}

/// The current charts' constraints for one boat, over the cells it was
/// built from.
pub struct RouteCheck {
    hard: Shapes,
    band: Shapes,
    manual: Shapes,
}

impl RouteCheck {
    /// `params.split_depth_band` is forced on: the mesh needs to know the
    /// two kinds of too-shallow apart.
    pub fn new(cells: &[&Cell], params: &ConstraintParams) -> RouteCheck {
        let mut params = *params;
        params.split_depth_band = true;
        params.build_charted_depth = false;
        let mut parts = build_cells_ring_clipped(cells, &params);
        let mut take = |f: fn(&mut _) -> &mut Vec<geo::Polygon<f64>>| {
            let v: Vec<_> = parts
                .iter_mut()
                .flat_map(|p| std::mem::take(f(p)))
                .collect();
            Shapes::new(v.into_iter())
        };
        RouteCheck {
            hard: take(
                |p: &mut crate::routing::artifact::constraints::CellConstraints| &mut p.hard,
            ),
            band: take(|p| &mut p.depth_band),
            manual: take(|p| &mut p.check_manually),
        }
    }

    pub fn legs(&self, route: &[P]) -> Vec<LegCheck> {
        route
            .windows(2)
            .map(|l| LegCheck {
                blocked: self.hard.hit(l[0], l[1]),
                depth_band: self.band.hit(l[0], l[1]),
                check_manually: self.manual.hit(l[0], l[1]),
            })
            .collect()
    }

    /// Points of the route inside what blocks it, for the next search to
    /// keep away from.
    pub fn blocked_points(&self, route: &[P]) -> Vec<P> {
        let mut out = vec![];
        for l in route.windows(2) {
            if !self.hard.hit(l[0], l[1]) {
                continue;
            }
            let before = out.len();
            let k = (dist(l[0], l[1]) / HIT_STEP_M).ceil().max(1.0) as usize;
            for j in 0..=k {
                let p = lerp(l[0], l[1], j as f64 / k as f64);
                if self.hard.index.any_at(p) {
                    out.push(p);
                }
            }
            if out.len() == before {
                // Thinner than a step.
                out.extend(self.hard.crossings(l[0], l[1]));
            }
        }
        out
    }
}
