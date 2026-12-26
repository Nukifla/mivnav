// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! `CATZOC` as a horizontal and a vertical allowance.
//!
//! A zone-of-confidence grade states a position and depth uncertainty: a
//! charted hazard in a CATZOC-C zone may be 500 m from where it is drawn, and
//! a charted depth up to `2.00 m + 5%` shallower than printed.
//! `super::constraints` buffers hard-blocking geometry by
//! [`CatzocAllowance::horizontal_m`] and applies
//! [`CatzocAllowance::effective_depth_m`] before every depth comparison.
//!
//! Where the IHO table gives no figure:
//!
//! - D, U and absent, horizontal: 1000 m, twice C's. Large enough to close a
//!   lot of inshore water at `Full`; `Half`/`DepthOnly`/`Off` exist for that.
//! - D, U and absent, depth: C's figure. Inflating it would reject deep, safe
//!   water on a chart that merely never recorded its survey grade.
//! - No `M_QUAL` at all counts as `U`, not as "no allowance".

/// How much of the allowance gets applied
/// (`RoutingConfig.artifact_catzoc_allowance_mode`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CatzocMode {
    /// Both the horizontal buffer and the depth allowance, at the table's own
    /// figures.
    Full,
    /// Both, halved.
    Half,
    /// The depth allowance only; no horizontal buffering at all. The cheapest
    /// mode by a wide margin, as it does no geometry work.
    DepthOnly,
    /// Neither.
    Off,
}

impl CatzocMode {
    /// Parse the wire value (`RoutingConfig.artifact_catzoc_allowance_mode`'s
    /// `Literal["full", "half", "depth_only", "off"]`). Anything unrecognised
    /// falls back to [`CatzocMode::Full`], the strictest: a typo must not
    /// weaken a safety constraint.
    pub fn parse(s: &str) -> CatzocMode {
        match s {
            "half" => CatzocMode::Half,
            "depth_only" => CatzocMode::DepthOnly,
            "off" => CatzocMode::Off,
            _ => CatzocMode::Full,
        }
    }

    fn horizontal_scale(self) -> f64 {
        match self {
            CatzocMode::Full => 1.0,
            CatzocMode::Half => 0.5,
            CatzocMode::DepthOnly | CatzocMode::Off => 0.0,
        }
    }

    fn depth_scale(self) -> f64 {
        match self {
            CatzocMode::Full | CatzocMode::DepthOnly => 1.0,
            CatzocMode::Half => 0.5,
            CatzocMode::Off => 0.0,
        }
    }
}

/// One CATZOC grade's own allowance, already scaled by a [`CatzocMode`].
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct CatzocAllowance {
    /// Metres of horizontal position uncertainty — buffered onto every
    /// hard-blocking feature that falls inside this zone.
    pub horizontal_m: f64,
    /// Fixed part of the depth allowance, metres.
    pub depth_fixed_m: f64,
    /// Proportional part of the depth allowance, as a fraction of the
    /// charted depth (`0.01` = 1%).
    pub depth_fraction: f64,
}

impl CatzocAllowance {
    /// No allowance at all — what [`CatzocMode::Off`] produces for every
    /// grade, and the identity for [`CatzocAllowance::effective_depth_m`].
    pub const NONE: CatzocAllowance = CatzocAllowance {
        horizontal_m: 0.0,
        depth_fixed_m: 0.0,
        depth_fraction: 0.0,
    };

    /// The charted depth a `required_depth` comparison should use: `charted -
    /// (fixed + fraction × charted)`.
    ///
    /// The proportional term uses the charted depth clamped at zero. A
    /// negative depth is a drying height (`derive::hazards` gives `-15.0` to a
    /// wreck of unknown depth), and without the clamp the percentage would
    /// make it deeper.
    pub fn effective_depth_m(&self, charted_depth_m: f64) -> f64 {
        charted_depth_m - (self.depth_fixed_m + self.depth_fraction * charted_depth_m.max(0.0))
    }
}

/// The base (unscaled) table, keyed by the S-57 `CATZOC` enumeration: `1`=A1,
/// `2`=A2, `3`=B, `4`=C, `5`=D, `6`=U.
fn base_allowance(catzoc: Option<i64>) -> CatzocAllowance {
    match catzoc {
        Some(1) => CatzocAllowance {
            horizontal_m: 5.0,
            depth_fixed_m: 0.50,
            depth_fraction: 0.01,
        },
        Some(2) => CatzocAllowance {
            horizontal_m: 20.0,
            depth_fixed_m: 1.00,
            depth_fraction: 0.02,
        },
        Some(3) => CatzocAllowance {
            horizontal_m: 50.0,
            depth_fixed_m: 1.00,
            depth_fraction: 0.02,
        },
        Some(4) => CatzocAllowance {
            horizontal_m: 500.0,
            depth_fixed_m: 2.00,
            depth_fraction: 0.05,
        },
        // D (5), U (6), any unrecognised code, and CATZOC-absent /
        // M_QUAL-absent alike — see the module docs' judgment-call notes.
        _ => CatzocAllowance {
            horizontal_m: 1000.0,
            depth_fixed_m: 2.00,
            depth_fraction: 0.05,
        },
    }
}

/// The allowance for `catzoc` under `mode`. `catzoc = None` means "this
/// point is in no `M_QUAL` zone at all, or in one that records no
/// `CATZOC`" — treated as `U`, see the module docs.
pub fn allowance(catzoc: Option<i64>, mode: CatzocMode) -> CatzocAllowance {
    let base = base_allowance(catzoc);
    CatzocAllowance {
        horizontal_m: base.horizontal_m * mode.horizontal_scale(),
        depth_fixed_m: base.depth_fixed_m * mode.depth_scale(),
        depth_fraction: base.depth_fraction * mode.depth_scale(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_every_wire_value_and_defaults_to_the_strictest() {
        assert_eq!(CatzocMode::parse("full"), CatzocMode::Full);
        assert_eq!(CatzocMode::parse("half"), CatzocMode::Half);
        assert_eq!(CatzocMode::parse("depth_only"), CatzocMode::DepthOnly);
        assert_eq!(CatzocMode::parse("off"), CatzocMode::Off);
        // A typo must never silently weaken a hard constraint.
        assert_eq!(CatzocMode::parse("Off"), CatzocMode::Full);
        assert_eq!(CatzocMode::parse(""), CatzocMode::Full);
    }

    #[test]
    fn the_full_table_matches_v3_3_4() {
        let f = CatzocMode::Full;
        for (code, horiz, fixed, frac) in [
            (1i64, 5.0, 0.50, 0.01),
            (2, 20.0, 1.00, 0.02),
            (3, 50.0, 1.00, 0.02),
            (4, 500.0, 2.00, 0.05),
        ] {
            let a = allowance(Some(code), f);
            assert_eq!(a.horizontal_m, horiz, "CATZOC={code} horizontal");
            assert_eq!(a.depth_fixed_m, fixed, "CATZOC={code} fixed");
            assert_eq!(a.depth_fraction, frac, "CATZOC={code} fraction");
        }
    }

    #[test]
    fn d_u_and_absent_are_all_the_same_worse_than_c_bucket() {
        let f = CatzocMode::Full;
        let d = allowance(Some(5), f);
        assert_eq!(allowance(Some(6), f), d, "U must be treated as D");
        assert_eq!(allowance(None, f), d, "absent must be treated as D");
        assert_eq!(allowance(Some(99), f), d, "an unknown code must be too");
        let c = allowance(Some(4), f);
        assert!(
            d.horizontal_m > c.horizontal_m,
            "D must be strictly worse than C horizontally: {d:?} vs {c:?}"
        );
        assert_eq!(
            (d.depth_fixed_m, d.depth_fraction),
            (c.depth_fixed_m, c.depth_fraction),
            "D reuses C's DEPTH numbers — see the module docs"
        );
    }

    #[test]
    fn half_halves_both_terms() {
        let full = allowance(Some(3), CatzocMode::Full);
        let half = allowance(Some(3), CatzocMode::Half);
        assert_eq!(half.horizontal_m, full.horizontal_m / 2.0);
        assert_eq!(half.depth_fixed_m, full.depth_fixed_m / 2.0);
        assert_eq!(half.depth_fraction, full.depth_fraction / 2.0);
    }

    #[test]
    fn depth_only_drops_the_buffer_and_keeps_the_depth() {
        let full = allowance(Some(4), CatzocMode::Full);
        let depth_only = allowance(Some(4), CatzocMode::DepthOnly);
        assert_eq!(depth_only.horizontal_m, 0.0);
        assert_eq!(depth_only.depth_fixed_m, full.depth_fixed_m);
        assert_eq!(depth_only.depth_fraction, full.depth_fraction);
    }

    #[test]
    fn off_is_no_allowance_at_all_for_any_grade() {
        for code in [None, Some(1), Some(3), Some(4), Some(6)] {
            assert_eq!(allowance(code, CatzocMode::Off), CatzocAllowance::NONE);
        }
    }

    #[test]
    fn effective_depth_subtracts_fixed_plus_percentage() {
        // CATZOC B, 20m charted: 20 - (1.00 + 2% of 20) = 18.6
        let b = allowance(Some(3), CatzocMode::Full);
        assert!((b.effective_depth_m(20.0) - 18.6).abs() < 1e-9);
        // CATZOC A1, 10m charted: 10 - (0.50 + 1% of 10) = 9.4
        let a1 = allowance(Some(1), CatzocMode::Full);
        assert!((a1.effective_depth_m(10.0) - 9.4).abs() < 1e-9);
        // Off is the identity.
        assert_eq!(CatzocAllowance::NONE.effective_depth_m(7.25), 7.25);
    }

    #[test]
    fn a_drying_height_is_never_made_deeper_by_the_percentage_term() {
        // `derive::hazards` emits -15.0 for an unknown-depth wreck. A naive
        // `charted * fraction` would add 0.75 m of depth to it.
        let c = allowance(Some(4), CatzocMode::Full);
        let eff = c.effective_depth_m(-15.0);
        assert!(eff <= -15.0, "must not get deeper: {eff}");
        assert!(
            (eff - -17.0).abs() < 1e-9,
            "fixed term still applies: {eff}"
        );
    }
}
