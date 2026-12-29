// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! Do the legs of a drawn route cross a hazard? Exact segment-against-ring
//! geometry, for `/routing/verify`.

use crate::coords::{lat_lon_to_world, WorldXy};
use crate::routing::hazards::rings_contain_scaled;

/// Exact per-leg check of `waypoints` (`(lon, lat)`) against
/// `hazard_rings`: one `bool` per leg, `true` where the leg crosses a
/// ring. Empty for fewer than 2 waypoints.
pub fn verify_route_legs(waypoints: &[(f64, f64)], hazard_rings: &[Vec<WorldXy>]) -> Vec<bool> {
    if waypoints.len() < 2 {
        return Vec::new();
    }
    let points: Vec<WorldXy> = waypoints
        .iter()
        .map(|&(lon, lat)| lat_lon_to_world(lat, lon))
        .collect();
    let bboxes: Vec<RingBox> = hazard_rings.iter().map(|r| RingBox::of(r)).collect();
    points
        .windows(2)
        .map(|w| !visible(w[0], w[1], hazard_rings, &bboxes))
        .collect()
}

/// A ring's own axis-aligned bounding box, for the cheap prefilter [`visible`]
/// runs before the edge-crossing pass.
struct RingBox {
    xmin: i32,
    xmax: i32,
    ymin: i32,
    ymax: i32,
}

impl RingBox {
    fn of(ring: &[WorldXy]) -> RingBox {
        let mut b = RingBox {
            xmin: i32::MAX,
            xmax: i32::MIN,
            ymin: i32::MAX,
            ymax: i32::MIN,
        };
        for p in ring {
            b.xmin = b.xmin.min(p.x);
            b.xmax = b.xmax.max(p.x);
            b.ymin = b.ymin.min(p.y);
            b.ymax = b.ymax.max(p.y);
        }
        b
    }

    /// Does this box overlap the (inclusive) box `(xmin, xmax, ymin, ymax)`?
    fn overlaps(&self, xmin: i32, xmax: i32, ymin: i32, ymax: i32) -> bool {
        self.xmin <= xmax
            && xmax >= xmin
            && self.xmax >= xmin
            && self.ymin <= ymax
            && self.ymax >= ymin
    }
}

/// Is the straight segment `a`→`b` clear of every hazard ring's interior?
///
/// Exact, not sampled: samples along a long segment would miss a small hazard.
/// Every ring edge is tested for a crossing, with a bounding-box prefilter.
/// With no crossing anywhere the whole segment is either inside or outside, so
/// one containment check at the midpoint decides the rest (a chord between two
/// vertices of the same hazard). That check runs against every ring:
/// containment is a sum over all rings, and the box filter must not change it.
fn visible(a: WorldXy, b: WorldXy, hazard_rings: &[Vec<WorldXy>], bboxes: &[RingBox]) -> bool {
    let (sxmin, sxmax) = (a.x.min(b.x), a.x.max(b.x));
    let (symin, symax) = (a.y.min(b.y), a.y.max(b.y));
    for (ring, bb) in hazard_rings.iter().zip(bboxes) {
        if !bb.overlaps(sxmin, sxmax, symin, symax) {
            continue;
        }
        let n = ring.len();
        for i in 0..n {
            if segments_cross(a, b, ring[i], ring[(i + 1) % n]) {
                return false;
            }
        }
    }
    // Twice the true midpoint, undivided — see `rings_contain_scaled`'s
    // docs on why this must not be rounded to a lattice point first.
    let mid2x = a.x as i64 + b.x as i64;
    let mid2y = a.y as i64 + b.y as i64;
    !rings_contain_scaled(hazard_rings, mid2x, mid2y, 2)
}

/// Do open segments `a1`-`a2` and `b1`-`b2` cross transversally — intersect in
/// both interiors, not merely touch at an endpoint or run collinear? A route
/// along a hazard's edge shares vertices with it, which must not count as
/// blocking. Four-orientation test (Cormen et al.); exact in `i64`, since
/// `WorldXy` is `i32`.
fn segments_cross(a1: WorldXy, a2: WorldXy, b1: WorldXy, b2: WorldXy) -> bool {
    fn orientation(p: (i64, i64), q: (i64, i64), r: (i64, i64)) -> i64 {
        (q.0 - p.0) * (r.1 - p.1) - (q.1 - p.1) * (r.0 - p.0)
    }
    let (a1, a2, b1, b2) = (
        (a1.x as i64, a1.y as i64),
        (a2.x as i64, a2.y as i64),
        (b1.x as i64, b1.y as i64),
        (b2.x as i64, b2.y as i64),
    );
    let d1 = orientation(b1, b2, a1);
    let d2 = orientation(b1, b2, a2);
    let d3 = orientation(a1, a2, b1);
    let d4 = orientation(a1, a2, b2);
    ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn verify_route_legs_flags_only_the_leg_through_a_ring() {
        let ring: Vec<WorldXy> = [
            (10.0, 10.0),
            (10.0, 11.0),
            (11.0, 11.0),
            (11.0, 10.0),
            (10.0, 10.0),
        ]
        .iter()
        .map(|&(lat, lon)| lat_lon_to_world(lat, lon))
        .collect();
        let legs = verify_route_legs(&[(9.0, 10.5), (10.5, 10.5), (10.5, 12.0)], &[ring]);
        assert_eq!(legs.len(), 2);
        assert!(legs[0], "first leg runs into the square");
        assert!(legs[1], "second leg starts inside it");
        assert!(verify_route_legs(&[(9.0, 9.0)], &[]).is_empty());
    }
}
