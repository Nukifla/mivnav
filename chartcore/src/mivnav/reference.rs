// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! The reference solver the regression suite measures the `mivnav` pipeline against.
//!
//! [`reference_route`] runs the [`crate::routing::artifact`] fine search over every cell
//! handed to it, at the finest resolution the charts allow. It shares that search's
//! constraint model and verifier, so it cannot catch bugs there; it catches bugs in the
//! layers `mivnav` adds on top (band selection, topology search, corridor extraction,
//! the demote/refine path).
//!
//! The fine search only steps coarser when a corridor exceeds its cell budget.
//! [`ReferenceRoute::searched_at_finest`] reports whether that happened, and a caller
//! must assert it before trusting the route as a reference.

use crate::model::Cell;
use crate::routing::{artifact_route_lonlat, ArtifactParams, ArtifactRoute, ArtifactWeights};

/// A route from [`reference_route`], plus the facts the regression suite
/// checks beyond the polyline itself.
#[derive(Debug, Clone)]
pub struct ReferenceRoute {
    /// The raw fine-search result — `waypoints`, `distance_m`,
    /// `approximate_legs`, `check_manually_legs`, `diagnostics`.
    pub route: ArtifactRoute,
}

impl ReferenceRoute {
    /// The route's own integrated cost, in fixed-point millimetres.
    pub fn route_cost_mm(&self) -> i64 {
        self.route.diagnostics.route_cost_mm
    }

    /// Ground metres along the polyline.
    pub fn distance_m(&self) -> f64 {
        self.route.distance_m
    }

    /// Whether the exact verifier ([`crate::routing::corridor::verify_route_legs`], run
    /// inside the fine search) confirmed every leg clear of the hard-constraint union.
    /// That union is already buffered by `lateral_margin_m` and CATZOC and gated at
    /// `required_depth_m`, so this covers clearance and depth too.
    pub fn legal(&self) -> bool {
        self.route.approximate_legs.iter().all(|&x| !x)
    }

    /// Whether any leg used endpoint grace (crossed unsurveyed / uncharted water) or
    /// crosses an openable bridge this vessel cannot clear closed.
    pub fn graced(&self) -> bool {
        self.route.check_manually_legs.iter().any(|&x| x)
    }

    /// The resolution the search actually ran at.
    pub fn cell_size_m(&self) -> f64 {
        self.route.diagnostics.cell_size_m
    }

    /// The finest resolution the source charts allow, independent of
    /// corridor size.
    pub fn finest_allowed_cell_m(&self) -> f64 {
        self.route.diagnostics.finest_allowed_cell_m
    }

    /// The oracle precondition: the search ran at the finest rung. Assert this before
    /// treating the route as a reference.
    pub fn searched_at_finest(&self) -> bool {
        (self.cell_size_m() - self.finest_allowed_cell_m()).abs() < 1e-6
    }
}

/// Run [`crate::routing::artifact`]'s fine search over all of `cells` with the given
/// `params` / `weights`, but always with [`ArtifactParams::force_finest_resolution`].
///
/// `None` when no route exists, or when the finest grid would exceed
/// `search::FORCE_FINEST_MAX_DIM`; the two are not distinguished.
pub fn reference_route(
    cells: &[&Cell],
    from_lonlat: (f64, f64),
    to_lonlat: (f64, f64),
    params: &ArtifactParams,
    weights: &ArtifactWeights,
) -> Option<ReferenceRoute> {
    let forced = ArtifactParams {
        force_finest_resolution: true,
        ..*params
    };
    let route = artifact_route_lonlat(
        from_lonlat.0,
        from_lonlat.1,
        to_lonlat.0,
        to_lonlat.1,
        cells,
        &forced,
        weights,
    )?;
    Some(ReferenceRoute { route })
}
