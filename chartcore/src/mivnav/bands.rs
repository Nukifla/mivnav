// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! The depth-interval rule applied per band of [`super::field::BAND_LADDER_M`]: is this
//! cell part of the band's navigable connectivity?
//!
//! A cell is definitely navigable (`depth_min > band`), definitely blocked (`depth_max <
//! band`), or mixed. [`navigable`] lets mixed cells pass and excludes only the provably
//! blocked ones: the topology is an acceleration structure that must not miss a real
//! route, and the exact verifier (`routing::corridor::verify_route_legs`) later checks
//! the real threshold.

use super::field::TileEntry;
use super::format::{DEPTH_NO_COVERAGE, DEPTH_UNIT_DM_PER_M, FLAG_HARD_HAZARD, FLAG_LAND};

/// The `flags` bits that exclude a cell from every band whatever its depth.
///
/// `FLAG_NO_COVERAGE` is deliberately not here: much water outside every `M_COVR` still
/// carries a charted `DEPARE` depth from a coarse overview cell, and blocking it makes
/// inner waters unroutable. Such a cell is navigable when that depth is enough; one with
/// the `DEPTH_NO_COVERAGE` sentinel is blocked by [`navigable_dm`]. `FLAG_RESTRICTED`,
/// `FLAG_OVERHEAD`, `FLAG_TSS` and `FLAG_FAIRWAY` depend on the vessel, which this layer
/// does not know.
const BAND_BLOCKING_FLAGS: u8 = FLAG_LAND | FLAG_HARD_HAZARD;

/// Is one cell (given its own `flags` and `depth_max`) part of `band_m`'s navigable
/// connectivity? See the module docs for why mixed cells pass.
///
/// Converts `band_m` to decimetres on every call. Region sweeps convert once and use
/// [`navigable_dm`]/[`navigable_at`] instead.
#[inline]
pub fn navigable(flags: u8, depth_max_dm: u16, band_m: f64) -> bool {
    navigable_dm(flags, depth_max_dm, band_to_dm(band_m))
}

/// `band_m` (metres) to the same `u16` decimetre unit `depth_max` is
/// already stored in — saturating, mirroring `field::depth_dm`'s own
/// rounding/clamping.
#[inline]
pub fn band_to_dm(band_m: f64) -> u16 {
    // Clamped to one below the sentinel, like `field::depth_dm`: `u16::MAX` is
    // `DEPTH_NO_COVERAGE`, and a band equal to it would make every cell read as
    // unnavigable.
    (band_m * f64::from(DEPTH_UNIT_DM_PER_M))
        .round()
        .clamp(0.0, f64::from(DEPTH_NO_COVERAGE - 1)) as u16
}

/// [`navigable`], against a band already in decimetres — an integer
/// compare, no per-call float division.
#[inline]
pub fn navigable_dm(flags: u8, depth_max_dm: u16, band_dm: u16) -> bool {
    if flags & BAND_BLOCKING_FLAGS != 0 {
        return false;
    }
    // A clear cell should always carry a real depth (`field::depth_columns`); a sentinel
    // here is treated as blocked.
    if depth_max_dm == DEPTH_NO_COVERAGE {
        return false;
    }
    depth_max_dm >= band_dm
}

/// [`navigable_dm`] against a whole region's flat SoA columns
/// (`BuiltRegion::flags`/`depth_max`) at `global` — the index `tile.payload_offset +
/// tile.index(col, row)` used throughout [`super::topology`].
#[inline]
pub fn navigable_at(flags: &[u8], depth_max: &[u16], global: usize, band_dm: u16) -> bool {
    navigable_dm(flags[global], depth_max[global], band_dm)
}

/// The global SoA index of `(col, row)` inside `tile`.
#[inline]
pub fn global_index(tile: &TileEntry, col: u32, row: u32) -> usize {
    tile.payload_offset as usize + tile.index(col, row)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn definitely_blocked_excludes_definitely_navigable_and_mixed_both_pass() {
        // depth_max in decimetres: band 3.0 m -> 30 dm.
        assert!(
            !navigable(0, 29, 3.0),
            "depth_max < band: definitely blocked"
        );
        assert!(
            navigable(0, 30, 3.0),
            "depth_max == band: not LESS than, so not blocked"
        );
        assert!(navigable(0, 100, 3.0), "definitely navigable");
        // Mixed for band 3.0 m: only depth_max is consulted, so a shallow depth_min does
        // not exclude the cell.
        assert!(
            navigable(0, 35, 3.0),
            "depth_max above band despite a hypothetically mixed range"
        );
    }

    #[test]
    fn every_blocking_flag_excludes_regardless_of_depth() {
        for bit in [FLAG_LAND, FLAG_HARD_HAZARD] {
            assert!(
                !navigable(bit, 65000, 1.0),
                "flag {bit:#x} must block even at huge depth"
            );
        }
    }

    #[test]
    fn no_coverage_is_governed_by_charted_depth_now_not_the_flag() {
        use super::super::format::FLAG_NO_COVERAGE;
        // A no-coverage cell with a real charted depth is navigable when deep enough...
        assert!(navigable(FLAG_NO_COVERAGE, 100, 1.0));
        assert!(!navigable(FLAG_NO_COVERAGE, 5, 1.0), "still too shallow");
        // ...but one with the sentinel (no charted depth) is blocked.
        assert!(!navigable(FLAG_NO_COVERAGE, DEPTH_NO_COVERAGE, 1.0));
        assert!(!navigable(0, DEPTH_NO_COVERAGE, 1.0));
    }

    #[test]
    fn non_blocking_flags_never_exclude_on_their_own() {
        use super::super::format::{FLAG_FAIRWAY, FLAG_OVERHEAD, FLAG_RESTRICTED, FLAG_TSS};
        let all = FLAG_FAIRWAY | FLAG_OVERHEAD | FLAG_RESTRICTED | FLAG_TSS;
        assert!(navigable(all, 100, 1.0));
    }

    #[test]
    fn an_extreme_band_saturates_never_collides_with_the_no_coverage_sentinel() {
        // A huge band must clamp one below DEPTH_NO_COVERAGE, not onto it.
        let band_dm = band_to_dm(1_000_000.0);
        assert_ne!(band_dm, DEPTH_NO_COVERAGE);
        assert_eq!(band_dm, DEPTH_NO_COVERAGE - 1);
        // A cell charted at the deepest representable real value must
        // still read navigable against this saturated band.
        assert!(navigable_dm(0, DEPTH_NO_COVERAGE - 1, band_dm));
    }
}
