// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! The persisted `.mivnav` routing artifact: a navigation database built once per chart
//! set, written to a single file, published atomically, and then only read by the query
//! path.
//!
//! It holds a tile index over a multi-resolution spatial field, the per-cell columns
//! (`depth_min`/`depth_max`/`flags`), a stitch table between tiles, directional
//! semantics and hazard rings, and per depth band the connected components, portals,
//! shortcuts and landmark tables. Nothing in it depends on the vessel: draft, air draft,
//! beam and preferences are applied at query time.
//!
//! - Build: [`mod@authority`], [`mod@field`], [`mod@stitch`], [`mod@build`],
//!   [`mod@bounded`] (the bounded-memory build), then per band [`mod@bands`],
//!   [`mod@topology`], [`mod@portals`], [`mod@shortcuts`], [`mod@landmarks`].
//! - File: [`mod@format`], [`mod@persist`], [`mod@sealed`].
//! - Query: [`mod@artifact_cache`], [`mod@query`], [`mod@coarse`], [`mod@refine`],
//!   [`mod@directional`].
//!
//! Not to be confused with [`crate::routing::artifact`], the fine search that works from
//! decoded cells per request and persists nothing. This module reuses its constraint
//! model and verifier.

pub mod artifact_cache;
pub mod authority;
pub mod bands;
pub mod bounded;
pub mod build;
pub mod coarse;
pub mod directional;
pub mod field;
pub mod format;
pub mod landmarks;
pub mod persist;
pub mod portals;
pub mod query;
pub mod reference;
pub mod refine;
pub mod sealed;
pub mod shortcuts;
mod spill;
pub mod stitch;
pub mod topology;

pub use artifact_cache::OpenArtifact;
pub use authority::{cell_descs, has_residual_in_region, region_authority, RegionCell};
pub use bands::{band_to_dm, global_index, navigable, navigable_at, navigable_dm};
pub use bounded::{
    build_and_publish_region_bounded, estimate_peak_bytes, estimate_spill_bytes, BuildBudget,
};
pub use build::{
    build_region, decode_u16_column, encode_u16_column, BuildProgress, BuildReport, BuiltRegion,
};
pub use coarse::{
    coarse_polyline, coarse_polyline_with_endpoints, coarse_polyline_with_endpoints_deep,
    straighten_polyline, CellNavigable, MIN_COARSE_LEG_M,
};
pub use directional::{
    bearing_deg, build_directional_semantics, edge_allowed, DirectionalMark, DirectionalSemantics,
    FlowZone, TransitionRule,
};
pub use field::{
    choose_tile_resolution, choose_tile_resolution_with, decode_tile_index, encode_tile_index,
    rasterize_tile, rasterize_tile_with, supercover_cells, trigger_names, RegionLattice, TileEntry,
    TileRaster, TileReport, TileResolution, BAND_LADDER_M, OPEN_WATER_CELL_M, SOUNDG_CLUSTER_MIN,
    TILE_CELLS, TILE_ENTRY_LEN, TILE_FLAG_VECTOR_REQUIRED, TRIGGERS_IMPLEMENTED,
    TRIGGER_BLOCKING_LINE, TRIGGER_DEPTH_BAND, TRIGGER_HAZARD, TRIGGER_NARROW_WATER,
    TRIGGER_OVERHEAD, TRIGGER_PREFERRED_ROUTE, TRIGGER_TOPOLOGY_BOTTLENECK, TRIGGER_TSS_BOUNDARY,
};
pub use format::{
    chart_set_id_hash, write_artifact_atomically, write_artifact_atomically_sealed, ArtifactReader,
    ArtifactSink, ArtifactVersions, ArtifactWriter, BandTag, ChartSetIdentity, FileHeader,
    FormatError, SectionEntry, SectionKind, Staleness, VersionComponent, VersionMismatch,
    BAND_TAG_LEN, DEPTH_NO_COVERAGE, DEPTH_UNIT_DM_PER_M, FLAG_FAIRWAY, FLAG_HARD_HAZARD,
    FLAG_LAND, FLAG_NO_COVERAGE, FLAG_OVERHEAD, FLAG_RESTRICTED, FLAG_TSS, FLAG_VECTOR_REQUIRED,
};
pub use landmarks::{
    build_band_landmarks, decode_landmarks, encode_landmarks, BandLandmarks, LANDMARK_ANCHORS,
};
pub use persist::{
    band_tag, build_all_bands, build_all_bands_reporting, build_and_publish_region,
    build_and_publish_region_reporting, build_and_publish_region_streaming, build_artifact,
    build_artifact_reporting, build_band_topology, decode_hazard_rings, decode_semantics,
    encode_hazard_rings, encode_semantics, load_artifact, load_band, load_band_for_query,
    load_hazard_rings, load_region, load_region_lattice, load_semantics, publish_artifact,
    publish_artifact_sealed, publish_region_streaming, region_hazard_rings, select_band_index,
    write_artifact_body, BandTopology, RegionArtifact, StreamedArtifactSummary,
};
pub use portals::{
    decode_portals, detect_portals, encode_portals, portal_crossing_point, Portal,
    PORTAL_RECORD_LEN,
};
pub use query::{
    corridor_extent, corridor_scope_extent, corridor_scope_pad_m, effective_min_multiplier,
    filter_cells_to_corridor, find_tile, select_band, snap_point, straight_line_lower_bound_mm,
    topology_route, topology_route_demoting, topology_route_graced, topology_route_graced_demoting,
    topology_route_graced_with, topology_route_with, RouteResult, Snap, TopologyHop, TopologyRoute,
    TopologyWeights, VerificationStatus,
};
pub use reference::{reference_route, ReferenceRoute};
pub use refine::{
    refine_demoted_route, refine_segment, segment_clear, splice, unit_cost, window_rings,
    RefineParams, RefinedRoute,
};
pub use sealed::{seal_artifact_in_place, ArtifactKey, SealOutcome};
pub use shortcuts::{
    build_shortcuts, decode_shortcuts, encode_shortcuts, Shortcut, SHORTCUT_RECORD_LEN,
};
pub use stitch::{
    compute_stitch, decode_stitch, edge_cell, encode_stitch, resolve_run_pair, Side, StitchRun,
    STITCH_RUN_LEN,
};
pub use topology::{
    decode_components, decode_components_count, encode_components, label_band, Components,
    COMPONENT_RUN_LEN, NO_COMPONENT,
};
