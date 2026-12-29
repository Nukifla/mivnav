// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! Route planning support.
//!
//! [`mesh`] is the router: a triangle mesh of the charts, built ahead and
//! searched directly. [`rules`] says what stops a boat on one chart cell;
//! routes are checked by it against the current charts.
//!
//! [`hazards`] builds the hazard union `/routing/verify` checks a drawn
//! route's legs against ([`legs`]), and [`buoyage`] reads the marks.

pub mod buoyage;
pub mod hazards;
pub mod legs;
pub mod mesh;
pub mod rules;

pub use buoyage::IalaRegion;
pub use hazards::{
    build_hazard_index, build_land_only_hazard_index, build_openable_bridge_union,
    build_unsurveyed_union, clip_to_authority, hazard_contains, hazard_contains_scaled,
    HazardIndex,
};
pub use rules::ConstraintParams;
