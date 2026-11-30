// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! What the fine search (`routing::artifact`), the `.mivnav` query and the
//! backend share about a search corridor: how far it is padded around
//! `from`/`to`, the grid-dimension cap, the soft-cost helpers, and the
//! exact per-leg verifier every finished route goes through.
//!
//! These used to live in the retired raster search (`routing::raster`)
//! and were reused from there; the values are unchanged.

use crate::coords::{lat_lon_to_world, sm_from_world, worldx_to_lon, worldy_to_lat, WorldXy};
use crate::routing::hazards::radius_world_units;
use crate::routing::visibility::{visible, RingBox};

/// Hard cap on either grid dimension of a search.
pub(crate) const HARD_MAX_DIM: u32 = 900;

/// Corridor padding, as a multiple of the direct `from`-`to` distance,
/// tried in order until a path is found: tight first (a wide corridor
/// wastes grid resolution on empty margin), wider only for a dead end.
pub(crate) const CORRIDOR_PAD_FACTORS: [f64; 3] = [0.3, 1.0, 3.0];

/// Floor under the pad, so a very short hop still gets a real corridor.
pub(crate) const CORRIDOR_PAD_FLOOR_M: f64 = 2000.0;

/// Cap on the pad: it scales with the direct distance, and uncapped a
/// long route's widest attempt would span half the planet. No coastal
/// detour needs more lateral room than this; a longer one is the `.mivnav`
/// coarse graph's job.
pub(crate) const CORRIDOR_PAD_CAP_M: f64 = 50_000.0;

/// Fractional slop allowed between a shortcut's integrated penalty cost
/// and the raw sub-path's — sampling noise, not a real erosion of any
/// preference.
pub(crate) const SHORTCUT_COST_TOLERANCE: f64 = 0.02;

/// The lon/lat box a candidate-cell selection should cover for
/// `from`/`to`: the widest [`CORRIDOR_PAD_FACTORS`] corridor, so it
/// covers every widen attempt. `(w, s, e, n)` degrees. Exposed to the
/// backend as `chartcore.routing_corridor_bbox`.
pub fn corridor_bbox_lonlat(from: WorldXy, to: WorldXy) -> (f64, f64, f64, f64) {
    let (ex, ey) = sm_from_world(to, from);
    let direct_m = (ex * ex + ey * ey).sqrt();
    let widest = CORRIDOR_PAD_FACTORS[CORRIDOR_PAD_FACTORS.len() - 1];
    let pad_m = (direct_m * widest).clamp(CORRIDOR_PAD_FLOOR_M, CORRIDOR_PAD_CAP_M);
    let center = WorldXy::new(
        ((from.x as i64 + to.x as i64) / 2) as i32,
        ((from.y as i64 + to.y as i64) / 2) as i32,
    );
    let pad = radius_world_units(center, pad_m) as i32;
    let xmin = from.x.min(to.x).saturating_sub(pad);
    let xmax = from.x.max(to.x).saturating_add(pad);
    let ymin = from.y.min(to.y).saturating_sub(pad);
    let ymax = from.y.max(to.y).saturating_add(pad);
    // World y grows southward: ymin is the NORTH edge, ymax the SOUTH.
    (
        worldx_to_lon(xmin),
        worldy_to_lat(ymax),
        worldx_to_lon(xmax),
        worldy_to_lat(ymin),
    )
}

/// The shallow-water preference's cost at a cell `dist_m` from the nearest
/// hazard: `weight` at the boundary, decaying linearly to `0` by
/// `radius_m`. `radius_m <= 0` is off.
pub(crate) fn shallow_penalty(dist_m: f64, radius_m: f64, weight: f64) -> f64 {
    if radius_m <= 0.0 {
        return 0.0;
    }
    weight * (1.0 - dist_m / radius_m).clamp(0.0, 1.0)
}

/// Exact per-leg check of `waypoints` (`(lon, lat)`) against
/// `hazard_rings`: one `bool` per leg, `true` where the leg crosses a
/// ring. Empty for fewer than 2 waypoints.
pub(crate) fn verify_route_legs(
    waypoints: &[(f64, f64)],
    hazard_rings: &[Vec<WorldXy>],
) -> Vec<bool> {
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shallow_penalty_decays_linearly_and_is_off_at_zero_radius() {
        assert_eq!(shallow_penalty(0.0, 100.0, 2.0), 2.0);
        assert_eq!(shallow_penalty(50.0, 100.0, 2.0), 1.0);
        assert_eq!(shallow_penalty(150.0, 100.0, 2.0), 0.0);
        assert_eq!(shallow_penalty(0.0, 0.0, 2.0), 0.0);
    }

    #[test]
    fn corridor_bbox_contains_both_endpoints_with_at_least_the_floor() {
        let a = lat_lon_to_world(54.0, 11.0);
        let b = lat_lon_to_world(54.0, 11.001);
        let (w, s, e, n) = corridor_bbox_lonlat(a, b);
        assert!(w < 11.0 && e > 11.001 && s < 54.0 && n > 54.0);
        // ~2 km floor each side: well over 0.01° of latitude.
        assert!(n - 54.0 > 0.015 && 54.0 - s > 0.015);
    }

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
