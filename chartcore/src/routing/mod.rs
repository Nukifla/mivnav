// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! Route planning support.
//!
//! [`artifact`] is the fine search: it derives chart truth from `Cell`
//! features (hard constraints, `CATZOC` buffers and depth allowance,
//! endpoint grace, a source-driven resolution ladder, integer-deterministic
//! costs) and searches a grid over a corridor ([`corridor`]). `crate::mivnav`
//! builds the precomputed topology the backend routes around land with.
//!
//! [`hazards`] builds the hard hazard union `/routing/verify` checks a
//! drawn route against, plus the geometry plumbing the fine search
//! reuses. [`preference`] builds the soft cost zones (TSS, caution areas,
//! cables, low-confidence survey, the preferred-route family) and
//! [`buoyage`] the wrong-side-of-a-mark zones.
//!
//! [`mesh`] is the second, selectable router: a precomputed triangle mesh
//! of the chart set, searched directly.

pub mod artifact;
pub mod buoyage;
pub mod corridor;
pub(crate) mod distance_field;
pub mod hazards;
pub mod mesh;
pub mod preference;
// `pub(crate)` so `mivnav::refine`'s §12.4 visibility-graph solver can
// reuse the exact segment-vs-hazard-ring primitive rather than owning a
// second copy — its items are already `pub(crate)`.
pub(crate) mod visibility;

/// Debug-overlay bundle builder — `pub(crate)`, consumed only by the
/// `python.rs` `artifact_route_debug` pyfn.
pub(crate) use artifact::artifact_debug_lonlat;
pub use artifact::ladder::finest_allowed_cell_m as ladder_finest_allowed_cell_m;
pub use artifact::{
    artifact_route, artifact_route_lonlat, build_constraints as build_artifact_constraints,
    ArtifactConstraints, ArtifactDiagnostics, ArtifactParams, ArtifactRoute, ArtifactWeights,
    CatzocMode, ConstraintParams,
};

pub use buoyage::{build_buoyage_penalty, resolve_region as resolve_iala_region, IalaRegion};
pub use corridor::corridor_bbox_lonlat;
pub use hazards::{
    build_hazard_index, build_land_only_hazard_index, build_openable_bridge_union,
    clip_to_authority, hazard_contains, hazard_contains_scaled, HazardIndex,
};
pub use preference::{
    build_cable_union, build_caution_union, build_low_confidence_survey_union,
    build_preferred_route_union, build_tss_union, build_unsurveyed_union,
};
