// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! The `.mivnav` file: what the router keeps on disk
//! ([`crate::routing::mesh::store`]). [`format`](mod@format) is the container,
//! [`sealed`] its encryption at rest.

pub mod format;
pub mod sealed;

pub use format::{
    chart_set_id_hash, write_artifact_atomically, write_artifact_atomically_sealed, ArtifactReader,
    ArtifactSink, ArtifactVersions, ArtifactWriter, ChartSetIdentity, FileHeader, FormatError,
    SectionEntry, SectionKind, Staleness, VersionComponent, VersionMismatch,
};
pub use sealed::{seal_artifact_in_place, ArtifactKey, SealOutcome};
