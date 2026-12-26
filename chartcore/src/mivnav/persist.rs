// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! Building a whole `.mivnav` file and reading one back.
//!
//! [`build_all_bands`] runs `label_band`, `detect_portals`, `build_shortcuts` and the
//! landmark tables for every rung of [`BAND_LADDER_M`], because the build does not know
//! the vessel's draft. The cost is paid once per chart set; a query then loads one band.
//!
//! The loaders decode into owned `Vec`s. [`Portal`] has no fixed memory layout and
//! [`super::topology::Components`] is run-length encoded, so neither can be read in
//! place.
//!
//! [`super::build::BuildReport`] is not persisted: a loaded [`BuiltRegion`] carries the
//! default one, and it cannot be recomputed, because an uncharted land cell is stored
//! with depth 0 just like a charted drying height.
//!
//! Every decoder refuses a structurally impossible payload, but there is no per-section
//! checksum, so a flipped bit inside a well-formed record goes unnoticed. That can only
//! pick a wrong corridor: the route itself comes from [`crate::routing::artifact`]'s
//! fine search and exact verification, which do not read this file.
//!
//! A query against a loaded artifact uses the same calls as a freshly built region:
//!
//! ```text
//! let reader = ArtifactReader::from_file(path)?;
//! reader.staleness(chart_set, &ArtifactVersions::CURRENT)
//! let built = load_region(&reader)?;
//! let band  = load_band(&reader, &built, select_band_index(required_m))?;
//! topology_route_graced_with(&built, &band.portals, from, to, ...)
//! ```
//!
//! [`BAND_LADDER_M`]: super::field::BAND_LADDER_M

use std::io::{self, Seek, Write};
use std::path::Path;

use crate::coords::{Extent, WorldXy};
use crate::model::Cell;
use crate::routing::artifact::{constraints, CatzocMode, ConstraintParams};

use super::bands::band_to_dm;
use super::build::{
    build_region_impl, decode_u16_column, encode_u16_column, BuildProgress, BuildReport,
    BuiltRegion,
};
use super::directional::{
    build_directional_semantics, DirectionalMark, DirectionalSemantics, FlowZone,
};
use super::field::{decode_tile_index, encode_tile_index, TileEntry, BAND_LADDER_M};
use super::format::{
    write_artifact_atomically_sealed, ArtifactReader, ArtifactVersions, ArtifactWriter, BandTag,
    ChartSetIdentity, FormatError, SectionKind,
};
use super::landmarks::{build_band_landmarks, decode_landmarks, encode_landmarks, BandLandmarks};
use super::portals::{decode_portals, detect_portals, encode_portals, Portal};
use super::sealed::ArtifactKey;
use super::shortcuts::{build_shortcuts, decode_shortcuts, encode_shortcuts, Shortcut};
use super::stitch::{decode_stitch, encode_stitch};
use super::topology::{
    decode_components, decode_components_count, encode_components, label_band, Components,
};
use crate::routing::buoyage::LateralSide;
use std::borrow::Cow;

/// One band's whole precomputed topology: labelling, portals, shortcuts and landmarks,
/// and the [`BandTag`] tying them to one rung of [`BAND_LADDER_M`].
///
/// [`BAND_LADDER_M`]: super::field::BAND_LADDER_M
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BandTopology {
    /// Which band this is, in both the ladder-index and decimetre forms
    /// the file stores — see [`BandTag`].
    pub tag: BandTag,
    pub components: Components,
    pub portals: Vec<Portal>,
    pub shortcuts: Vec<Shortcut>,
    /// Landmark table for this band. Empty when the band has no portals or the artifact
    /// has no [`super::format::SectionKind::Landmarks`] section; a caller then falls
    /// back to the straight-line lower bound.
    pub landmarks: BandLandmarks,
}

impl BandTopology {
    /// This band in metres, as [`BAND_LADDER_M`] states it. `None` when no rung of this
    /// build's ladder has the tag's `band_index`.
    ///
    /// [`BAND_LADDER_M`]: super::field::BAND_LADDER_M
    pub fn band_m(&self) -> Option<f64> {
        BAND_LADDER_M.get(self.tag.band_index as usize).copied()
    }
}

/// A whole region's artifact, in memory: the spatial field, every band's topology in
/// [`BAND_LADDER_M`] order, and the region-level hazard rings and directional semantics.
///
/// [`BAND_LADDER_M`]: super::field::BAND_LADDER_M
#[derive(Debug, Clone)]
pub struct RegionArtifact {
    pub built: BuiltRegion,
    pub bands: Vec<BandTopology>,
    /// The region's hard hazard rings, in world coordinates (positive-area rings add,
    /// negative-area subtract), which [`super::refine::refine_segment`] routes a demoted
    /// crossing against. Empty when the charts carry none or the artifact has no
    /// [`super::format::SectionKind::HazardRings`] section; a caller then derives them
    /// with `routing::artifact::constraints::build`.
    ///
    /// Depth-blind: these are hazards at `required_depth_m = 0.0`, not shoals that block
    /// a deep vessel. See [`region_hazard_rings`].
    pub hazard_rings: Vec<Vec<WorldXy>>,
    /// The region's directional and buoyage semantics: traffic-flow polygons and
    /// classifiable lateral marks, which [`super::query`] consults once per portal.
    /// Empty when the charts carry neither or the artifact has no
    /// [`super::format::SectionKind::Semantics`] section; a caller then derives them
    /// with [`build_directional_semantics`].
    pub directional: DirectionalSemantics,
}

impl RegionArtifact {
    /// This artifact's band at `band_index`, or `None`.
    pub fn band(&self, band_index: u8) -> Option<&BandTopology> {
        self.bands.iter().find(|b| b.tag.band_index == band_index)
    }
}

/// The [`BandTag`] for rung `band_index` of this build's
/// [`BAND_LADDER_M`]. `None` for an index off the end of the ladder.
///
/// [`BAND_LADDER_M`]: super::field::BAND_LADDER_M
pub fn band_tag(band_index: u8) -> Option<BandTag> {
    let band_m = BAND_LADDER_M.get(band_index as usize).copied()?;
    Some(BandTag {
        band_index,
        band_dm: band_to_dm(band_m),
    })
}

/// Which band section a vessel needing `required_m` of water must load:
/// [`super::query::select_band`]'s answer as a ladder index.
/// `select_band_index_agrees_with_select_band` pins the two to each other.
///
/// Bad input (non-finite or negative) answers the deepest band, never the shallowest. A
/// draft between two rungs is answered against the rung above it, so `topology_route`
/// returning `None` does not prove that no route exists.
pub fn select_band_index(required_m: f64) -> u8 {
    let last = (BAND_LADDER_M.len() - 1) as u8;
    if !required_m.is_finite() || required_m < 0.0 {
        return last;
    }
    BAND_LADDER_M
        .iter()
        .position(|&b| b >= required_m)
        .map(|i| i as u8)
        .unwrap_or(last)
}

/// Build one band's topology over an already-built region.
///
/// `None` for a `band_index` off [`BAND_LADDER_M`]'s end — there is no
/// such band to build.
///
/// [`BAND_LADDER_M`]: super::field::BAND_LADDER_M
pub fn build_band_topology(built: &BuiltRegion, band_index: u8) -> Option<BandTopology> {
    let tag = band_tag(band_index)?;
    let band_m = BAND_LADDER_M[band_index as usize];
    let components = label_band(built, band_m);
    let portals = detect_portals(built, &components);
    let shortcuts = build_shortcuts(built, &portals);
    let landmarks = build_band_landmarks(built, &portals);
    Some(BandTopology {
        tag,
        components,
        portals,
        shortcuts,
        landmarks,
    })
}

/// Rough peak heap one [`build_band_topology`] holds per region cell: [`label_band`]'s
/// `u32` column (4) plus the much smaller tables, rounded up to 8. Guessing high only
/// serialises the bands; guessing low can run out of memory.
const BAND_PASS_BYTES_PER_CELL: u64 = 8;

/// Fraction of currently-*available* RAM the band pass may commit to its
/// concurrent per-band working sets. The remainder is headroom for the
/// resident [`BuiltRegion`] SoA, the finished-band labellings that
/// accumulate until the file is written, rayon's stacks, and allocator
/// slack.
const BAND_PASS_MEM_FRACTION: f64 = 0.6;

/// `MemAvailable` from `/proc/meminfo`, in bytes — the kernel's own
/// estimate of what a fresh allocation can get without pushing the
/// machine into swap. `None` off Linux, or if the file can't be
/// read/parsed (callers then keep the ambient pool width unchanged).
fn mem_available_bytes() -> Option<u64> {
    let text = std::fs::read_to_string("/proc/meminfo").ok()?;
    let rest = text.lines().find_map(|l| l.strip_prefix("MemAvailable:"))?;
    let kb: u64 = rest.trim().trim_end_matches("kB").trim().parse().ok()?;
    Some(kb * 1024)
}

/// How many bands [`build_all_bands_reporting`] builds at once: `pool_width`, unless the
/// memory estimate says fewer fit in [`BAND_PASS_MEM_FRACTION`] of free RAM; at least 1.
/// `region_cells` is [`BuiltRegion::depth_min`]`.len()`.
///
/// The output is the same at any concurrency.
fn band_pass_concurrency(region_cells: usize, pool_width: usize) -> usize {
    let ceiling = pool_width.max(1);
    let per_band = (region_cells as u64).saturating_mul(BAND_PASS_BYTES_PER_CELL);
    let Some(avail) = mem_available_bytes() else {
        return ceiling;
    };
    if per_band == 0 {
        return ceiling;
    }
    let budget = (avail as f64 * BAND_PASS_MEM_FRACTION) as u64;
    ((budget / per_band).max(1) as usize).min(ceiling)
}

/// Every band of [`BAND_LADDER_M`], in ladder order, built in parallel. The bands are
/// independent and order is preserved, so the result is identical to a serial build.
///
/// [`BAND_LADDER_M`]: super::field::BAND_LADDER_M
pub fn build_all_bands(built: &BuiltRegion) -> Vec<BandTopology> {
    build_all_bands_reporting(built, None)
}

/// [`build_all_bands`] that also drives a [`BuildProgress`] sink, with one `report` as
/// each band finishes (out of ladder order).
///
/// Concurrency is capped by [`band_pass_concurrency`]: each pass allocates an `O(region
/// cells)` column, so on a national set all ten at once would not fit. Below the pool
/// width the sweep runs in a scoped pool of that size.
pub fn build_all_bands_reporting(
    built: &BuiltRegion,
    prog: Option<&dyn BuildProgress>,
) -> Vec<BandTopology> {
    use rayon::prelude::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    let total = BAND_LADDER_M.len() as u64;
    let region_cells = built.depth_min.len();
    // What the ambient rayon pool would give this ten-item sweep; the memory cap only
    // lowers it.
    let pool_width = rayon::current_num_threads().min(BAND_LADDER_M.len()).max(1);
    let concurrency = band_pass_concurrency(region_cells, pool_width);
    let done = AtomicU64::new(0);
    if let Some(p) = prog {
        p.report(
            "band topology",
            0,
            total,
            Some(&format!(
                "{total} depth bands, {concurrency} at a time ({region_cells} cells/band)"
            )),
        );
    }

    // Fire the per-band progress `report` (out of ladder order under
    // rayon — the `done` count is an atomic and the bar tolerates it).
    let report_band = |bt: &Option<BandTopology>, i: usize| {
        if let Some(p) = prog {
            let n = done.fetch_add(1, Ordering::Relaxed) + 1;
            let note = bt.as_ref().map(|b| {
                format!(
                    "band {} m: {} components, {} portals, {} shortcuts",
                    BAND_LADDER_M[i],
                    b.components.count,
                    b.portals.len(),
                    b.shortcuts.len()
                )
            });
            p.report("band topology", n, total, note.as_deref());
        }
    };

    // Ladder order is fixed by the index, so the result is the same for any
    // `concurrency`.
    let sweep = || {
        (0..BAND_LADDER_M.len())
            .into_par_iter()
            .map(|i| {
                let bt = build_band_topology(built, i as u8);
                report_band(&bt, i);
                bt
            })
            .collect::<Vec<Option<BandTopology>>>()
    };

    let built_bands = if concurrency >= pool_width {
        // No memory cap: run on the ambient pool.
        sweep()
    } else {
        // If a narrower pool cannot be built (thread-spawn failure), fall back to the
        // ambient one rather than panic across the pyo3 boundary after minutes of work.
        match rayon::ThreadPoolBuilder::new()
            .num_threads(concurrency)
            .thread_name(|i| format!("mivnav-band-{i}"))
            .build()
        {
            Ok(pool) => pool.install(sweep),
            Err(_) => sweep(),
        }
    };

    built_bands.into_iter().flatten().collect()
}

/// [`build_region`] plus [`build_all_bands`]: everything that goes into a `.mivnav`,
/// in memory. `catzoc_mode` is a survey-confidence policy for the whole artifact, not a
/// property of any vessel.
pub fn build_artifact(
    cells: &[Cell],
    region_extent: Extent,
    catzoc_mode: CatzocMode,
) -> RegionArtifact {
    build_artifact_reporting(cells, region_extent, catzoc_mode, None)
}

/// [`build_artifact`] that also drives a [`BuildProgress`] sink through
/// the refine passes and the ten-band topology sweep. The build output
/// is identical with or without the sink.
pub fn build_artifact_reporting(
    cells: &[Cell],
    region_extent: Extent,
    catzoc_mode: CatzocMode,
    prog: Option<&dyn BuildProgress>,
) -> RegionArtifact {
    let built = build_region_impl(cells, region_extent, catzoc_mode, true, prog);
    let bands = build_all_bands_reporting(&built, prog);
    let hazard_rings = region_hazard_rings(cells, catzoc_mode);
    let directional = build_directional_semantics(cells);
    RegionArtifact {
        built,
        bands,
        hazard_rings,
        directional,
    }
}

/// The region's hard hazard rings, for [`super::refine::refine_segment`]. Built from
/// [`constraints::build`] at the same vessel-neutral params [`build_region`] uses.
///
/// Only [`constraints::ArtifactConstraints::hard`] is taken. Unsurveyed water is left
/// out, because blocking it would make refinement decline where a graced route exists.
/// Rings are unioned without authority resolution, which errs toward blocking.
///
/// # Safety note: depth-blind
///
/// `required_depth_m` is `0.0` here, so a shoal that blocks a deep vessel is not in this
/// set. A caller that refines against only these rings can route a deep vessel across a
/// shoal; see [`super::refine`]'s module docs for what must be added.
pub fn region_hazard_rings(cells: &[Cell], catzoc_mode: CatzocMode) -> Vec<Vec<WorldXy>> {
    let refs: Vec<&Cell> = cells.iter().collect();
    region_hazard_rings_refs(&refs, catzoc_mode)
}

/// [`region_hazard_rings`] over borrowed cells (the bounded build's form).
pub fn region_hazard_rings_refs(cells: &[&Cell], catzoc_mode: CatzocMode) -> Vec<Vec<WorldXy>> {
    if cells.is_empty() {
        return Vec::new();
    }
    let params = ConstraintParams {
        required_depth_m: 0.0,
        avoid_depth_m: 0.0,
        soft_prefer_depth_m: 0.0,
        required_air_draft_m: 0.0,
        lateral_margin_m: 0.0,
        catzoc_mode,
        allow_restricted_entry: false,
        // Only `.hard` is read below.
        build_charted_depth: false,
        split_depth_band: false,
    };
    constraints::build(cells, &params).hard
}

/// Write every section of `artifact` into an open [`ArtifactWriter`]: the spatial field,
/// the region-level stores, then each band's
/// `Components`/`Portals`/`Topology`/`Landmarks`. Order does not matter to a reader.
///
/// [`build_and_publish_region_streaming`] writes the same bytes without holding all
/// bands. Both use [`write_region_sections`] and [`write_band_sections`].
pub fn write_artifact_body<W: Write + Seek>(
    w: &mut ArtifactWriter<W>,
    artifact: &RegionArtifact,
) -> io::Result<()> {
    let built = &artifact.built;
    // A hand-assembled `RegionArtifact` may have bands that do not match its region,
    // which would only fail later at `load_band`. Debug assertions, because
    // `build_artifact` cannot violate either one.
    debug_assert!(
        {
            let mut seen: Vec<u8> = artifact.bands.iter().map(|b| b.tag.band_index).collect();
            seen.sort_unstable();
            let n = seen.len();
            seen.dedup();
            seen.len() == n
        },
        "two bands share a band_index; only the first would ever be found"
    );
    debug_assert!(
        artifact
            .bands
            .iter()
            .all(|b| b.components.label.len() == built.depth_min.len()),
        "a band's labelling does not cover this region's cells"
    );
    write_region_sections(w, built, &artifact.hazard_rings, &artifact.directional)?;
    for band in &artifact.bands {
        write_band_sections(w, band)?;
    }
    Ok(())
}

/// The non-per-band half of a `.mivnav` body: the spatial field (tile index, the three
/// SoA columns, the boundary stitch) followed by the two region-level stores (the
/// hazard rings and the directional semantics). Shared by [`write_artifact_body`] and
/// [`build_and_publish_region_streaming`] so both write the same bytes.
fn write_region_sections<W: Write + Seek>(
    w: &mut ArtifactWriter<W>,
    built: &BuiltRegion,
    hazard_rings: &[Vec<WorldXy>],
    directional: &DirectionalSemantics,
) -> io::Result<()> {
    w.write_section(SectionKind::TileIndex, &encode_tile_index(&built.tiles))?;
    w.write_section(SectionKind::DepthMin, &encode_u16_column(&built.depth_min))?;
    w.write_section(SectionKind::DepthMax, &encode_u16_column(&built.depth_max))?;
    w.write_section(SectionKind::Flags, &built.flags)?;
    write_region_tail_sections(w, built, hazard_rings, directional)
}

/// The region sections after the three SoA columns: the boundary stitch
/// and the two region-level stores. Shared with the bounded build
/// ([`super::bounded`]), which writes the tile index and columns itself.
pub(super) fn write_region_tail_sections<W: Write + Seek>(
    w: &mut ArtifactWriter<W>,
    built: &BuiltRegion,
    hazard_rings: &[Vec<WorldXy>],
    directional: &DirectionalSemantics,
) -> io::Result<()> {
    w.write_section(SectionKind::BoundaryStitch, &encode_stitch(&built.stitch))?;
    // Written even when empty, so a reader can tell "no hard hazard" from "built without
    // this section".
    w.write_section(SectionKind::HazardRings, &encode_hazard_rings(hazard_rings))?;
    // Written even when empty, for the same reason.
    w.write_section(SectionKind::Semantics, &encode_semantics(directional))?;
    Ok(())
}

/// One band's four sections, each [`BandTag`]-prefixed. Kept adjacent so loading one
/// band reads neighbouring extents. Shared by [`write_artifact_body`] and
/// [`build_and_publish_region_streaming`].
fn write_band_sections<W: Write + Seek>(
    w: &mut ArtifactWriter<W>,
    band: &BandTopology,
) -> io::Result<()> {
    write_band_sections_encoded(
        w,
        band.tag,
        &encode_components(band.tag, &band.components),
        &band.portals,
        &band.shortcuts,
        &band.landmarks,
    )
}

/// [`write_band_sections`] with the components payload already encoded —
/// the bounded build ([`super::bounded`]) run-length encodes a band tile
/// by tile and never holds its per-cell `label` column.
pub(super) fn write_band_sections_encoded<W: Write + Seek>(
    w: &mut ArtifactWriter<W>,
    tag: BandTag,
    components: &[u8],
    portals: &[Portal],
    shortcuts: &[Shortcut],
    landmarks: &BandLandmarks,
) -> io::Result<()> {
    w.write_section(SectionKind::Components, components)?;
    w.write_section(SectionKind::Portals, &encode_portals(tag, portals))?;
    w.write_section(SectionKind::Topology, &encode_shortcuts(tag, shortcuts))?;
    // Written even when empty, for the same reason as the sections above.
    w.write_section(SectionKind::Landmarks, &encode_landmarks(tag, landmarks))?;
    Ok(())
}

/// Publish `artifact` to `path` atomically, at this build's
/// [`ArtifactVersions::CURRENT`], through [`super::format::write_artifact_atomically`].
pub fn publish_artifact(
    path: &Path,
    chart_set: ChartSetIdentity,
    artifact: &RegionArtifact,
) -> io::Result<()> {
    publish_artifact_sealed(path, chart_set, artifact, None)
}

/// [`publish_artifact`], sealed under `key` when one is given
/// ([`super::sealed`]).
pub fn publish_artifact_sealed(
    path: &Path,
    chart_set: ChartSetIdentity,
    artifact: &RegionArtifact,
    key: Option<&ArtifactKey>,
) -> io::Result<()> {
    write_artifact_atomically_sealed(path, chart_set, ArtifactVersions::CURRENT, key, |w| {
        write_artifact_body(w, artifact)
    })
}

/// Build the region and every band from `cells`, publish the `.mivnav` at `path`, and
/// return what was built. [`BuiltRegion::report`] is only available here;
/// [`load_region`] cannot recover it.
pub fn build_and_publish_region(
    path: &Path,
    chart_set: ChartSetIdentity,
    cells: &[Cell],
    region_extent: Extent,
    catzoc_mode: CatzocMode,
) -> io::Result<RegionArtifact> {
    build_and_publish_region_reporting(path, chart_set, cells, region_extent, catzoc_mode, None)
}

/// [`build_and_publish_region`] that also drives a [`BuildProgress`] sink. The published
/// bytes are identical with or without it.
pub fn build_and_publish_region_reporting(
    path: &Path,
    chart_set: ChartSetIdentity,
    cells: &[Cell],
    region_extent: Extent,
    catzoc_mode: CatzocMode,
    prog: Option<&dyn BuildProgress>,
) -> io::Result<RegionArtifact> {
    let artifact = build_artifact_reporting(cells, region_extent, catzoc_mode, prog);
    if let Some(p) = prog {
        p.report("writing artifact", 0, 1, Some("writing .mivnav to disk"));
    }
    publish_artifact(path, chart_set, &artifact)?;
    if let Some(p) = prog {
        p.report("writing artifact", 1, 1, None);
    }
    Ok(artifact)
}

/// What [`build_and_publish_region_streaming`] returns: the [`BuildReport`] plus
/// per-band totals, without the bands themselves.
#[derive(Debug, Clone, Default)]
pub struct StreamedArtifactSummary {
    /// The region phase's report — identical to the `report` field of a
    /// [`RegionArtifact::built`] from the non-streaming path.
    pub report: BuildReport,
    /// Bands written — rungs of [`BAND_LADDER_M`] that produced topology.
    pub bands: u32,
    /// Portals summed over every band written.
    pub portals: u64,
    /// Chain-contracted shortcuts summed over every band written.
    pub shortcuts: u64,
}

/// [`build_and_publish_region_reporting`] in bounded memory:
/// [`super::bounded::build_and_publish_region_bounded`] at the default
/// [`super::bounded::BuildBudget`]. The published bytes are identical.
pub fn build_and_publish_region_streaming(
    path: &Path,
    chart_set: ChartSetIdentity,
    cells: &[Cell],
    region_extent: Extent,
    catzoc_mode: CatzocMode,
    prog: Option<&dyn BuildProgress>,
    key: Option<&ArtifactKey>,
) -> io::Result<StreamedArtifactSummary> {
    let refs: Vec<&Cell> = cells.iter().collect();
    super::bounded::build_and_publish_region_bounded(
        path,
        chart_set,
        &refs,
        region_extent,
        catzoc_mode,
        prog,
        key,
        super::bounded::BuildBudget::default(),
    )
}

/// Build and write one rung of [`BAND_LADDER_M`] at a time over an already-built
/// [`BuiltRegion`], so the finished bands are never all resident. Takes the two
/// region-level stores ([`region_hazard_rings`], [`build_directional_semantics`]) from
/// the caller.
///
/// Bands are built serially, but the output bytes are identical to
/// [`write_artifact_body`] over the equivalent [`RegionArtifact`].
pub fn publish_region_streaming(
    path: &Path,
    chart_set: ChartSetIdentity,
    built: &BuiltRegion,
    hazard_rings: &[Vec<WorldXy>],
    directional: &DirectionalSemantics,
    prog: Option<&dyn BuildProgress>,
    key: Option<&ArtifactKey>,
) -> io::Result<StreamedArtifactSummary> {
    let total = BAND_LADDER_M.len() as u64;
    if let Some(p) = prog {
        p.report(
            "band topology",
            0,
            total,
            Some(&format!(
                "{total} depth bands, one at a time streamed to disk ({} cells/band)",
                built.depth_min.len()
            )),
        );
    }

    let mut bands = 0u32;
    let mut portals = 0u64;
    let mut shortcuts = 0u64;
    write_artifact_atomically_sealed(path, chart_set, ArtifactVersions::CURRENT, key, |w| {
        write_region_sections(w, built, hazard_rings, directional)?;
        for band_index in 0..BAND_LADDER_M.len() as u8 {
            // Always `Some`: the index never runs off the ladder.
            let Some(band) = build_band_topology(built, band_index) else {
                continue;
            };
            write_band_sections(w, &band)?;
            bands += 1;
            portals += band.portals.len() as u64;
            shortcuts += band.shortcuts.len() as u64;
            if let Some(p) = prog {
                // The same note text as `build_all_bands_reporting`;
                // `test_routing_mivnav.py` reads it.
                p.report(
                    "band topology",
                    u64::from(band_index) + 1,
                    total,
                    Some(&format!(
                        "band {} m: {} components, {} portals, {} shortcuts",
                        BAND_LADDER_M[band_index as usize],
                        band.components.count,
                        band.portals.len(),
                        band.shortcuts.len()
                    )),
                );
            }
            // `band` is dropped here, before the next one allocates its labelling.
        }
        if let Some(p) = prog {
            p.report("writing artifact", 0, 1, Some("writing .mivnav to disk"));
        }
        Ok(())
    })?;
    if let Some(p) = prog {
        p.report("writing artifact", 1, 1, None);
    }

    // Every rung must produce a band; the backend's `MivnavBuildReport` relies on that.
    debug_assert_eq!(bands as usize, BAND_LADDER_M.len());

    Ok(StreamedArtifactSummary {
        report: built.report,
        bands,
        portals,
        shortcuts,
    })
}

// ---------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------

fn missing(kind: SectionKind) -> FormatError {
    FormatError::Format(format!("artifact has no {kind:?} section"))
}

fn undecodable(what: &str) -> FormatError {
    FormatError::Format(format!("{what} section is malformed"))
}

/// Total cells in `tiles`, or `None` on an overflow no real region can
/// reach but a corrupted tile index can claim.
fn total_cells(tiles: &[TileEntry]) -> Option<usize> {
    tiles
        .iter()
        .try_fold(0usize, |acc, t| acc.checked_add(t.cell_count()))
}

/// Check that `tiles`' `payload_offset`s are what [`build_region`] writes: an in-order,
/// gap-free, overlap-free partition of the SoA columns. Returns the total cell count.
///
/// `payload_offset` comes unvalidated from the file, and [`super::bands::navigable_at`]
/// indexes the columns with it directly, so a bad offset would be an out-of-bounds
/// panic. The exact partition is checked, not just that each tile fits, because two
/// tiles sharing a range would silently report one tile's depths for the other.
fn check_payload_partition(tiles: &[TileEntry]) -> Result<usize, FormatError> {
    let mut at = 0usize;
    for (i, t) in tiles.iter().enumerate() {
        if t.payload_offset != at as u64 {
            return Err(FormatError::Format(format!(
                "tile index is not a contiguous payload partition: tile {i} claims offset {}, \
                 the tiles before it end at {at}",
                t.payload_offset
            )));
        }
        at = at
            .checked_add(t.cell_count())
            .ok_or_else(|| FormatError::Format("tile index cell count overflows".to_string()))?;
    }
    Ok(at)
}

/// Rebuild the spatial field out of a `.mivnav`: everything [`build_region`] produces
/// except its [`super::build::BuildReport`] (see the module docs).
///
/// Every length is checked against the tile index: a column of the wrong length would
/// silently return a neighbouring tile's depths. That check also bounds the claimed cell
/// count, which [`load_band`] passes to [`decode_components`].
pub fn load_region(reader: &ArtifactReader<'_>) -> Result<BuiltRegion, FormatError> {
    load_region_impl(reader, true)
}

/// [`load_region`] for the query side: the tile index and boundary stitch with the same
/// checks, but the per-cell columns left empty, because no route query reads them from
/// here and they are gigabytes on a national set. Pair with [`load_band_for_query`],
/// never [`load_band`], which cross-checks the columns.
pub fn load_region_lattice(reader: &ArtifactReader<'_>) -> Result<BuiltRegion, FormatError> {
    load_region_impl(reader, false)
}

fn load_region_impl(
    reader: &ArtifactReader<'_>,
    with_columns: bool,
) -> Result<BuiltRegion, FormatError> {
    let tiles = decode_tile_index(
        &reader
            .find_section(SectionKind::TileIndex)?
            .ok_or_else(|| missing(SectionKind::TileIndex))?,
    )
    .ok_or_else(|| undecodable("tile index"))?;
    // Both the total and the per-tile partition; see `check_payload_partition`.
    let cells = check_payload_partition(&tiles)?;

    // The per-cell columns: on the query side only length-checked from the section
    // table, decoded only when asked for.
    let column_entry = |kind: SectionKind, name: &str, width: usize| {
        let entry = reader.section_entry(kind).ok_or_else(|| missing(kind))?;
        if entry.len != cells as u64 * width as u64 {
            return Err(FormatError::Format(format!(
                "{name} column is {} bytes, {} expected for {} tiles",
                entry.len,
                cells.saturating_mul(width),
                tiles.len()
            )));
        }
        Ok(entry)
    };
    let column = |kind: SectionKind, name: &str| -> Result<Vec<u16>, FormatError> {
        let entry = column_entry(kind, name, 2)?;
        if !with_columns {
            return Ok(Vec::new());
        }
        decode_u16_column(&reader.section_bytes(entry)?, cells).ok_or_else(|| {
            FormatError::Format(format!(
                "{name} column is {} bytes, {} expected for {} tiles",
                entry.len,
                cells.saturating_mul(2),
                tiles.len()
            ))
        })
    };
    let depth_min = column(SectionKind::DepthMin, "depth_min")?;
    let depth_max = column(SectionKind::DepthMax, "depth_max")?;
    let flags_entry = column_entry(SectionKind::Flags, "flags", 1)?;
    let flags = if with_columns {
        reader.section_bytes(flags_entry)?.into_owned()
    } else {
        Vec::new()
    };

    let stitch = decode_stitch(
        &reader
            .find_section(SectionKind::BoundaryStitch)?
            .ok_or_else(|| missing(SectionKind::BoundaryStitch))?,
    )
    .ok_or_else(|| undecodable("boundary stitch"))?;

    Ok(BuiltRegion {
        tiles,
        depth_min,
        depth_max,
        flags,
        stitch,
        report: Default::default(),
    })
}

/// Load one band's [`BandTopology`] out of a `.mivnav`, for a region already loaded by
/// [`load_region`].
///
/// `built` supplies the cell count that bounds [`decode_components`]' allocation. It is
/// checked against `built.flags.len()`, a real buffer, so an untrusted count cannot turn
/// into an allocation.
///
/// All sections must carry the `band_dm` this build's [`BAND_LADDER_M`] gives for
/// `band_index`; a mismatch is an error naming both values. A stale artifact still
/// opens, and reading its band anyway would answer a draft question against the wrong
/// depth.
///
/// [`BAND_LADDER_M`]: super::field::BAND_LADDER_M
pub fn load_band(
    reader: &ArtifactReader<'_>,
    built: &BuiltRegion,
    band_index: u8,
) -> Result<BandTopology, FormatError> {
    load_band_impl(reader, built, band_index, true)
}

/// [`load_band`] for the query side, over a [`load_region_lattice`] region: same
/// validation, but the components are checked without expanding the per-cell `label`
/// ([`decode_components_count`]), so the returned [`Components`] has the real `count`
/// and an empty `label`.
pub fn load_band_for_query(
    reader: &ArtifactReader<'_>,
    built: &BuiltRegion,
    band_index: u8,
) -> Result<BandTopology, FormatError> {
    load_band_impl(reader, built, band_index, false)
}

fn load_band_impl(
    reader: &ArtifactReader<'_>,
    built: &BuiltRegion,
    band_index: u8,
    expand_labels: bool,
) -> Result<BandTopology, FormatError> {
    let expect = band_tag(band_index).ok_or_else(|| {
        FormatError::Format(format!(
            "band {band_index} is outside this build's {}-rung ladder",
            BAND_LADDER_M.len()
        ))
    })?;

    // `band_sections` already parsed the tag, so it is not parsed again here.
    let section = |kind: SectionKind| -> Result<Cow<'_, [u8]>, FormatError> {
        let (tag, entry) = reader
            .band_sections(kind)?
            .into_iter()
            .find(|(t, _)| t.band_index == band_index)
            .ok_or_else(|| {
                FormatError::Format(format!(
                    "artifact has no {kind:?} section for band {band_index}"
                ))
            })?;
        if tag.band_dm != expect.band_dm {
            return Err(FormatError::Format(format!(
                "{kind:?} section for band {band_index} was built at {} dm, this build's ladder \
                 puts that band at {} dm (a band_ladder_version mismatch)",
                tag.band_dm, expect.band_dm
            )));
        }
        reader.section_bytes(entry)
    };

    let cells = total_cells(&built.tiles)
        .ok_or_else(|| undecodable("tile index (cell count overflows)"))?;
    let components = if expand_labels {
        // Bounds the allocation below by a real, materialised buffer.
        if cells != built.flags.len() {
            return Err(FormatError::Format(format!(
                "region's tile index claims {cells} cells but its flags column holds {}",
                built.flags.len()
            )));
        }
        decode_components(&section(SectionKind::Components)?, cells)
    } else {
        // Allocates nothing per cell, so the partition-checked count is enough.
        decode_components_count(&section(SectionKind::Components)?, cells)
    }
    .ok_or_else(|| undecodable("components"))?;
    let portals =
        decode_portals(&section(SectionKind::Portals)?).ok_or_else(|| undecodable("portals"))?;
    let shortcuts = decode_shortcuts(&section(SectionKind::Topology)?)
        .ok_or_else(|| undecodable("topology"))?;

    // An absent landmark table is not an error: the caller falls back to the
    // straight-line lower bound. A present one gets the same checks as the sections
    // above.
    let landmarks = match reader
        .band_sections(SectionKind::Landmarks)?
        .into_iter()
        .find(|(t, _)| t.band_index == band_index)
    {
        Some((tag, entry)) => {
            if tag.band_dm != expect.band_dm {
                return Err(FormatError::Format(format!(
                    "Landmarks section for band {band_index} was built at {} dm, this build's \
                     ladder puts that band at {} dm (a band_ladder_version mismatch)",
                    tag.band_dm, expect.band_dm
                )));
            }
            decode_landmarks(&reader.section_bytes(entry)?)
                .ok_or_else(|| undecodable("landmarks"))?
        }
        None => BandLandmarks::default(),
    };

    Ok(BandTopology {
        tag: expect,
        components,
        portals,
        shortcuts,
        landmarks,
    })
}

/// [`load_region`] plus every band of this build's ladder, the mirror of
/// [`build_artifact`]. For round-trip checks and diagnostics: all ten labellings take 40
/// bytes per cell. A route request loads only one band at [`select_band_index`].
pub fn load_artifact(reader: &ArtifactReader<'_>) -> Result<RegionArtifact, FormatError> {
    let built = load_region(reader)?;
    let mut bands = Vec::with_capacity(BAND_LADDER_M.len());
    for band_index in 0..BAND_LADDER_M.len() as u8 {
        bands.push(load_band(reader, &built, band_index)?);
    }
    let hazard_rings = load_hazard_rings(reader)?;
    let directional = load_semantics(reader)?;
    Ok(RegionArtifact {
        built,
        bands,
        hazard_rings,
        directional,
    })
}

/// The pre-clipped hazard rings of a `.mivnav` ([`SectionKind::HazardRings`]).
///
/// `Ok(vec![])` when the section is absent; the caller then derives the rings with
/// `routing::artifact::constraints::build`. `Err` only on a structurally impossible
/// payload.
///
/// [`SectionKind::HazardRings`]: super::format::SectionKind::HazardRings
pub fn load_hazard_rings(reader: &ArtifactReader<'_>) -> Result<Vec<Vec<WorldXy>>, FormatError> {
    match reader.find_section(SectionKind::HazardRings)? {
        None => Ok(Vec::new()),
        Some(bytes) => decode_hazard_rings(&bytes).ok_or_else(|| undecodable("hazard rings")),
    }
}

// ---------------------------------------------------------------------------
// Hazard-ring section payload
// ---------------------------------------------------------------------------

/// Serialize a signed ring set as the [`SectionKind::HazardRings`]
/// payload.
///
/// ```text
/// off  len  field
///   0    4  ring_count  u32
///  then ring_count times:
///   0    4  point_count u32
///   4  8*n  points: i32 x LE, i32 y LE  (World coordinates)
/// ```
///
/// Ring winding is preserved verbatim — [`super::refine`] reads the set
/// with `routing::visibility::visible`, whose nonzero-winding test needs
/// the original signs.
///
/// [`SectionKind::HazardRings`]: super::format::SectionKind::HazardRings
pub fn encode_hazard_rings(rings: &[Vec<WorldXy>]) -> Vec<u8> {
    let points: usize = rings.iter().map(|r| r.len()).sum();
    let mut out = Vec::with_capacity(4 + rings.len() * 4 + points * 8);
    out.extend_from_slice(&(rings.len() as u32).to_le_bytes());
    for ring in rings {
        out.extend_from_slice(&(ring.len() as u32).to_le_bytes());
        for p in ring {
            out.extend_from_slice(&p.x.to_le_bytes());
            out.extend_from_slice(&p.y.to_le_bytes());
        }
    }
    out
}

/// Parse a [`SectionKind::HazardRings`] payload. `None` on a short header, a
/// `point_count` the remaining bytes cannot hold, or trailing bytes after the last ring
/// (a writer/reader disagreement).
///
/// [`SectionKind::HazardRings`]: super::format::SectionKind::HazardRings
pub fn decode_hazard_rings(bytes: &[u8]) -> Option<Vec<Vec<WorldXy>>> {
    let ring_count = u32::from_le_bytes(bytes.get(..4)?.try_into().unwrap()) as usize;
    let mut at = 4usize;
    let mut rings = Vec::with_capacity(ring_count.min(4096));
    for _ in 0..ring_count {
        let point_count = u32::from_le_bytes(bytes.get(at..at + 4)?.try_into().unwrap()) as usize;
        at += 4;
        let span = point_count.checked_mul(8)?;
        let end = at.checked_add(span)?;
        let raw = bytes.get(at..end)?;
        let ring: Vec<WorldXy> = raw
            .chunks_exact(8)
            .map(|c| {
                WorldXy::new(
                    i32::from_le_bytes(c[0..4].try_into().unwrap()),
                    i32::from_le_bytes(c[4..8].try_into().unwrap()),
                )
            })
            .collect();
        rings.push(ring);
        at = end;
    }
    if at != bytes.len() {
        return None;
    }
    Some(rings)
}

// ---------------------------------------------------------------------------
// Directional and buoyage semantics section payload
// ---------------------------------------------------------------------------

/// The directional and buoyage semantics of a `.mivnav` ([`SectionKind::Semantics`]).
///
/// Empty when the section is absent; the caller then derives them with
/// [`build_directional_semantics`]. `Err` only on a structurally impossible payload.
///
/// [`SectionKind::Semantics`]: super::format::SectionKind::Semantics
pub fn load_semantics(reader: &ArtifactReader<'_>) -> Result<DirectionalSemantics, FormatError> {
    match reader.find_section(SectionKind::Semantics)? {
        None => Ok(DirectionalSemantics::default()),
        Some(bytes) => decode_semantics(&bytes).ok_or_else(|| undecodable("directional semantics")),
    }
}

/// Serialize [`DirectionalSemantics`] as the [`SectionKind::Semantics`]
/// payload.
///
/// ```text
/// off  len  field
///   0    4  flow_zone_count  u32
///  then flow_zone_count times:
///   0    8  orient_deg       f64 LE (IEEE-754 bits)
///   8    4  ring_count       u32
///  then ring_count times:
///   0    4  point_count      u32
///   4  8*n  points: i32 x LE, i32 y LE   (World coordinates)
///  then:
///   0    4  mark_count       u32
///  then mark_count times:
///   0    4  x                i32 LE
///   4    4  y                i32 LE
///   8    1  side             u8  (0 = Port, 1 = Starboard)
/// ```
///
/// [`SectionKind::Semantics`]: super::format::SectionKind::Semantics
pub fn encode_semantics(sem: &DirectionalSemantics) -> Vec<u8> {
    let mut out = Vec::new();
    out.extend_from_slice(&(sem.flow_zones.len() as u32).to_le_bytes());
    for zone in &sem.flow_zones {
        out.extend_from_slice(&zone.orient_deg.to_le_bytes());
        out.extend_from_slice(&(zone.rings.len() as u32).to_le_bytes());
        for ring in &zone.rings {
            out.extend_from_slice(&(ring.len() as u32).to_le_bytes());
            for p in ring {
                out.extend_from_slice(&p.x.to_le_bytes());
                out.extend_from_slice(&p.y.to_le_bytes());
            }
        }
    }
    out.extend_from_slice(&(sem.marks.len() as u32).to_le_bytes());
    for m in &sem.marks {
        out.extend_from_slice(&m.pos.x.to_le_bytes());
        out.extend_from_slice(&m.pos.y.to_le_bytes());
        out.push(match m.side {
            LateralSide::Port => 0,
            LateralSide::Starboard => 1,
        });
    }
    out
}

/// Parse a [`SectionKind::Semantics`] payload. `None` on a short header, a count the
/// remaining bytes cannot hold, an unknown `side` byte, or trailing bytes after the last
/// mark (a writer/reader disagreement).
///
/// [`SectionKind::Semantics`]: super::format::SectionKind::Semantics
pub fn decode_semantics(bytes: &[u8]) -> Option<DirectionalSemantics> {
    let u32_at = |b: &[u8], at: usize| -> Option<usize> {
        Some(u32::from_le_bytes(b.get(at..at + 4)?.try_into().unwrap()) as usize)
    };
    let i32_at = |b: &[u8], at: usize| -> Option<i32> {
        Some(i32::from_le_bytes(b.get(at..at + 4)?.try_into().unwrap()))
    };

    let zone_count = u32_at(bytes, 0)?;
    let mut at = 4usize;
    let mut flow_zones = Vec::with_capacity(zone_count.min(4096));
    for _ in 0..zone_count {
        let orient_deg = f64::from_le_bytes(bytes.get(at..at + 8)?.try_into().unwrap());
        at += 8;
        let ring_count = u32_at(bytes, at)?;
        at += 4;
        let mut rings = Vec::with_capacity(ring_count.min(4096));
        for _ in 0..ring_count {
            let point_count = u32_at(bytes, at)?;
            at += 4;
            let span = point_count.checked_mul(8)?;
            let end = at.checked_add(span)?;
            let raw = bytes.get(at..end)?;
            rings.push(
                raw.chunks_exact(8)
                    .map(|c| {
                        WorldXy::new(
                            i32::from_le_bytes(c[0..4].try_into().unwrap()),
                            i32::from_le_bytes(c[4..8].try_into().unwrap()),
                        )
                    })
                    .collect(),
            );
            at = end;
        }
        flow_zones.push(FlowZone { rings, orient_deg });
    }

    let mark_count = u32_at(bytes, at)?;
    at += 4;
    let mut marks = Vec::with_capacity(mark_count.min(1 << 16));
    for _ in 0..mark_count {
        let x = i32_at(bytes, at)?;
        let y = i32_at(bytes, at + 4)?;
        let side = match bytes.get(at + 8)? {
            0 => LateralSide::Port,
            1 => LateralSide::Starboard,
            _ => return None,
        };
        marks.push(DirectionalMark {
            pos: WorldXy::new(x, y),
            side,
        });
        at += 9;
    }

    if at != bytes.len() {
        return None;
    }
    Some(DirectionalSemantics { flow_zones, marks })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::coords::lat_lon_to_world;
    use crate::mivnav::query::select_band;
    use crate::mivnav::topology::NO_COMPONENT;
    use crate::model::{AttrValue, CellMeta, Feature, Geometry, Polygon};
    use std::collections::BTreeMap;
    use std::path::PathBuf;

    const LAT: f64 = 54.0;
    const LON: f64 = 11.0;

    /// Temporary directory that cleans up on drop, same helper shape as
    /// `format.rs`'s own tests.
    struct TestDir(PathBuf);
    impl TestDir {
        fn new(tag: &str) -> TestDir {
            let dir = std::env::temp_dir().join(format!(
                "chartcore-mivnav-persist-{tag}-{}",
                std::process::id()
            ));
            std::fs::create_dir_all(&dir).unwrap();
            TestDir(dir)
        }
    }
    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn square(lat: f64, lon: f64, half_side_m: f64) -> Vec<crate::coords::WorldXy> {
        let dlat = half_side_m / 111_320.0;
        let dlon = half_side_m / (111_320.0 * lat.to_radians().cos());
        vec![
            lat_lon_to_world(lat - dlat, lon - dlon),
            lat_lon_to_world(lat - dlat, lon + dlon),
            lat_lon_to_world(lat + dlat, lon + dlon),
            lat_lon_to_world(lat + dlat, lon - dlon),
        ]
    }

    fn area(class: &str, lat: f64, lon: f64, half: f64, attrs: &[(&str, AttrValue)]) -> Feature {
        let mut map = BTreeMap::new();
        for (k, v) in attrs {
            map.insert((*k).to_string(), v.clone());
        }
        Feature::new(
            1,
            class.into(),
            map,
            Some(Geometry::Areas(vec![Polygon {
                outer: square(lat, lon, half),
                holes: vec![],
            }])),
        )
    }

    /// A small region with coverage, a depth range spanning several ladder rungs, and an
    /// obstruction, so the bands differ from each other.
    fn sample_cells() -> Vec<Cell> {
        let features = vec![
            area("M_COVR", LAT, LON, 400.0, &[("CATCOV", AttrValue::Int(1))]),
            area(
                "DEPARE",
                LAT,
                LON,
                350.0,
                &[
                    ("drval1", AttrValue::Float(4.0)),
                    ("drval2", AttrValue::Float(9.0)),
                ],
            ),
            area("LNDARE", LAT, LON, 60.0, &[]),
        ];
        let mut extent = Extent::invalid();
        for f in &features {
            extent.extend(&f.extent);
        }
        vec![Cell {
            meta: CellMeta {
                compilation_scale: 4_000,
                ..CellMeta::default()
            },
            features,
            extent,
        }]
    }

    fn sample_extent() -> Extent {
        Extent::new(
            lat_lon_to_world(LAT, LON - 0.005).x,
            lat_lon_to_world(LAT, LON + 0.005).x,
            lat_lon_to_world(LAT + 0.005, LON).y,
            lat_lon_to_world(LAT - 0.005, LON).y,
        )
    }

    fn identity() -> ChartSetIdentity {
        ChartSetIdentity::new("persist-test", 7)
    }

    /// The sample artifact, built once for the whole module: the ten-band build is too
    /// slow to repeat per test. Nothing mutates it.
    fn artifact() -> &'static RegionArtifact {
        static A: std::sync::OnceLock<RegionArtifact> = std::sync::OnceLock::new();
        A.get_or_init(|| build_artifact(&sample_cells(), sample_extent(), CatzocMode::Off))
    }

    #[test]
    fn band_tags_cover_the_whole_ladder_and_nothing_past_it() {
        for (i, &band_m) in BAND_LADDER_M.iter().enumerate() {
            let tag = band_tag(i as u8).expect("every ladder rung has a tag");
            assert_eq!(tag.band_index, i as u8);
            assert_eq!(tag.band_dm, band_to_dm(band_m));
        }
        assert_eq!(band_tag(BAND_LADDER_M.len() as u8), None);
        assert_eq!(band_tag(u8::MAX), None);
        // Distinct rungs must never collide on the decimetre value, or
        // `load_band`'s own cross-check could accept a section built for
        // a different band.
        let mut dms: Vec<u16> = (0..BAND_LADDER_M.len() as u8)
            .map(|i| band_tag(i).unwrap().band_dm)
            .collect();
        dms.sort_unstable();
        dms.dedup();
        assert_eq!(dms.len(), BAND_LADDER_M.len());
    }

    #[test]
    fn band_pass_concurrency_caps_only_a_huge_region_and_never_leaves_its_bounds() {
        // A tiny region: the memory budget is never the limit, whatever the pool width.
        for width in [1_usize, 3, 8, 10, 16] {
            assert_eq!(band_pass_concurrency(10_000, width), width.max(1));
            // No `/proc/meminfo` (or a huge region) still never exceeds
            // the pool width or drops below 1.
            assert_eq!(band_pass_concurrency(0, width), width.max(1));
            let capped = band_pass_concurrency(usize::MAX / 4, width);
            assert!((1..=width.max(1)).contains(&capped));
        }

        // A region whose one per-band pass dwarfs any plausible budget: with a real
        // budget in hand it serialises to a single band.
        if mem_available_bytes().is_some() {
            let huge = (usize::MAX / BAND_PASS_BYTES_PER_CELL as usize) - 1;
            assert_eq!(band_pass_concurrency(huge, 16), 1);
        }

        // Monotone: a bigger region never gets more concurrency.
        assert!(band_pass_concurrency(usize::MAX / 4, 16) <= band_pass_concurrency(10_000, 16));
    }

    #[test]
    fn mem_available_bytes_parses_this_linux_box_or_is_none_elsewhere() {
        // On Linux MemAvailable is a positive, sane figure. Elsewhere the helper returns
        // None.
        if let Some(b) = mem_available_bytes() {
            assert!(b > 1 << 20, "MemAvailable {b} implausibly small");
        }
    }

    #[test]
    fn select_band_index_agrees_with_select_band() {
        // The two functions must agree on every rung, every midpoint, and out-of-range
        // or bad input.
        let mut probes = vec![f64::NAN, f64::INFINITY, f64::NEG_INFINITY, -5.0, 0.0, 100.0];
        for (i, &b) in BAND_LADDER_M.iter().enumerate() {
            probes.push(b);
            probes.push(b - 0.01);
            if let Some(&next) = BAND_LADDER_M.get(i + 1) {
                probes.push((b + next) / 2.0);
            }
        }
        for p in probes {
            let idx = select_band_index(p);
            assert_eq!(
                BAND_LADDER_M[idx as usize],
                select_band(p),
                "select_band_index({p}) = {idx} disagrees with select_band"
            );
        }
    }

    #[test]
    fn hazard_rings_round_trip_through_their_section_payload() {
        let a = WorldXy::new(10, 20);
        let b = WorldXy::new(-30, 40);
        let c = WorldXy::new(i32::MIN, i32::MAX);
        let rings = vec![vec![a, b, c, WorldXy::new(0, 0)], vec![b, c]];
        let bytes = encode_hazard_rings(&rings);
        assert_eq!(decode_hazard_rings(&bytes), Some(rings));

        // Empty set: a valid, distinct-from-absent 4-byte payload.
        assert_eq!(
            decode_hazard_rings(&encode_hazard_rings(&[])),
            Some(Vec::new())
        );

        // Structurally impossible payloads are refused, never panic.
        assert_eq!(decode_hazard_rings(&[]), None);
        assert_eq!(decode_hazard_rings(&[1, 0, 0]), None); // short header
                                                           // ring_count = 1 but no ring header behind it
        assert_eq!(decode_hazard_rings(&[1, 0, 0, 0]), None);
        // ring_count = 1, point_count = 99, but no points
        let mut truncated = 1u32.to_le_bytes().to_vec();
        truncated.extend_from_slice(&99u32.to_le_bytes());
        assert_eq!(decode_hazard_rings(&truncated), None);
        // trailing bytes after the last ring
        let mut trailing = encode_hazard_rings(&[vec![a, b]]);
        trailing.push(0);
        assert_eq!(decode_hazard_rings(&trailing), None);
    }

    #[test]
    fn directional_semantics_round_trip_through_their_section_payload() {
        let sem = DirectionalSemantics {
            flow_zones: vec![
                FlowZone {
                    rings: vec![vec![
                        WorldXy::new(0, 0),
                        WorldXy::new(100, 0),
                        WorldXy::new(100, 100),
                        WorldXy::new(0, 0),
                    ]],
                    orient_deg: 42.5,
                },
                FlowZone {
                    rings: vec![],
                    orient_deg: -170.0,
                },
            ],
            marks: vec![
                DirectionalMark {
                    pos: WorldXy::new(-5, 7),
                    side: LateralSide::Port,
                },
                DirectionalMark {
                    pos: WorldXy::new(i32::MIN, i32::MAX),
                    side: LateralSide::Starboard,
                },
            ],
        };
        assert_eq!(decode_semantics(&encode_semantics(&sem)), Some(sem));

        // Empty: valid, distinct from an absent section.
        assert_eq!(
            decode_semantics(&encode_semantics(&DirectionalSemantics::default())),
            Some(DirectionalSemantics::default())
        );

        // Structurally impossible payloads are refused, never panic.
        assert_eq!(decode_semantics(&[]), None);
        assert_eq!(decode_semantics(&[0, 0, 0]), None); // short header
        let mut trailing = encode_semantics(&DirectionalSemantics::default());
        trailing.push(0);
        assert_eq!(decode_semantics(&trailing), None);
        // an unknown lateral-side byte
        let mut one_mark = 0u32.to_le_bytes().to_vec(); // zero flow zones
        one_mark.extend_from_slice(&1u32.to_le_bytes()); // one mark
        one_mark.extend_from_slice(&0i32.to_le_bytes());
        one_mark.extend_from_slice(&0i32.to_le_bytes());
        one_mark.push(9); // not 0 or 1
        assert_eq!(decode_semantics(&one_mark), None);
    }

    #[test]
    fn an_artifact_carries_directional_semantics_and_they_survive_the_round_trip() {
        // `sample_cells()` charts no TSS/buoyage, so the built set is empty — but the
        // section is still written (distinct from absent), and
        // `load_artifact`/`load_semantics` must agree.
        let built = artifact();
        let dir = TestDir::new("directional-semantics");
        let path = dir.0.join("region.mivnav");
        publish_artifact(&path, identity(), built).unwrap();
        let reader = ArtifactReader::from_file(&path).unwrap();
        let loaded = load_artifact(&reader).unwrap();
        assert_eq!(loaded.directional, built.directional);
        assert_eq!(load_semantics(&reader).unwrap(), built.directional);
    }

    #[test]
    fn a_built_artifact_carries_real_hard_hazard_rings_and_they_survive_the_round_trip() {
        // `sample_cells()` charts a real LNDARE — a hard block.
        let built = artifact();
        assert!(
            !built.hazard_rings.is_empty(),
            "the fixture's LNDARE must produce at least one hard hazard ring"
        );

        let dir = TestDir::new("hazard-rings");
        let path = dir.0.join("region.mivnav");
        publish_artifact(&path, identity(), built).unwrap();
        let reader = ArtifactReader::from_file(&path).unwrap();
        let loaded = load_artifact(&reader).unwrap();
        assert_eq!(loaded.hazard_rings, built.hazard_rings);
        // The standalone loader agrees with the whole-artifact one.
        assert_eq!(load_hazard_rings(&reader).unwrap(), built.hazard_rings);
    }

    #[test]
    fn an_artifact_written_without_the_hazard_rings_section_loads_with_an_empty_set() {
        // An artifact without the section just carries no rings; it is neither corrupt
        // nor stale.
        let dir = TestDir::new("no-hazard-section");
        let path = dir.0.join("region.mivnav");
        let a = artifact();
        let mut buf = io::Cursor::new(Vec::new());
        let mut w = ArtifactWriter::new(&mut buf).unwrap();
        // Everything write_artifact_body writes except the HazardRings
        // section.
        w.write_section(SectionKind::TileIndex, &encode_tile_index(&a.built.tiles))
            .unwrap();
        w.write_section(
            SectionKind::DepthMin,
            &encode_u16_column(&a.built.depth_min),
        )
        .unwrap();
        w.write_section(
            SectionKind::DepthMax,
            &encode_u16_column(&a.built.depth_max),
        )
        .unwrap();
        w.write_section(SectionKind::Flags, &a.built.flags).unwrap();
        w.write_section(SectionKind::BoundaryStitch, &encode_stitch(&a.built.stitch))
            .unwrap();
        for band in &a.bands {
            w.write_section(
                SectionKind::Components,
                &encode_components(band.tag, &band.components),
            )
            .unwrap();
            w.write_section(
                SectionKind::Portals,
                &encode_portals(band.tag, &band.portals),
            )
            .unwrap();
            w.write_section(
                SectionKind::Topology,
                &encode_shortcuts(band.tag, &band.shortcuts),
            )
            .unwrap();
        }
        w.finish(identity(), ArtifactVersions::CURRENT).unwrap();
        std::fs::write(&path, buf.into_inner()).unwrap();

        let reader = ArtifactReader::from_file(&path).unwrap();
        assert_eq!(
            load_hazard_rings(&reader).unwrap(),
            Vec::<Vec<WorldXy>>::new()
        );
        let loaded = load_artifact(&reader).expect("a section-less artifact still loads");
        assert!(loaded.hazard_rings.is_empty());
    }

    #[test]
    fn build_and_publish_region_publishes_exactly_what_it_returns() {
        // An empty region (one coarse all-no-coverage leaf), to cover the one-call build
        // trigger cheaply; the full round trip is tested below.
        let dir = TestDir::new("publish-driver");
        let path = dir.0.join("empty.mivnav");
        let built =
            build_and_publish_region(&path, identity(), &[], sample_extent(), CatzocMode::Off)
                .expect("publish succeeds");
        assert_eq!(built.bands.len(), BAND_LADDER_M.len());
        assert!(!built.built.tiles.is_empty());

        let reader = ArtifactReader::from_file(&path).expect("published file parses");
        let loaded = load_artifact(&reader).expect("artifact loads");
        assert_eq!(loaded.built.tiles, built.built.tiles);
        assert_eq!(loaded.bands, built.bands);
    }

    #[test]
    fn build_reporting_drives_the_progress_sink_through_every_phase() {
        // The `*_reporting` entry points must call a `BuildProgress` sink for each build
        // phase. An empty region still runs one refine pass, the ten-band sweep and the
        // write.
        #[derive(Default)]
        struct Rec(std::sync::Mutex<Vec<(String, u64, u64)>>);
        impl BuildProgress for Rec {
            fn report(&self, phase: &str, done: u64, total: u64, _note: Option<&str>) {
                self.0.lock().unwrap().push((phase.to_owned(), done, total));
            }
        }

        let dir = TestDir::new("progress-sink");
        let path = dir.0.join("p.mivnav");
        let rec = Rec::default();
        build_and_publish_region_reporting(
            &path,
            identity(),
            &[],
            sample_extent(),
            CatzocMode::Off,
            Some(&rec),
        )
        .expect("publish succeeds");
        let calls = rec.0.into_inner().unwrap();

        let phases: std::collections::BTreeSet<&str> =
            calls.iter().map(|(p, _, _)| p.as_str()).collect();
        assert!(phases.contains("refining tiles"), "{phases:?}");
        assert!(phases.contains("band topology"), "{phases:?}");
        assert!(phases.contains("writing artifact"), "{phases:?}");

        // `done` arrives unordered under `rayon`, so only the set matters: an opening
        // `0`, then every rung `1..=N`.
        let band_done: std::collections::BTreeSet<u64> = calls
            .iter()
            .filter(|(p, _, _)| p == "band topology")
            .map(|(_, d, _)| *d)
            .collect();
        assert_eq!(
            band_done,
            (0..=BAND_LADDER_M.len() as u64).collect(),
            "each of the {} bands should report completion, plus the opening 0",
            BAND_LADDER_M.len()
        );
        assert!(calls
            .iter()
            .filter(|(p, _, _)| p == "band topology")
            .all(|(_, _, total)| *total == BAND_LADDER_M.len() as u64));
        // The write phase both opens (0/1) and closes (1/1).
        assert!(calls.contains(&("writing artifact".to_owned(), 0, 1)));
        assert!(calls.contains(&("writing artifact".to_owned(), 1, 1)));
    }

    #[test]
    fn the_streaming_publish_is_byte_identical_to_the_in_memory_one() {
        // Streaming one band at a time must write the same bytes as building all ten
        // first.
        let dir = TestDir::new("streaming-eq");
        let in_memory = dir.0.join("in-memory.mivnav");
        let streamed = dir.0.join("streamed.mivnav");

        let built = build_artifact(&sample_cells(), sample_extent(), CatzocMode::Off);
        publish_artifact(&in_memory, identity(), &built).unwrap();

        let summary = build_and_publish_region_streaming(
            &streamed,
            identity(),
            &sample_cells(),
            sample_extent(),
            CatzocMode::Off,
            None,
            None,
        )
        .unwrap();

        assert_eq!(
            std::fs::read(&in_memory).unwrap(),
            std::fs::read(&streamed).unwrap(),
            "streamed and in-memory publishes must produce identical files"
        );
        assert_eq!(summary.bands as usize, BAND_LADDER_M.len());
        assert_eq!(summary.report, built.built.report);
        assert_eq!(
            summary.portals,
            built
                .bands
                .iter()
                .map(|b| b.portals.len() as u64)
                .sum::<u64>()
        );
        assert_eq!(
            summary.shortcuts,
            built
                .bands
                .iter()
                .map(|b| b.shortcuts.len() as u64)
                .sum::<u64>()
        );
    }

    #[test]
    fn the_streaming_publish_drives_the_same_progress_phases() {
        // The streamed path must report the same phases as the in-memory one, because
        // the backend reads them (`test_routing_mivnav.py`).
        #[derive(Default)]
        struct Rec(std::sync::Mutex<Vec<(String, u64, u64, Option<String>)>>);
        impl BuildProgress for Rec {
            fn report(&self, phase: &str, done: u64, total: u64, note: Option<&str>) {
                self.0.lock().unwrap().push((
                    phase.to_owned(),
                    done,
                    total,
                    note.map(str::to_owned),
                ));
            }
        }

        let dir = TestDir::new("streaming-progress");
        let path = dir.0.join("p.mivnav");
        let rec = Rec::default();
        build_and_publish_region_streaming(
            &path,
            identity(),
            &[],
            sample_extent(),
            CatzocMode::Off,
            Some(&rec),
            None,
        )
        .unwrap();
        let calls = rec.0.into_inner().unwrap();

        let band_done: std::collections::BTreeSet<u64> = calls
            .iter()
            .filter(|(p, ..)| p == "band topology")
            .map(|(_, d, ..)| *d)
            .collect();
        assert_eq!(
            band_done,
            (0..=BAND_LADDER_M.len() as u64).collect(),
            "each band plus the opening 0 must report"
        );
        assert!(calls.contains(&(
            "writing artifact".to_owned(),
            0,
            1,
            Some("writing .mivnav to disk".to_owned())
        )));
        assert!(calls
            .iter()
            .any(|(p, d, t, _)| p == "writing artifact" && *d == 1 && *t == 1));
        // A per-band note in the exact shape the backend log test keys on:
        // "band <m> m: <c> components, <p> portals, <s> shortcuts".
        let band_notes: Vec<&str> = calls
            .iter()
            .filter_map(|(p, d, _, n)| (p == "band topology" && *d > 0).then_some(n.as_deref()?))
            .collect();
        assert_eq!(band_notes.len(), BAND_LADDER_M.len());
        assert!(band_notes
            .iter()
            .all(|n| n.starts_with("band ") && n.contains(" m:") && n.contains("shortcuts")));
    }

    #[test]
    fn every_band_round_trips_through_a_published_file() {
        let dir = TestDir::new("round-trip");
        let path = dir.0.join("region.mivnav");
        let built = artifact();
        publish_artifact(&path, identity(), built).expect("publish succeeds");

        assert_eq!(built.bands.len(), BAND_LADDER_M.len());

        let reader = ArtifactReader::from_file(&path).expect("published file parses");
        assert!(reader
            .staleness(identity(), &ArtifactVersions::CURRENT)
            .is_none());
        let loaded = load_artifact(&reader).expect("artifact loads");

        // The spatial field comes back identical. The report does not (see the module
        // docs).
        assert_eq!(loaded.built.tiles, built.built.tiles);
        assert_eq!(loaded.built.depth_min, built.built.depth_min);
        assert_eq!(loaded.built.depth_max, built.built.depth_max);
        assert_eq!(loaded.built.flags, built.built.flags);
        assert_eq!(loaded.built.stitch, built.built.stitch);
        assert_eq!(loaded.built.report, Default::default());

        // ...and so does every band's whole topology.
        assert_eq!(loaded.bands, built.bands);

        // Read the tag off the file's own bytes: `load_band` returns the tag it
        // expected, so checking `BandTopology::tag` would prove nothing.
        for (i, kind) in [
            SectionKind::Components,
            SectionKind::Portals,
            SectionKind::Topology,
            SectionKind::Landmarks,
        ]
        .into_iter()
        .flat_map(|k| (0..BAND_LADDER_M.len() as u8).map(move |i| (i, k)))
        {
            let payload = reader
                .find_band_section(kind, i)
                .unwrap()
                .unwrap_or_else(|| panic!("no {kind:?} section for band {i}"));
            assert_eq!(
                BandTag::parse(&payload),
                band_tag(i),
                "the {kind:?} payload for band {i} does not name that band on disk"
            );
        }
        // A band-by-band load agrees with the whole-artifact one.
        for i in 0..BAND_LADDER_M.len() as u8 {
            assert_eq!(
                load_band(&reader, &loaded.built, i).unwrap(),
                loaded.bands[i as usize]
            );
            assert_eq!(loaded.band(i), Some(&loaded.bands[i as usize]));
        }
        // A band past this build's ladder is refused by name, not by an
        // opaque "missing section".
        let err = load_band(&reader, &loaded.built, BAND_LADDER_M.len() as u8).unwrap_err();
        assert!(err.to_string().contains("ladder"), "{err}");
    }

    #[test]
    fn the_query_loaders_keep_everything_but_the_per_cell_columns() {
        let dir = TestDir::new("query-loaders");
        let path = dir.0.join("region.mivnav");
        let built = artifact();
        publish_artifact(&path, identity(), built).expect("publish succeeds");
        let reader = ArtifactReader::from_file(&path).expect("published file parses");

        let full = load_region(&reader).unwrap();
        let lattice = load_region_lattice(&reader).unwrap();
        assert_eq!(lattice.tiles, full.tiles);
        assert_eq!(lattice.stitch, full.stitch);
        assert!(lattice.depth_min.is_empty() && lattice.depth_max.is_empty());
        assert!(lattice.flags.is_empty());

        for i in 0..BAND_LADDER_M.len() as u8 {
            let want = load_band(&reader, &full, i).unwrap();
            let got = load_band_for_query(&reader, &lattice, i).unwrap();
            assert_eq!(got.components.count, want.components.count, "band {i}");
            assert!(got.components.label.is_empty(), "band {i}");
            assert_eq!(got.portals, want.portals, "band {i}");
            assert_eq!(got.shortcuts, want.shortcuts, "band {i}");
            assert_eq!(got.landmarks, want.landmarks, "band {i}");
            assert_eq!(got.tag, want.tag, "band {i}");
        }
        let err = load_band_for_query(&reader, &lattice, BAND_LADDER_M.len() as u8).unwrap_err();
        assert!(err.to_string().contains("ladder"), "{err}");
    }

    #[test]
    fn the_bands_really_differ_so_the_round_trip_is_not_comparing_ten_copies() {
        // The bands must differ, or `every_band_round_trips_through_a_published_file`
        // would pass with the band tag ignored.
        let artifact = artifact();
        let first = &artifact.bands[0].components;
        assert!(
            artifact
                .bands
                .iter()
                .any(|b| &b.components != first || b.portals != artifact.bands[0].portals),
            "the fixture must produce bands that differ from one another"
        );
    }

    #[test]
    fn a_deeper_band_is_never_navigable_where_a_shallower_one_is_not() {
        // A deeper draft can only exclude cells, so no band may label a cell the
        // shallowest band left unlabelled.
        let artifact = artifact();
        let shallow = &artifact.bands[0].components;
        for band in &artifact.bands[1..] {
            for (i, &label) in band.components.label.iter().enumerate() {
                if label != NO_COMPONENT {
                    assert_ne!(
                        shallow.label[i],
                        NO_COMPONENT,
                        "cell {i} is navigable at {:?} m but not at {} m",
                        band.band_m(),
                        BAND_LADDER_M[0]
                    );
                }
            }
        }
    }

    #[test]
    fn a_missing_or_truncated_section_is_an_error_not_a_panic() {
        let dir = TestDir::new("truncated");
        let path = dir.0.join("region.mivnav");
        publish_artifact(&path, identity(), artifact()).unwrap();
        let bytes = std::fs::read(&path).unwrap();

        // A file with only the header and no sections at all.
        let mut empty = io::Cursor::new(Vec::new());
        ArtifactWriter::new(&mut empty)
            .unwrap()
            .finish(identity(), ArtifactVersions::CURRENT)
            .unwrap();
        let empty = empty.into_inner();
        let reader = ArtifactReader::from_slice(&empty).unwrap();
        assert!(load_region(&reader).is_err());

        // One section payload at a time, every byte flipped to 0xFF: a decode must
        // return an error, never panic. Only band 0 is loaded, to keep this to one load
        // per corruption.
        let reader = ArtifactReader::from_slice(&bytes).unwrap();
        let built = load_region(&reader).unwrap();
        let mut corrupted_sections = 0;
        for entry in reader.sections() {
            let mut corrupt = bytes.clone();
            for b in &mut corrupt[entry.offset as usize..(entry.offset + entry.len) as usize] {
                *b = 0xFF;
            }
            let Ok(reader) = ArtifactReader::from_slice(&corrupt) else {
                continue;
            };
            corrupted_sections += 1;
            // `load_region` only for the sections it reads, to keep the test fast.
            if !matches!(
                entry.kind,
                SectionKind::Components
                    | SectionKind::Portals
                    | SectionKind::Topology
                    | SectionKind::Landmarks
            ) {
                let _ = load_region(&reader);
            }
            let _ = load_band(&reader, &built, 0);
            let _ = load_hazard_rings(&reader);
            let _ = load_semantics(&reader);
        }
        assert_eq!(
            corrupted_sections,
            7 + 4 * BAND_LADDER_M.len(),
            "the sweep must reach every section this build writes \
             (5 spatial + hazard rings + directional semantics + 4 per band)"
        );

        // Truncations of the whole file, ~256 probes spread across it: each must be
        // refused at some layer and never panic. Sampled, because each probe re-decodes
        // the whole tile index and both depth columns.
        for len in (0..bytes.len()).step_by((bytes.len() / 256).max(1)) {
            if let Ok(reader) = ArtifactReader::from_slice(&bytes[..len]) {
                if let Ok(built) = load_region(&reader) {
                    let _ = load_band(&reader, &built, 0);
                }
            }
        }
    }

    #[test]
    fn a_band_section_built_at_a_different_depth_is_refused() {
        // A stale ladder under an artifact that still opens: rewrite band 4's Portals
        // tag to another depth, and the load must refuse it by name.
        let mut buf = io::Cursor::new(Vec::new());
        let mut w = ArtifactWriter::new(&mut buf).unwrap();
        write_artifact_body(&mut w, artifact()).unwrap();
        w.finish(identity(), ArtifactVersions::CURRENT).unwrap();
        let mut bytes = buf.into_inner();

        let reader = ArtifactReader::from_slice(&bytes).unwrap();
        let target = reader
            .sections()
            .find(|e| {
                e.kind == SectionKind::Portals
                    && BandTag::parse(&reader.section_bytes(*e).unwrap())
                        .unwrap()
                        .band_index
                        == 4
            })
            .expect("band 4 has a portals section");
        // The reader borrows `bytes`, which the next line mutates.
        drop(reader);
        let at = target.offset as usize + 2;
        let wrong = band_tag(4).unwrap().band_dm + 5;
        bytes[at..at + 2].copy_from_slice(&wrong.to_le_bytes());

        let reader = ArtifactReader::from_slice(&bytes).unwrap();
        let built = load_region(&reader).unwrap();
        let err = load_band(&reader, &built, 4).unwrap_err();
        let msg = err.to_string();
        assert!(msg.contains("band 4"), "{msg}");
        assert!(msg.contains("band_ladder_version"), "{msg}");
        // Every other band is untouched and still loads.
        for i in [0u8, 3, 5, 9] {
            assert!(load_band(&reader, &built, i).is_ok());
        }
    }

    /// A tile index whose `payload_offset`s do not partition the SoA columns must be
    /// refused, even when the total cell count matches: `bands::navigable_at` indexes
    /// the columns directly and would panic.
    #[test]
    fn a_tile_index_that_does_not_partition_the_columns_is_refused() {
        let artifact = artifact();
        let built = &artifact.built;
        assert!(built.tiles.len() > 1, "the fixture needs several tiles");

        let publish = |tiles: &[TileEntry]| -> Vec<u8> {
            let mut buf = io::Cursor::new(Vec::new());
            let mut w = ArtifactWriter::new(&mut buf).unwrap();
            w.write_section(SectionKind::TileIndex, &encode_tile_index(tiles))
                .unwrap();
            w.write_section(SectionKind::DepthMin, &encode_u16_column(&built.depth_min))
                .unwrap();
            w.write_section(SectionKind::DepthMax, &encode_u16_column(&built.depth_max))
                .unwrap();
            w.write_section(SectionKind::Flags, &built.flags).unwrap();
            w.write_section(SectionKind::BoundaryStitch, &encode_stitch(&built.stitch))
                .unwrap();
            w.finish(identity(), ArtifactVersions::CURRENT).unwrap();
            buf.into_inner()
        };

        // The untampered tiles must load.
        let ok = publish(&built.tiles);
        let reader = ArtifactReader::from_slice(&ok).unwrap();
        assert_eq!(load_region(&reader).unwrap().tiles, built.tiles);

        // 1. An offset far past the end of the columns, which the sum check cannot see.
        let mut past_eof = built.tiles.clone();
        past_eof[0].payload_offset = u64::MAX / 2;
        // 2. Two tiles sharing a payload range: in bounds, but it reports one tile's
        //    depths for another's water.
        let mut aliased = built.tiles.clone();
        aliased[1].payload_offset = aliased[0].payload_offset;
        // 3. A gap: every tile in bounds, none overlapping, but cells
        //    nothing accounts for.
        let mut gapped = built.tiles.clone();
        for t in gapped.iter_mut().skip(1) {
            t.payload_offset += 1;
        }

        for (what, tiles) in [
            ("offset past EOF", past_eof),
            ("two tiles aliased", aliased),
            ("a gap between tiles", gapped),
        ] {
            let bytes = publish(&tiles);
            let reader = ArtifactReader::from_slice(&bytes).unwrap();
            let err = match load_region(&reader) {
                Err(e) => e,
                Ok(_) => panic!("{what}: must be refused"),
            };
            assert!(err.to_string().contains("partition"), "{what}: {err}");
        }
    }

    #[test]
    fn a_region_whose_columns_disagree_with_its_tile_index_is_refused() {
        // A column even one value short silently reads the next tile's depths, so its
        // length must be checked.
        let artifact = artifact();
        for drop_kind in [
            SectionKind::DepthMin,
            SectionKind::DepthMax,
            SectionKind::Flags,
        ] {
            let mut buf = io::Cursor::new(Vec::new());
            let mut w = ArtifactWriter::new(&mut buf).unwrap();
            let built = &artifact.built;
            w.write_section(SectionKind::TileIndex, &encode_tile_index(&built.tiles))
                .unwrap();
            let short_by = |v: &[u16]| encode_u16_column(&v[..v.len() - 1]);
            w.write_section(
                SectionKind::DepthMin,
                &if drop_kind == SectionKind::DepthMin {
                    short_by(&built.depth_min)
                } else {
                    encode_u16_column(&built.depth_min)
                },
            )
            .unwrap();
            w.write_section(
                SectionKind::DepthMax,
                &if drop_kind == SectionKind::DepthMax {
                    short_by(&built.depth_max)
                } else {
                    encode_u16_column(&built.depth_max)
                },
            )
            .unwrap();
            let flags = if drop_kind == SectionKind::Flags {
                &built.flags[..built.flags.len() - 1]
            } else {
                &built.flags[..]
            };
            w.write_section(SectionKind::Flags, flags).unwrap();
            w.write_section(SectionKind::BoundaryStitch, &encode_stitch(&built.stitch))
                .unwrap();
            w.finish(identity(), ArtifactVersions::CURRENT).unwrap();
            let bytes = buf.into_inner();
            let reader = ArtifactReader::from_slice(&bytes).unwrap();
            let err = load_region(&reader).unwrap_err();
            assert!(err.to_string().contains("expected"), "{drop_kind:?}: {err}");
        }
    }
}
