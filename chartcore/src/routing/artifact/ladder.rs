// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! The resolution ladder: grid resolution is capped by the source chart, not
//! chosen by the router.
//!
//! ```text
//! finest_allowed_cell(region) =
//!     max(
//!         2 m,
//!         compilation_scale / 2000,      # 0.5 mm at scale
//!         catzoc_horizontal(region) / 4  # do not out-resolve the survey
//!     )
//!     snapped up to the next ladder level
//! ```
//!
//! Snapping goes up, never to the nearest: down would claim precision the
//! source does not have. The price is that a coarse grid can close a narrow
//! channel, so a route may be refused but not wrong.

/// The fixed ladder, metres. Uniform within one corridor.
pub const RESOLUTION_LADDER_M: [f64; 9] = [2.0, 4.0, 8.0, 16.0, 32.0, 64.0, 128.0, 256.0, 1024.0];

/// The finest rung at least as coarse as `m`; the top rung when `m` is past
/// it. [`super::search`] decides whether to go off-ladder for a corridor that
/// does not fit its cell budget even there.
pub fn snap_up_to_ladder(m: f64) -> f64 {
    for &rung in &RESOLUTION_LADDER_M {
        if rung >= m {
            return rung;
        }
    }
    RESOLUTION_LADDER_M[RESOLUTION_LADDER_M.len() - 1]
}

/// The next rung strictly coarser than `m`, or `None` at the top of the
/// ladder. [`super::search`] steps a corridor's resolution with it until it
/// fits its cell budget.
pub fn next_coarser_rung(m: f64) -> Option<f64> {
    RESOLUTION_LADDER_M.iter().copied().find(|&rung| rung > m)
}

/// The module docs' formula, ladder-snapped. `compilation_scale` is the
/// chart's scale denominator (1:12 000 → `12_000`); `catzoc_horizontal_m` is
/// the coarsest horizontal figure over the charts consulted
/// (`super::constraints::ArtifactConstraints::catzoc_horizontal_m`).
///
/// A `compilation_scale` of `0` (none recorded) drops out of the `max`.
pub fn finest_allowed_cell_m(compilation_scale: u32, catzoc_horizontal_m: f64) -> f64 {
    let floor_m = RESOLUTION_LADDER_M[0];
    let scale_m = compilation_scale as f64 / 2000.0;
    let survey_m = catzoc_horizontal_m / 4.0;
    snap_up_to_ladder(floor_m.max(scale_m).max(survey_m))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn snapping_up_lands_on_a_real_rung() {
        assert_eq!(snap_up_to_ladder(0.0), 2.0);
        assert_eq!(snap_up_to_ladder(2.0), 2.0);
        assert_eq!(snap_up_to_ladder(2.1), 4.0);
        assert_eq!(snap_up_to_ladder(4.0), 4.0);
        assert_eq!(snap_up_to_ladder(5.0), 8.0);
        assert_eq!(snap_up_to_ladder(12.5), 16.0);
        assert_eq!(snap_up_to_ladder(45.0), 64.0);
        assert_eq!(snap_up_to_ladder(300.0), 1024.0);
        // Past the top rung: clamped, never extrapolated.
        assert_eq!(snap_up_to_ladder(5000.0), 1024.0);
    }

    #[test]
    fn stepping_coarser_walks_the_ladder_and_then_stops() {
        assert_eq!(next_coarser_rung(2.0), Some(4.0));
        assert_eq!(next_coarser_rung(3.0), Some(4.0));
        assert_eq!(next_coarser_rung(256.0), Some(1024.0));
        assert_eq!(next_coarser_rung(1024.0), None);
        assert_eq!(next_coarser_rung(9999.0), None);
    }

    #[test]
    fn compilation_scale_drives_the_choice_at_0_5mm_at_scale() {
        // 1:10 000 -> 5 m -> 8 m: snapped up, not to the nearest rung.
        assert_eq!(finest_allowed_cell_m(10_000, 0.0), 8.0);
        // 1:25 000 -> 12.5 m -> 16 m.
        assert_eq!(finest_allowed_cell_m(25_000, 0.0), 16.0);
        // 1:90 000 -> 45 m -> 64 m.
        assert_eq!(finest_allowed_cell_m(90_000, 0.0), 64.0);
    }

    #[test]
    fn the_2m_floor_holds_for_any_harbour_scale_chart() {
        // 1:2 000 -> 1m, below the ladder's own floor.
        assert_eq!(finest_allowed_cell_m(2_000, 0.0), 2.0);
        assert_eq!(finest_allowed_cell_m(500, 0.0), 2.0);
        // No recorded scale at all contributes no evidence.
        assert_eq!(finest_allowed_cell_m(0, 0.0), 2.0);
    }

    #[test]
    fn catzoc_horizontal_caps_resolution_independently_of_scale() {
        // A harbour-scale chart (which alone would allow 2 m) inside a
        // CATZOC-C zone (500 m horizontal): 500/4 = 125 m -> 128 m rung.
        assert_eq!(finest_allowed_cell_m(2_000, 500.0), 128.0);
        // CATZOC B (50m): 12.5m -> 16m, which now outranks the scale term.
        assert_eq!(finest_allowed_cell_m(10_000, 50.0), 16.0);
        // CATZOC A1 (5m): 1.25m, below the floor — the scale term wins.
        assert_eq!(finest_allowed_cell_m(10_000, 5.0), 8.0);
    }

    #[test]
    fn the_formula_is_a_max_not_a_sum() {
        // Both terms present: the coarser one decides.
        let scale_only = finest_allowed_cell_m(90_000, 0.0);
        let both = finest_allowed_cell_m(90_000, 20.0);
        assert_eq!(scale_only, both);
    }
}
