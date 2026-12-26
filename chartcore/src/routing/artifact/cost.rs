// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! Cost units and determinism: fixed-point integer millimetre-equivalents, and
//! a total order on the open set.
//!
//! Costs add up as `i64`, because floating-point addition is not associative
//! and expansion orders that should tie would not. Geometry and multipliers
//! stay `f64`; each step is rounded once.
//!
//! The open set is ordered by `(f, line_dev, h, cell_id)`. `f` alone would
//! leave ties to the heap; `h` breaks them toward the goal and `cell_id` (`row
//! * cols + col`) makes the order total. For `line_dev` see [`OpenNode`].

use std::cmp::Ordering;

/// Fixed-point scale: one cost unit is one millimetre-equivalent.
pub const MM_PER_M: f64 = 1000.0;

/// Floor on `1 + Σ penalty`: a bonus must never make a leg free, or the router
/// would chase fairway loops.
pub const MIN_MULTIPLIER: f64 = 0.2;

/// `length_m × multiplier`, in millimetre-equivalents, rounded once.
///
/// `multiplier` is clamped to [`MIN_MULTIPLIER`] here rather than at every
/// call site, because the A* heuristic is only admissible if every caller does
/// it (see [`heuristic_mm`]).
pub fn step_cost_mm(length_m: f64, multiplier: f64) -> i64 {
    let m = if multiplier.is_finite() {
        multiplier.max(MIN_MULTIPLIER)
    } else {
        MIN_MULTIPLIER
    };
    (length_m * MM_PER_M * m).round() as i64
}

/// An admissible heuristic in the same units: the straight-line distance
/// scaled by the smallest multiplier any cell of this search could carry.
/// Rounded down, because A* needs `h ≤` the true remaining cost.
/// `lowest_multiplier` is the caller's `1 - (every bonus)`, floored at
/// [`MIN_MULTIPLIER`].
pub fn heuristic_mm(distance_m: f64, lowest_multiplier: f64) -> i64 {
    let m = if lowest_multiplier.is_finite() {
        lowest_multiplier.max(MIN_MULTIPLIER)
    } else {
        MIN_MULTIPLIER
    };
    (distance_m * MM_PER_M * m).floor() as i64
}

/// One entry of the open set, ordered by `(f, line_dev, h, cell_id)`.
///
/// `Ord` is ascending (smallest `f` is "least"), so the search pushes
/// `Reverse(OpenNode)` into the max-heap `BinaryHeap`. It is written out, not
/// derived, so reordering the fields cannot change it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct OpenNode {
    pub f: i64,
    /// How far the cell lies off the straight start→goal line (any monotone
    /// measure; `0` when the caller has no line). Among equal-`f` cells the
    /// search expands the ones nearest the line first, so of the many
    /// equal-cost octile paths it settles on one that interleaves straight and
    /// diagonal steps. "All straight, then all diagonal" is one the
    /// string-pull cannot always straighten.
    pub line_dev: i64,
    pub h: i64,
    pub cell_id: u32,
}

impl Ord for OpenNode {
    fn cmp(&self, other: &Self) -> Ordering {
        self.f
            .cmp(&other.f)
            .then(self.line_dev.cmp(&other.line_dev))
            .then(self.h.cmp(&other.h))
            .then(self.cell_id.cmp(&other.cell_id))
    }
}

impl PartialOrd for OpenNode {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

/// Turn cost, 30 m per 30°, in millimetre-equivalents, scaled by the caller's
/// `turn_cost_weight` (`0.0` = off). Applied during simplification only, not
/// as search state, which would multiply the states searched.
pub const TURN_COST_M_PER_30_DEG: f64 = 30.0;

/// The turn penalty for a heading change of `degrees`, in
/// millimetre-equivalents.
pub fn turn_cost_mm(degrees: f64, weight: f64) -> i64 {
    if weight <= 0.0 || !degrees.is_finite() || degrees <= 0.0 {
        return 0;
    }
    (degrees / 30.0 * TURN_COST_M_PER_30_DEG * MM_PER_M * weight).round() as i64
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cmp::Reverse;
    use std::collections::BinaryHeap;

    #[test]
    fn a_metre_at_multiplier_one_is_a_thousand_units() {
        assert_eq!(step_cost_mm(1.0, 1.0), 1000);
        assert_eq!(step_cost_mm(2.5, 1.0), 2500);
        assert_eq!(step_cost_mm(1.0, 1.5), 1500);
    }

    #[test]
    fn the_multiplier_floor_is_applied_inside_not_at_call_sites() {
        // A fairway bonus larger than 1.0 must not make a leg free, let
        // alone negative-cost (which would break A* outright).
        assert_eq!(
            step_cost_mm(100.0, -3.0),
            step_cost_mm(100.0, MIN_MULTIPLIER)
        );
        assert!(step_cost_mm(100.0, -3.0) > 0);
        assert_eq!(
            step_cost_mm(100.0, f64::NAN),
            step_cost_mm(100.0, MIN_MULTIPLIER)
        );
    }

    #[test]
    fn the_heuristic_rounds_down_so_it_stays_admissible() {
        // The heuristic must never exceed the true cost of a same-length step,
        // also when that cost rounds down (1.0004 m) or up (1.0006 m).
        for len in [0.0009_f64, 1.0004, 1.0006, 37.4999] {
            assert!(
                heuristic_mm(len, 1.0) <= step_cost_mm(len, 1.0),
                "h must not exceed the true cost of the same step at len={len}"
            );
        }
    }

    #[test]
    fn open_nodes_order_by_f_then_line_dev_then_h_then_cell_id() {
        let a = OpenNode {
            f: 10,
            line_dev: 0,
            h: 5,
            cell_id: 7,
        };
        let b = OpenNode {
            f: 10,
            line_dev: 0,
            h: 5,
            cell_id: 8,
        };
        let c = OpenNode {
            f: 10,
            line_dev: 0,
            h: 6,
            cell_id: 0,
        };
        let d = OpenNode {
            f: 11,
            line_dev: 0,
            h: 0,
            cell_id: 0,
        };
        assert!(a < b, "cell_id breaks the final tie");
        assert!(b < c, "h outranks cell_id");
        assert!(c < d, "f outranks everything");
        let e = OpenNode {
            f: 10,
            line_dev: 1,
            h: 0,
            cell_id: 0,
        };
        assert!(c < e, "line_dev outranks h");
        assert!(e < d, "f outranks line_dev");
    }

    #[test]
    fn the_heap_pops_in_exactly_that_order_regardless_of_push_order() {
        let nodes = [
            OpenNode {
                f: 11,
                line_dev: 0,
                h: 0,
                cell_id: 0,
            },
            OpenNode {
                f: 10,
                line_dev: 0,
                h: 6,
                cell_id: 0,
            },
            OpenNode {
                f: 10,
                line_dev: 0,
                h: 5,
                cell_id: 8,
            },
            OpenNode {
                f: 10,
                line_dev: 0,
                h: 5,
                cell_id: 7,
            },
        ];
        // Every permutation of the same four nodes must drain identically
        // — the property `f`-only ordering cannot promise.
        let expect: Vec<u32> = vec![7, 8, 0, 0];
        for rotation in 0..nodes.len() {
            let mut heap = BinaryHeap::new();
            for i in 0..nodes.len() {
                heap.push(Reverse(nodes[(i + rotation) % nodes.len()]));
            }
            let mut got = Vec::new();
            while let Some(Reverse(n)) = heap.pop() {
                got.push(n.cell_id);
            }
            assert_eq!(got, expect, "rotation {rotation}");
        }
    }

    #[test]
    fn turn_cost_is_off_at_weight_zero_and_linear_in_the_angle() {
        assert_eq!(turn_cost_mm(90.0, 0.0), 0);
        assert_eq!(turn_cost_mm(0.0, 1.0), 0);
        assert_eq!(turn_cost_mm(30.0, 1.0), 30_000);
        assert_eq!(turn_cost_mm(90.0, 1.0), 90_000);
        assert_eq!(turn_cost_mm(30.0, 0.5), 15_000);
    }
}
