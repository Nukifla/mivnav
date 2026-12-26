// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! The corridor grid, the search over it, and the string-pull.
//!
//! An 8-connected grid A\* with corner-cut prevention, then a string-pull
//! ([`simplify`]) through [`Traversal::los`]. That line of sight returns the
//! integrated cost of the chord or nothing. There is no passability-only mode,
//! because a shortcut that ignores the soft costs would cut straight across
//! expensive water.
//!
//! Lines visit every cell they touch ([`Supercover`]), corner-adjacent ones
//! included, so nothing slips between two diagonally touching blocked cells;
//! the A\* refuses such a diagonal step too. `mivnav::field` rasterizes with
//! the same walk, so both agree on every barrier.
//!
//! The lattice is anchored to a global multiple of the cell size, not to the
//! corridor, so two nearby clicks snap to the same cell centre.

use std::collections::{BinaryHeap, VecDeque};

use crate::coords::{
    lat_lon_to_world, sm_from_world, worldx_to_lon, worldy_to_lat, Extent, WorldXy,
};
use crate::routing::corridor::{
    shallow_penalty, CORRIDOR_PAD_CAP_M, CORRIDOR_PAD_FACTORS, CORRIDOR_PAD_FLOOR_M, HARD_MAX_DIM,
    SHORTCUT_COST_TOLERANCE,
};
use crate::routing::distance_field::DistanceField;
use crate::routing::hazards::radius_world_units;
use crate::routing::visibility::RingBox;

use super::cost::{heuristic_mm, step_cost_mm, turn_cost_mm, OpenNode};
use super::ladder::{finest_allowed_cell_m, next_coarser_rung};
use super::{ArtifactConstraints, ArtifactWeights};
use crate::routing::buoyage::{CardinalQuadrant, LateralSide, MarkKind};

/// The dimension cap that applies only when
/// [`super::ArtifactParams::force_finest_resolution`] is set, the
/// finest-everywhere test oracle. A corridor needing more cells than this on
/// its long side is declined (`build_field` returns `None`). `3000` = at most
/// 9 M grid cells (~90 MB of `Field` buffers). Normal requests are bounded by
/// [`HARD_MAX_DIM`].
pub(super) const FORCE_FINEST_MAX_DIM: u32 = 3000;

/// Base penalty of an area to be avoided. `caution_area_avoidance_weight` is
/// added on top, not multiplied in, so such an area still costs something at
/// the config default of `0.0`.
const ATBA_BASE_PENALTY: f64 = 5.0;

/// What a graced leg pays for crossing unknown water. Larger than every other
/// penalty: grace exists so a berth is reachable, not so unknown water becomes
/// a shortcut.
const GRACE_UNKNOWN_PENALTY: f64 = 8.0;

/// Per-cell penalty on [`ArtifactConstraints::depth_band`] ("may be deep
/// enough" DEPARE) in the relaxed pass, which only runs when nothing else
/// connects. Keeps the band crossing as short as possible.
const DEPTH_BAND_PENALTY: f64 = 20.0;

// Per-cell flag bits.
const F_HARD: u8 = 1 << 0;
const F_UNKNOWN: u8 = 1 << 1;
const F_CAUTION: u8 = 1 << 2;
const F_CABLE: u8 = 1 << 3;
const F_TSS: u8 = 1 << 4;
const F_PREFERRED: u8 = 1 << 5;
const F_SURVEY: u8 = 1 << 6;
const F_ATBA: u8 = 1 << 7;

// ── The shared supercover walk ────────────────────────────────────────

/// One cell a [`Supercover`] walk touches, and how much of the segment
/// lies inside it.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct SupercoverCell {
    pub x: i32,
    pub y: i32,
    /// Parameter `t ∈ [0, 1]` along `a→b` at which the segment enters
    /// this cell.
    pub t_enter: f64,
    /// …and at which it leaves it. Equal to `t_enter` for the two extra cells
    /// an exact corner crossing visits: those are touched, not traversed, so
    /// they integrate no cost.
    pub t_exit: f64,
}

impl SupercoverCell {
    /// The fraction of the segment inside this cell, never negative.
    #[inline]
    pub(crate) fn span(&self) -> f64 {
        (self.t_exit - self.t_enter).max(0.0)
    }
}

/// Why a [`Supercover`] walk stopped.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SupercoverEnd {
    /// Not finished yet.
    Running,
    /// Landed on the cell containing `b` — the only successful outcome.
    Reached,
    /// Stepped past `b` without ever landing on its cell. Only reachable
    /// through float slop on a near-axis-aligned segment; the caller
    /// decides whether to stamp [`Supercover::end_cell`] anyway (a
    /// rasterizer does, being conservative) or to refuse (a line-of-sight
    /// check does, having failed to prove the chord clear).
    Overshot,
    /// Ran out of step budget.
    Limit,
}

/// Amanatides–Woo grid traversal of the segment `a→b`, extended at exact
/// corner crossings to visit both corner-adjacent cells.
///
/// Coordinates are in cell units: the caller has already subtracted its grid
/// origin and divided by its cell size. The corridor search, the corridor
/// rasterizer and `mivnav::field`'s rasterizer share this one walk.
///
/// Yields the primary cell first, then (on a corner crossing) the two
/// corner-adjacent cells. The cost-integrating consumer relies on that order.
pub(crate) struct Supercover {
    cx: i32,
    cy: i32,
    ex: i32,
    ey: i32,
    step_x: i32,
    step_y: i32,
    t_delta_x: f64,
    t_delta_y: f64,
    t_max_x: f64,
    t_max_y: f64,
    t_prev: f64,
    /// Corner-adjacent cells queued by the previous step, emitted before
    /// the walk moves on.
    pending: [Option<(i32, i32)>; 2],
    pending_t: f64,
    budget: usize,
    end: SupercoverEnd,
}

impl Supercover {
    /// Walk `(ax, ay) → (bx, by)`, both in cell units, for at most
    /// `limit` primary cells.
    pub(crate) fn new(ax: f64, ay: f64, bx: f64, by: f64, limit: usize) -> Supercover {
        let (dx, dy) = (bx - ax, by - ay);
        let cx = ax.floor() as i32;
        let cy = ay.floor() as i32;
        let sign = |d: f64| {
            if d > 0.0 {
                1
            } else if d < 0.0 {
                -1
            } else {
                0
            }
        };
        let step_x = sign(dx);
        let step_y = sign(dy);
        let t_max_x = match step_x {
            1 => ((cx + 1) as f64 - ax) / dx,
            -1 => (cx as f64 - ax) / dx,
            _ => f64::MAX,
        };
        let t_max_y = match step_y {
            1 => ((cy + 1) as f64 - ay) / dy,
            -1 => (cy as f64 - ay) / dy,
            _ => f64::MAX,
        };
        Supercover {
            cx,
            cy,
            ex: bx.floor() as i32,
            ey: by.floor() as i32,
            step_x,
            step_y,
            t_delta_x: if dx != 0.0 {
                (1.0 / dx).abs()
            } else {
                f64::MAX
            },
            t_delta_y: if dy != 0.0 {
                (1.0 / dy).abs()
            } else {
                f64::MAX
            },
            t_max_x,
            t_max_y,
            t_prev: 0.0,
            pending: [None, None],
            pending_t: 0.0,
            budget: limit,
            end: SupercoverEnd::Running,
        }
    }

    /// How the walk ended. [`SupercoverEnd::Running`] until it has.
    pub(crate) fn end(&self) -> SupercoverEnd {
        self.end
    }

    /// The cell containing `b`, whether or not the walk reached it.
    pub(crate) fn end_cell(&self) -> (i32, i32) {
        (self.ex, self.ey)
    }
}

impl Iterator for Supercover {
    type Item = SupercoverCell;

    fn next(&mut self) -> Option<SupercoverCell> {
        for slot in self.pending.iter_mut() {
            if let Some((x, y)) = slot.take() {
                return Some(SupercoverCell {
                    x,
                    y,
                    t_enter: self.pending_t,
                    t_exit: self.pending_t,
                });
            }
        }
        if self.end != SupercoverEnd::Running {
            return None;
        }
        if self.budget == 0 {
            self.end = SupercoverEnd::Limit;
            return None;
        }
        self.budget -= 1;

        let at_end = self.cx == self.ex && self.cy == self.ey;
        let t_next = if at_end {
            1.0
        } else {
            self.t_max_x.min(self.t_max_y).min(1.0)
        };
        let cell = SupercoverCell {
            x: self.cx,
            y: self.cy,
            t_enter: self.t_prev,
            t_exit: t_next,
        };
        if at_end {
            self.end = SupercoverEnd::Reached;
            return Some(cell);
        }
        self.t_prev = t_next;

        // An exact corner crossing: queue both corner-adjacent cells before
        // stepping diagonally, so no segment slips between two diagonally
        // touching blocked cells.
        if (self.t_max_x - self.t_max_y).abs() <= f64::EPSILON * 8.0 {
            self.pending = [
                Some((self.cx + self.step_x, self.cy)),
                Some((self.cx, self.cy + self.step_y)),
            ];
            self.pending_t = t_next;
            self.cx += self.step_x;
            self.cy += self.step_y;
            self.t_max_x += self.t_delta_x;
            self.t_max_y += self.t_delta_y;
        } else if self.t_max_x < self.t_max_y {
            self.cx += self.step_x;
            self.t_max_x += self.t_delta_x;
        } else {
            self.cy += self.step_y;
            self.t_max_y += self.t_delta_y;
        }
        if self.t_max_x.min(self.t_max_y) > 1.0 && !(self.cx == self.ex && self.cy == self.ey) {
            self.end = SupercoverEnd::Overshot;
        }
        Some(cell)
    }
}

/// A padded box around `from`/`to`.
#[derive(Clone, Copy)]
struct Corridor {
    xmin: i32,
    xmax: i32,
    ymin: i32,
    ymax: i32,
}

impl Corridor {
    fn centre(&self) -> WorldXy {
        WorldXy::new(
            ((self.xmin as i64 + self.xmax as i64) / 2) as i32,
            ((self.ymin as i64 + self.ymax as i64) / 2) as i32,
        )
    }
}

/// The distinct `(pad_factor_index, pad_m)` attempts for a route of this
/// length. Two factors can clamp to the same pad, which would rebuild the same
/// grid.
///
/// Short legs first get a tight attempt (`TIGHT_PAD_FACTOR` of the leg, at
/// least `TIGHT_PAD_FLOOR_M`): with only the 2 km floor every leg searches a
/// box of at least ~4.4 km, which the cell budget caps at 8 m cells, and a
/// 20–30 m marina entrance is then 2–3 cells wide and comes out as a
/// staircase.
pub(super) fn widen_attempts(from: WorldXy, to: WorldXy) -> Vec<(u32, f64)> {
    let (ex, ey) = sm_from_world(to, from);
    let direct_m = (ex * ex + ey * ey).sqrt();
    let mut pads: Vec<f64> = Vec::with_capacity(CORRIDOR_PAD_FACTORS.len() + 1);
    let tight = (direct_m * TIGHT_PAD_FACTOR).max(TIGHT_PAD_FLOOR_M);
    if tight < CORRIDOR_PAD_FLOOR_M {
        pads.push(tight);
    }
    for &f in &CORRIDOR_PAD_FACTORS {
        pads.push((direct_m * f).clamp(CORRIDOR_PAD_FLOOR_M, CORRIDOR_PAD_CAP_M));
    }
    let mut out: Vec<(u32, f64)> = Vec::with_capacity(pads.len());
    for pad in pads {
        if out.last().map(|&(_, p)| p) != Some(pad) {
            out.push((out.len() as u32, pad));
        }
    }
    out
}

/// A world box holding every [`Field`] [`search`] or [`search_debug`]
/// can build for `from`/`to` (either order, either `relax` pass), plus
/// `margin_m` of ground on every side — the crop
/// `super::build_query_constraints` restricts chart geometry to. Each
/// field is its attempt's corridor plus at most two lattice cells
/// (`build_field`'s origin rounding and `+ 1` column), and a cell is at
/// most the ladder's top rung, so a `margin_m` of a few km covers it.
pub(crate) fn search_extent(from: WorldXy, to: WorldXy, margin_m: f64) -> Extent {
    let pad_m = widen_attempts(from, to)
        .into_iter()
        .chain(widen_attempts(to, from))
        .map(|(_, p)| p)
        .fold(0.0, f64::max);
    search_extent_with_pad(from, to, pad_m + margin_m)
}

/// The canonical-order corridor around `from`/`to` padded by `pad_m`.
pub(crate) fn search_extent_with_pad(from: WorldXy, to: WorldXy, pad_m: f64) -> Extent {
    let (a, b) = if (to.x, to.y) < (from.x, from.y) {
        (to, from)
    } else {
        (from, to)
    };
    let c = corridor_with_pad(a, b, pad_m);
    Extent::new(c.xmin, c.xmax, c.ymin, c.ymax)
}

/// Test hook: every field [`search`] can build for `from`/`to` (each
/// widen attempt on its own set, or only the corridor padded by `pad_m`
/// on attempt 0's; both `relax` passes), flattened to comparable bytes —
/// for the crop-equivalence tests in [`super`].
#[cfg(test)]
#[allow(clippy::type_complexity)]
pub(super) fn field_dumps(
    from: WorldXy,
    to: WorldXy,
    constraints: &dyn AttemptConstraints,
    weights: &ArtifactWeights,
    grace_radius_m: f64,
    pad_m: Option<f64>,
) -> Vec<(
    u32,
    u32,
    i32,
    i32,
    i32,
    Vec<u8>,
    Vec<u64>,
    Vec<bool>,
    Vec<bool>,
)> {
    let (a, b) = if (to.x, to.y) < (from.x, from.y) {
        (to, from)
    } else {
        (from, to)
    };
    let pads: Vec<(u32, f64)> = match pad_m {
        Some(p) => vec![(0, p)],
        None => widen_attempts(a, b),
    };
    let mut out = Vec::new();
    for relax in [false, true] {
        for &(attempt, pad_m) in &pads {
            let corridor = corridor_with_pad(a, b, pad_m);
            if let Some(f) = build_field(
                &corridor,
                constraints.attempt(attempt),
                weights,
                a,
                b,
                grace_radius_m,
                false,
                relax,
            ) {
                out.push((
                    f.cols,
                    f.rows,
                    f.origin_x,
                    f.origin_y,
                    f.cell_world,
                    f.flags,
                    f.mult.iter().map(|m| m.to_bits()).collect(),
                    f.graced,
                    f.buoy,
                ));
            }
        }
    }
    out
}

/// [`widen_attempts`]' tight first attempt: this fraction of the leg's
/// own length as pad…
const TIGHT_PAD_FACTOR: f64 = 0.3;
/// …but never less than this, metres.
const TIGHT_PAD_FLOOR_M: f64 = 250.0;

/// The flag/cost grid plus everything needed to map between world
/// coordinates and cell ids.
pub(super) struct Field {
    pub cols: u32,
    pub rows: u32,
    /// Global lattice anchor (see the module docs).
    origin_x: i32,
    origin_y: i32,
    /// Cell size in world units, an integer, so the lattice does not drift
    /// with float noise between two nearly identical queries.
    cell_world: i32,
    pub cell_size_m: f64,
    /// The ladder rung this corridor actually searched at.
    pub ladder_cell_m: f64,
    /// The rung the charts alone asked for, before the cell budget forced
    /// anything coarser. A diagnostic for "why is this channel closed".
    pub finest_allowed_cell_m: f64,
    flags: Vec<u8>,
    /// Per-cell `1 + Σ penalty`, already floored — precomputed once so
    /// the search and the LOS integrator cannot disagree about it.
    mult: Vec<f64>,
    /// Cells where endpoint grace applies.
    graced: Vec<bool>,
    /// Cells already carrying the side-of-mark penalty, so overlapping
    /// zones (or a mark charted twice) cost it once.
    buoy: Vec<bool>,
    lowest_mult: f64,
    ground_scale: f64,
}

impl Field {
    #[inline]
    fn id(&self, x: i32, y: i32) -> u32 {
        y as u32 * self.cols + x as u32
    }

    #[inline]
    fn in_range(&self, x: i32, y: i32) -> bool {
        x >= 0 && y >= 0 && (x as u32) < self.cols && (y as u32) < self.rows
    }

    /// Out of range is not walkable.
    #[inline]
    pub(super) fn walkable(&self, x: i32, y: i32) -> bool {
        if !self.in_range(x, y) {
            return false;
        }
        let i = self.id(x, y) as usize;
        let f = self.flags[i];
        if f & F_HARD != 0 {
            return false;
        }
        f & F_UNKNOWN == 0 || self.graced[i]
    }

    #[inline]
    fn unknown(&self, x: i32, y: i32) -> bool {
        self.in_range(x, y) && self.flags[self.id(x, y) as usize] & F_UNKNOWN != 0
    }

    #[inline]
    fn multiplier(&self, x: i32, y: i32) -> f64 {
        if !self.in_range(x, y) {
            return 1.0;
        }
        self.mult[self.id(x, y) as usize]
    }

    pub(super) fn cell_of(&self, p: WorldXy) -> (i32, i32) {
        let cx = (p.x as i64 - self.origin_x as i64).div_euclid(self.cell_world as i64) as i32;
        let cy = (p.y as i64 - self.origin_y as i64).div_euclid(self.cell_world as i64) as i32;
        (
            cx.clamp(0, self.cols as i32 - 1),
            cy.clamp(0, self.rows as i32 - 1),
        )
    }

    /// The centre of a cell: the only coordinate this search emits as a
    /// waypoint.
    pub(super) fn centre_of(&self, cell: (i32, i32)) -> WorldXy {
        WorldXy::new(
            self.origin_x + cell.0 * self.cell_world + self.cell_world / 2,
            self.origin_y + cell.1 * self.cell_world + self.cell_world / 2,
        )
    }

    fn blocked_count(&self) -> u32 {
        self.flags.iter().filter(|f| *f & F_HARD != 0).count() as u32
    }

    fn unknown_count(&self) -> u32 {
        self.flags.iter().filter(|f| *f & F_UNKNOWN != 0).count() as u32
    }

    /// One byte per cell, row-major from the north-west corner (world Y
    /// increases southward, so row 0 is the northernmost), for the debug
    /// overlay. See [`FieldSnapshot`].
    fn debug_codes(&self) -> Vec<u8> {
        (0..self.flags.len() as u32)
            .map(|i| {
                let f = self.flags[i as usize];
                if f & F_HARD != 0 {
                    DBG_HARD
                } else if f & F_UNKNOWN != 0 {
                    if self.graced[i as usize] {
                        DBG_UNKNOWN_GRACED
                    } else {
                        DBG_UNKNOWN_BLOCKED
                    }
                } else if self.mult[i as usize] > 1.0 + 1e-9 {
                    DBG_SOFT
                } else {
                    DBG_OPEN
                }
            })
            .collect()
    }

    /// The four cell-grid corners as `(lon, lat)`, in MapLibre image-source
    /// order: NW, NE, SE, SW.
    fn debug_corners(&self) -> [(f64, f64); 4] {
        let x_lo = self.origin_x;
        let x_hi = self.origin_x + self.cols as i32 * self.cell_world;
        let y_lo = self.origin_y; // north
        let y_hi = self.origin_y + self.rows as i32 * self.cell_world; // south
        let ll = |x: i32, y: i32| (worldx_to_lon(x), worldy_to_lat(y));
        [
            ll(x_lo, y_lo),
            ll(x_hi, y_lo),
            ll(x_hi, y_hi),
            ll(x_lo, y_hi),
        ]
    }
}

/// [`Field::debug_codes`] cell classes.
pub(super) const DBG_OPEN: u8 = 0;
pub(super) const DBG_HARD: u8 = 1;
pub(super) const DBG_UNKNOWN_BLOCKED: u8 = 2;
pub(super) const DBG_UNKNOWN_GRACED: u8 = 3;
pub(super) const DBG_SOFT: u8 = 4;

/// The largest cell count [`search_debug`] will serialise. A normal corridor
/// tops out at `HARD_MAX_DIM² ≈ 810 k` cells of one byte each; this only
/// guards the `force_finest` oracle path. Above it the reason and dimensions
/// still come back, without `codes`.
const DBG_MAX_CELLS: usize = 1_000_000;

/// A snapshot of one built [`Field`] for the debug overlay.
pub(crate) struct FieldSnapshot {
    pub cols: u32,
    pub rows: u32,
    pub cell_size_m: f64,
    /// NW, NE, SE, SW as `(lon, lat)`.
    pub corners: [(f64, f64); 4],
    /// `cols * rows` bytes, row-major from the NW corner. Empty when the
    /// grid exceeded [`DBG_MAX_CELLS`].
    pub codes: Vec<u8>,
    /// The snapped start/goal cell as `(col, row)`, or `None` when that
    /// endpoint had no walkable cell within the grace radius.
    pub start_cell: Option<(u32, u32)>,
    pub goal_cell: Option<(u32, u32)>,
}

/// What [`search`] would do for this request and, when it would fail, which of
/// its failure points fired, plus the field it got that far with. Runs the
/// same first corridor attempt `search` uses; it does not widen, because
/// `search` itself gives up on the first `astar` miss.
pub(crate) struct SearchDebug {
    /// `"ok"` · `"no_field"` · `"start_blocked"` · `"goal_blocked"` ·
    /// `"severed"` (a walkable start and goal with no walkable path
    /// between them) · `"grid_too_large"`.
    pub reason: &'static str,
    pub field: Option<FieldSnapshot>,
    pub start_snap_m: f64,
    pub goal_snap_m: f64,
}

pub(crate) fn search_debug(
    from: WorldXy,
    to: WorldXy,
    constraints: &ArtifactConstraints,
    weights: &ArtifactWeights,
    grace_radius_m: f64,
    force_finest: bool,
    relax_depth_band: bool,
) -> SearchDebug {
    let reversed = (to.x, to.y) < (from.x, from.y);
    let (a, b) = if reversed { (to, from) } else { (from, to) };

    for (_, pad_m) in widen_attempts(a, b) {
        let corridor = corridor_with_pad(a, b, pad_m);
        let Some(field) = build_field(
            &corridor,
            constraints,
            weights,
            a,
            b,
            grace_radius_m,
            force_finest,
            relax_depth_band,
        ) else {
            continue;
        };

        let max_ground_m = grace_radius_m.max(0.0);
        let start = nearest_walkable(&field, field.cell_of(a), a, max_ground_m);
        let goal = nearest_walkable(&field, field.cell_of(b), b, max_ground_m);

        let n = field.cols as usize * field.rows as usize;
        let snapshot = FieldSnapshot {
            cols: field.cols,
            rows: field.rows,
            cell_size_m: field.cell_size_m,
            corners: field.debug_corners(),
            codes: if n <= DBG_MAX_CELLS {
                field.debug_codes()
            } else {
                Vec::new()
            },
            start_cell: start.map(|(x, y)| (x as u32, y as u32)),
            goal_cell: goal.map(|(x, y)| (x as u32, y as u32)),
        };
        let start_snap_m = start
            .map(|c| ground_distance_m(a, field.centre_of(c), field.ground_scale))
            .unwrap_or(f64::NAN);
        let goal_snap_m = goal
            .map(|c| ground_distance_m(b, field.centre_of(c), field.ground_scale))
            .unwrap_or(f64::NAN);

        let reason = match (start, goal) {
            (None, _) => "start_blocked",
            (_, None) => "goal_blocked",
            (Some(s), Some(g)) if s == g => "ok",
            (Some(s), Some(g)) if astar(&field, s, g).is_some() => "ok",
            _ => "severed",
        };
        let reason = if snapshot.codes.is_empty() && n > DBG_MAX_CELLS {
            "grid_too_large"
        } else {
            reason
        };
        // `a`/`b` are the canonical (possibly swapped) order; report in
        // the caller's `from`/`to` terms, or a blocked destination reads
        // as a blocked start.
        if reversed {
            let mut snapshot = snapshot;
            std::mem::swap(&mut snapshot.start_cell, &mut snapshot.goal_cell);
            let reason = match reason {
                "start_blocked" => "goal_blocked",
                "goal_blocked" => "start_blocked",
                r => r,
            };
            return SearchDebug {
                reason,
                field: Some(snapshot),
                start_snap_m: goal_snap_m,
                goal_snap_m: start_snap_m,
            };
        }
        return SearchDebug {
            reason,
            field: Some(snapshot),
            start_snap_m,
            goal_snap_m,
        };
    }
    SearchDebug {
        reason: "no_field",
        field: None,
        start_snap_m: f64::NAN,
        goal_snap_m: f64::NAN,
    }
}

/// Build the field for one corridor attempt.
#[allow(clippy::too_many_arguments)]
fn build_field(
    corridor: &Corridor,
    constraints: &ArtifactConstraints,
    weights: &ArtifactWeights,
    from: WorldXy,
    to: WorldXy,
    grace_radius_m: f64,
    force_finest: bool,
    relax_depth_band: bool,
) -> Option<Field> {
    let centre = corridor.centre();
    let ground_scale = worldy_to_lat(centre.y).to_radians().cos();
    let (x0, y0) = sm_from_world(WorldXy::new(corridor.xmin, corridor.ymin), centre);
    let (x1, y1) = sm_from_world(WorldXy::new(corridor.xmax, corridor.ymax), centre);
    let span_x_m = ((x1 - x0).abs() * ground_scale).max(1.0);
    let span_y_m = ((y1 - y0).abs() * ground_scale).max(1.0);
    let long_span_m = span_x_m.max(span_y_m);

    // Start at the finest rung the source allows, then step coarser along the
    // ladder until the corridor fits the cell budget. Only when even the top
    // rung does not fit is the ladder abandoned.
    let finest = finest_allowed_cell_m(
        constraints.compilation_scale,
        constraints.catzoc_horizontal_m,
    );
    // With `ArtifactParams::force_finest_resolution` there is no coarsening: a
    // corridor of more than `FORCE_FINEST_MAX_DIM` cells on a side is declined
    // rather than cut off at the clamp below.
    let mut ladder_cell_m = finest;
    if !force_finest {
        while long_span_m / ladder_cell_m > HARD_MAX_DIM as f64 {
            match next_coarser_rung(ladder_cell_m) {
                Some(next) => ladder_cell_m = next,
                None => break,
            }
        }
    } else if long_span_m / finest > FORCE_FINEST_MAX_DIM as f64 {
        return None;
    }
    let dim_cap = if force_finest {
        FORCE_FINEST_MAX_DIM
    } else {
        HARD_MAX_DIM
    };
    let cell_size_m = if force_finest {
        finest
    } else {
        ladder_cell_m.max(long_span_m / HARD_MAX_DIM as f64)
    };

    // Integer cell size in world units, anchored to a global multiple of
    // itself — see the module docs.
    let cell_world = (radius_world_units(centre, cell_size_m).round() as i32).max(1);
    let origin_x = (corridor.xmin as i64).div_euclid(cell_world as i64) as i32 * cell_world;
    let origin_y = (corridor.ymin as i64).div_euclid(cell_world as i64) as i32 * cell_world;
    let cols = (((corridor.xmax - origin_x) as f64 / cell_world as f64).ceil() as u32 + 1)
        .clamp(1, dim_cap);
    let rows = (((corridor.ymax - origin_y) as f64 / cell_world as f64).ceil() as u32 + 1)
        .clamp(1, dim_cap);

    let n = cols as usize * rows as usize;
    let mut field = Field {
        cols,
        rows,
        origin_x,
        origin_y,
        cell_world,
        cell_size_m,
        ladder_cell_m,
        finest_allowed_cell_m: finest,
        flags: vec![0u8; n],
        mult: vec![1.0; n],
        graced: vec![false; n],
        buoy: vec![false; n],
        lowest_mult: 1.0,
        ground_scale,
    };

    for (rings, bit) in [
        (&constraints.hard, F_HARD),
        // Always empty today: UNSARE does not block, so `F_UNKNOWN` comes only
        // from the coverage complement below.
        (&constraints.unsurveyed, F_UNKNOWN),
        (&constraints.caution, F_CAUTION),
        (&constraints.cable, F_CABLE),
        (&constraints.tss, F_TSS),
        (&constraints.preferred, F_PREFERRED),
        (&constraints.survey, F_SURVEY),
        (&constraints.atba, F_ATBA),
    ] {
        rasterize_into(&mut field, rings, bit);
    }
    // "May be deep enough" DEPARE: hard unless this is the relaxed pass.
    if !relax_depth_band {
        rasterize_into(&mut field, &constraints.depth_band, F_HARD);
    }

    // Absent coverage is unknown water, but only when some cell made a
    // coverage statement at all.
    //
    // `F_UNKNOWN` alone blocks (`walkable`: only graced `F_UNKNOWN` is
    // passable). A cell outside `M_COVR` that still has a charted `DEPARE`
    // depth under it (`constraints.charted_depth`) is marked `graced`, so it
    // is passable at `GRACE_UNKNOWN_PENALTY`. The topology's
    // `bands::BAND_BLOCKING_FLAGS` makes the same choice.
    if !constraints.coverage.is_empty() {
        let mut covered = Field {
            flags: vec![0u8; n],
            ..clone_shape(&field)
        };
        rasterize_into(&mut covered, &constraints.coverage, F_HARD);
        // Only rasterize the charted-depth set (thousands of rings on a long
        // corridor) when there is one and some cell is uncovered: a corridor
        // wholly inside `M_COVR` never reads it.
        let any_uncovered = (0..n).any(|i| covered.flags[i] & F_HARD == 0);
        let charted = (any_uncovered && constraints.may_have_charted_depth()).then(|| {
            let mut s = Field {
                flags: vec![0u8; n],
                ..clone_shape(&field)
            };
            rasterize_into(&mut s, constraints.charted_depth_rings(), F_HARD);
            s.flags
        });
        for i in 0..n {
            if covered.flags[i] & F_HARD == 0 {
                field.flags[i] |= F_UNKNOWN;
                if charted.as_ref().is_some_and(|c| c[i] & F_HARD != 0) {
                    field.graced[i] = true;
                }
            }
        }
    }

    // Grace is anchored to the requested endpoints. Only a box around each
    // anchor is scanned, sized by the grace radius: a fraction of a percent of
    // a full-size grid at the default 150 m.
    let grace_world = radius_world_units(centre, grace_radius_m.max(0.0));
    if grace_world > 0.0 {
        let r2 = grace_world * grace_world;
        let radius_cells = (grace_world / field.cell_world as f64).ceil() as i32;
        for anchor in [from, to] {
            let (acx, acy) = field.cell_of(anchor);
            let rx_lo = (acx - radius_cells).max(0);
            let rx_hi = (acx + radius_cells).min(cols as i32 - 1);
            let ry_lo = (acy - radius_cells).max(0);
            let ry_hi = (acy + radius_cells).min(rows as i32 - 1);
            for ry in ry_lo..=ry_hi {
                for rx in rx_lo..=rx_hi {
                    let c = field.centre_of((rx, ry));
                    let dx = (c.x - anchor.x) as f64;
                    let dy = (c.y - anchor.y) as f64;
                    if dx * dx + dy * dy <= r2 {
                        let i = field.id(rx, ry) as usize;
                        field.graced[i] = true;
                    }
                }
            }
        }
    }

    // Charted-depth tiers: two scratch rasterizations, read per cell in the
    // multiplier loop. The tiers are exclusive
    // (`constraints::build_one_cell`), so a cell pays one weight at most.
    // Skipped when the weight is zero.
    let depth_avoid = (weights.avoid_depth_weight != 0.0 && !constraints.depth_avoid.is_empty())
        .then(|| {
            let mut s = Field {
                flags: vec![0u8; n],
                ..clone_shape(&field)
            };
            rasterize_into(&mut s, &constraints.depth_avoid, F_HARD);
            s.flags
        });
    let depth_soft = (weights.prefer_depth_weight != 0.0 && !constraints.depth_soft.is_empty())
        .then(|| {
            let mut s = Field {
                flags: vec![0u8; n],
                ..clone_shape(&field)
            };
            rasterize_into(&mut s, &constraints.depth_soft, F_HARD);
            s.flags
        });

    let depth_band = (relax_depth_band && !constraints.depth_band.is_empty()).then(|| {
        let mut s = Field {
            flags: vec![0u8; n],
            ..clone_shape(&field)
        };
        rasterize_into(&mut s, &constraints.depth_band, F_HARD);
        s.flags
    });

    // Soft clearance from hard-blocked cells: an exact distance transform of
    // this grid's F_HARD mask. Additive, never negative, so the heuristic's
    // `lowest_mult` floor is unaffected.
    let shallow = (weights.shallow_avoidance_weight > 0.0
        && weights.shallow_avoidance_radius_m > 0.0)
        .then(|| {
            let blocked: Vec<bool> = field.flags.iter().map(|f| f & F_HARD != 0).collect();
            DistanceField::from_blocked(cols, rows, &blocked)
        })
        .flatten();

    let mut lowest = f64::INFINITY;
    for i in 0..n {
        let f = field.flags[i];
        let mut m = 1.0;
        if let Some(d) = &shallow {
            if f & F_HARD == 0 {
                let (x, y) = ((i as u32 % cols) as i32, (i as u32 / cols) as i32);
                m += shallow_penalty(
                    d.dist_m(x, y, field.cell_size_m),
                    weights.shallow_avoidance_radius_m,
                    weights.shallow_avoidance_weight,
                );
            }
        }
        if f & F_CAUTION != 0 {
            m += weights.caution_area_avoidance_weight;
        }
        if f & F_CABLE != 0 {
            m += weights.cable_avoidance_weight;
        }
        if f & F_TSS != 0 {
            m += weights.tss_avoidance_weight;
        }
        if f & F_SURVEY != 0 {
            m += weights.low_confidence_survey_avoidance_weight;
        }
        if f & F_PREFERRED != 0 {
            m -= weights.fairway_preference_weight;
        }
        if f & F_ATBA != 0 {
            m += ATBA_BASE_PENALTY + weights.caution_area_avoidance_weight;
        }
        if f & F_UNKNOWN != 0 {
            m += GRACE_UNKNOWN_PENALTY;
        }
        // Charted-depth tiers — only where nothing hard already blocks.
        if f & F_HARD == 0 {
            if depth_band.as_ref().is_some_and(|s| s[i] & F_HARD != 0) {
                m += DEPTH_BAND_PENALTY;
            }
            if depth_avoid.as_ref().is_some_and(|s| s[i] & F_HARD != 0) {
                m += weights.avoid_depth_weight;
            } else if depth_soft.as_ref().is_some_and(|s| s[i] & F_HARD != 0) {
                m += weights.prefer_depth_weight;
            }
        }
        let m = m.max(super::cost::MIN_MULTIPLIER);
        field.mult[i] = m;
        if m < lowest {
            lowest = m;
        }
    }
    field.lowest_mult = if lowest.is_finite() { lowest } else { 1.0 };
    // Cardinal marks do not depend on direction, so they are stamped up front.
    // Purely additive, so `lowest_mult` (the heuristic's floor) stays valid.
    // Wrong is the half towards the danger the mark stands off (south of a
    // north cardinal), out to `CARDINAL_REACH_M`, plus a fence from the mark
    // into it.
    if buoyage_on(weights) {
        let mut newly = Vec::new();
        let reach_m = weights.buoyage_avoidance_radius_m.max(CARDINAL_REACH_M);
        for m in &constraints.marks {
            let MarkKind::Cardinal(q) = m.kind else {
                continue;
            };
            let clear = radius_world_units(
                m.at,
                weights.buoyage_avoidance_radius_m * MARK_CLEARANCE_FRACTION,
            );
            // World Y grows southward. Only the half towards the danger is
            // wrong: passing north of a north cardinal crosses its west and
            // east quadrants too, and that is fine.
            let danger: (f64, f64) = match q {
                CardinalQuadrant::North => (0.0, 1.0),
                CardinalQuadrant::South => (0.0, -1.0),
                CardinalQuadrant::East => (-1.0, 0.0),
                CardinalQuadrant::West => (1.0, 0.0),
            };
            stamp_mark_zone(
                &mut field,
                m.at,
                reach_m,
                weights.buoyage_avoidance_weight,
                |_, vy, vx| {
                    vx * vx + vy * vy <= clear * clear || vx * danger.0 + vy * danger.1 > 0.0
                },
                &mut newly,
            );
            let len_m =
                hard_along(&field, m.at, danger, 2.0 * reach_m).map_or(reach_m, |d| d.max(reach_m));
            stamp_fence(
                &mut field,
                m.at,
                danger,
                len_m,
                weights.buoyage_avoidance_weight * reach_m / len_m,
                &mut newly,
            );
        }
    }
    Some(field)
}

fn buoyage_on(w: &ArtifactWeights) -> bool {
    w.buoyage_avoidance_weight > 0.0 && w.buoyage_avoidance_radius_m > 0.0
}

/// Add `weight` to every walkable, not-yet-penalised cell whose centre is
/// within `radius_m` of `at` and on the wrong side: `wrong(cell, vy, vx)`
/// with `v` = centre − mark in world units (Y south). Newly penalised
/// cell ids go to `newly`. A mark outside the grid only stamps the part
/// of its disc that overlaps it.
fn stamp_mark_zone(
    field: &mut Field,
    at: WorldXy,
    radius_m: f64,
    weight: f64,
    wrong: impl Fn(u32, f64, f64) -> bool,
    newly: &mut Vec<u32>,
) {
    let r = radius_world_units(at, radius_m);
    if r <= 0.0 {
        return;
    }
    let cw = field.cell_world as i64;
    let mcx = (at.x as i64 - field.origin_x as i64).div_euclid(cw);
    let mcy = (at.y as i64 - field.origin_y as i64).div_euclid(cw);
    let rc = (r / cw as f64).ceil() as i64 + 1;
    let x_lo = (mcx - rc).max(0);
    let x_hi = (mcx + rc).min(field.cols as i64 - 1);
    let y_lo = (mcy - rc).max(0);
    let y_hi = (mcy + rc).min(field.rows as i64 - 1);
    let r2 = r * r;
    for y in y_lo..=y_hi {
        for x in x_lo..=x_hi {
            let (x, y) = (x as i32, y as i32);
            let i = field.id(x, y);
            let iu = i as usize;
            if field.buoy[iu] || field.flags[iu] & F_HARD != 0 {
                continue;
            }
            let c = field.centre_of((x, y));
            let vx = (c.x - at.x) as f64;
            let vy = (c.y - at.y) as f64;
            if vx * vx + vy * vy > r2 || !wrong(i, vy, vx) {
                continue;
            }
            field.buoy[iu] = true;
            field.mult[iu] += weight;
            newly.push(i);
        }
    }
}

/// The channel axis near `at`, read off a found path (cell centres): the chord
/// across the stretch of path nearest the mark, `span` cells either side. Its
/// sign does not matter (see [`stamp_lateral_marks`]). `None` for a degenerate
/// path.
fn local_axis(path: &[WorldXy], at: WorldXy, span: usize) -> Option<(f64, f64)> {
    let k = (0..path.len()).min_by_key(|&i| {
        let dx = (path[i].x - at.x) as i64;
        let dy = (path[i].y - at.y) as i64;
        dx * dx + dy * dy
    })?;
    let p0 = path[k.saturating_sub(span)];
    let p1 = path[(k + span).min(path.len() - 1)];
    let (dx, dy) = ((p1.x - p0.x) as f64, (p1.y - p0.y) as f64);
    let len = (dx * dx + dy * dy).sqrt();
    if len < 1.0 {
        return None;
    }
    Some((dx / len, dy / len))
}

/// How far an opposite-hand mark may be and still count as the other
/// side of the same channel.
const PARTNER_MAX_M: f64 = 500.0;

/// The fraction of the buoyage radius around every mark that costs on both
/// sides, so a route on the right side still does not scrape it.
const MARK_CLEARANCE_FRACTION: f64 = 0.25;

/// How far out a lateral mark's fence reaches: a thin strip from the mark away
/// from the channel, costing as much to cross as sailing
/// [`WRONG_SIDE_REACH_M`] along it. Crossing it is passing the mark on the
/// wrong side, however far out, which the half-disc (only the buoyage radius)
/// does not catch. A strip and not a bigger half-disc, because that would also
/// cover the approach to the gate itself.
const WRONG_SIDE_REACH_M: f64 = 300.0;

/// How far a cardinal mark's wrong quadrants reach. Longer than a
/// lateral mark's fence: a cardinal stands off a shoal of unknown size,
/// and a route 300 m south of a north cardinal is still on its danger
/// side.
const CARDINAL_REACH_M: f64 = 500.0;

/// Stamp every lateral mark's wrong side, plus a small all-round clearance
/// disc. Returns the newly penalised cells.
///
/// A lateral mark's right side is the channel side, whatever the direction of
/// travel: IALA keeps a port-hand mark to port only when proceeding in the
/// conventional direction of buoyage, and to starboard when leaving. So:
///
/// - the axis the wrong half-disc is split along is the direction to the
///   nearest same-hand mark within [`PARTNER_MAX_M`] (the channel edge), else
///   the first-pass path's local heading ([`local_axis`]);
/// - the channel side is the side the nearest opposite-hand mark within
///   [`PARTNER_MAX_M`] lies on (the other side of a gate), when that mark is
///   across the axis, not along it;
/// - failing that, the side with less hard-blocked water within twice
///   [`WRONG_SIDE_REACH_M`] (a lone mark marks a danger on its far side);
/// - failing both, only the clearance disc applies;
/// - with a channel side, a fence ([`stamp_fence`]) from the mark outward,
///   away from the channel.
fn stamp_lateral_marks(
    field: &mut Field,
    constraints: &ArtifactConstraints,
    weights: &ArtifactWeights,
    path: &[WorldXy],
) -> Vec<u32> {
    let mut newly = Vec::new();
    let radius_m = weights.buoyage_avoidance_radius_m;
    let reach_m = radius_m.max(WRONG_SIDE_REACH_M);
    let span = ((2.0 * radius_m / field.cell_size_m).ceil() as usize).max(2);
    let mut lateral: Vec<(WorldXy, LateralSide)> = constraints
        .marks
        .iter()
        .filter_map(|m| m.lateral_side(weights.iala_region).map(|s| (m.at, s)))
        .collect();
    // Overlapping cells chart the same mark twice; one fence each.
    lateral.sort_by_key(|&(p, s)| (p.x, p.y, s == LateralSide::Port));
    lateral.dedup();
    let partner_reach = |at: WorldXy| radius_world_units(at, PARTNER_MAX_M);
    let dup = |at: WorldXy| radius_world_units(at, 10.0);
    for &(at, side) in &lateral {
        // The channel edge this mark sits on: towards the nearest same-hand
        // mark, else the first-pass path's heading. The path alone is not
        // enough: when it cuts outside a gate its heading is wrong too.
        let along_edge = lateral
            .iter()
            .filter(|&&(_, s)| s == side)
            .map(|&(p, _)| ((p.x - at.x) as f64, (p.y - at.y) as f64))
            .map(|(vx, vy)| (vx, vy, (vx * vx + vy * vy).sqrt()))
            .filter(|&(_, _, d)| d > dup(at) && d <= partner_reach(at))
            .min_by(|a, b| a.2.total_cmp(&b.2));
        let Some((ax, ay)) = along_edge
            .map(|(vx, vy, d)| (vx / d, vy / d))
            .or_else(|| local_axis(path, at, span))
        else {
            continue;
        };
        // Normal to the axis; `n · v > 0` is one side, `< 0` the other.
        let (nx, ny) = (-ay, ax);
        let partner_max = partner_reach(at);
        let partner = lateral
            .iter()
            .filter(|&&(p, s)| s != side && p != at)
            .map(|&(p, _)| ((p.x - at.x) as f64, (p.y - at.y) as f64))
            .filter(|&(vx, vy)| (vx * vx + vy * vy).sqrt() <= partner_max)
            .min_by(|a, b| (a.0 * a.0 + a.1 * a.1).total_cmp(&(b.0 * b.0 + b.1 * b.1)));
        let channel_sign = partner
            .and_then(|(vx, vy)| {
                let across = nx * vx + ny * vy;
                // Across the channel, not a mark further along the same
                // edge's opposite-hand series.
                (across.abs() >= 0.5 * (vx * vx + vy * vy).sqrt()).then(|| across.signum())
            })
            .or_else(|| danger_free_side(field, at, (nx, ny), 2.0 * reach_m));
        let clear_r2 = {
            let r = radius_world_units(at, radius_m * MARK_CLEARANCE_FRACTION);
            r * r
        };
        stamp_mark_zone(
            field,
            at,
            radius_m,
            weights.buoyage_avoidance_weight,
            |_, vy, vx| {
                if vx * vx + vy * vy <= clear_r2 {
                    return true;
                }
                match channel_sign {
                    Some(s) => (nx * vx + ny * vy) * s < 0.0,
                    None => false,
                }
            },
            &mut newly,
        );
        // The channel edge to the next same-hand mark: entering between two
        // reds from outside passes one of them on the wrong side too.
        // Harbour-scale spacing only; stamped once per pair.
        if let Some((vx, vy, d)) = along_edge {
            let edge_m = d * 1000.0 / radius_world_units(at, 1000.0);
            let first = (vx, vy) > (0.0, 0.0);
            if channel_sign.is_some() && edge_m <= WRONG_SIDE_REACH_M && first {
                stamp_fence(
                    field,
                    at,
                    (vx / d, vy / d),
                    edge_m,
                    weights.buoyage_avoidance_weight * WRONG_SIDE_REACH_M / edge_m,
                    &mut newly,
                );
            }
        }
        if let Some(s) = channel_sign {
            // Out to the danger the mark stands for, so there is no gap
            // between the fence's end and the shoal to slip through.
            let dir = (-s * nx, -s * ny);
            let len_m =
                hard_along(field, at, dir, 2.0 * reach_m).map_or(reach_m, |d| d.max(reach_m));
            stamp_fence(
                field,
                at,
                dir,
                len_m,
                weights.buoyage_avoidance_weight * reach_m / len_m,
                &mut newly,
            );
        }
    }
    newly
}

/// Metres from `at` along unit `dir` to the first hard cell, looking no
/// further than `max_m`; `None` if there is none (or it leaves the grid).
fn hard_along(field: &Field, at: WorldXy, dir: (f64, f64), max_m: f64) -> Option<f64> {
    let per_m = radius_world_units(at, 1000.0) / 1000.0;
    let step_m = (field.cell_size_m / 2.0).max(0.5);
    let cw = field.cell_world as f64;
    let mut d = 0.0;
    while d <= max_m {
        let (x, y) = (
            at.x as f64 + dir.0 * d * per_m,
            at.y as f64 + dir.1 * d * per_m,
        );
        let col = ((x - field.origin_x as f64) / cw).floor();
        let row = ((y - field.origin_y as f64) / cw).floor();
        if col < 0.0 || row < 0.0 || col >= field.cols as f64 || row >= field.rows as f64 {
            return None;
        }
        if field.flags[field.id(col as i32, row as i32) as usize] & F_HARD != 0 {
            return Some(d);
        }
        d += step_m;
    }
    None
}

/// Add a fence from `at` along unit `dir` (world units, Y south), `len_m`
/// long and about two cells thick (so an 8-connected step cannot slip
/// through it diagonally), whose crossing costs about `weight × len_m`
/// extra: each fence cell's multiplier is raised by `weight × len_m /
/// thickness`. Walkable cells only; marks them as buoy cells (so the
/// shortcut check counts them) and reports them in `newly`.
fn stamp_fence(
    field: &mut Field,
    at: WorldXy,
    dir: (f64, f64),
    len_m: f64,
    weight: f64,
    newly: &mut Vec<u32>,
) {
    let len = radius_world_units(at, len_m);
    let half_m = field.cell_size_m;
    let half = radius_world_units(at, half_m).max(field.cell_world as f64);
    if len <= 0.0 || half <= 0.0 {
        return;
    }
    let add = weight * len_m / (2.0 * half_m);
    let cw = field.cell_world as f64;
    let (ex, ey) = (at.x as f64 + dir.0 * len, at.y as f64 + dir.1 * len);
    let to_col = |x: f64| ((x - field.origin_x as f64) / cw).floor() as i64;
    let to_row = |y: f64| ((y - field.origin_y as f64) / cw).floor() as i64;
    let x_lo = (to_col((at.x as f64).min(ex) - half) - 1).max(0);
    let x_hi = (to_col((at.x as f64).max(ex) + half) + 1).min(field.cols as i64 - 1);
    let y_lo = (to_row((at.y as f64).min(ey) - half) - 1).max(0);
    let y_hi = (to_row((at.y as f64).max(ey) + half) + 1).min(field.rows as i64 - 1);
    for y in y_lo..=y_hi {
        for x in x_lo..=x_hi {
            let (x, y) = (x as i32, y as i32);
            let i = field.id(x, y);
            let iu = i as usize;
            if field.flags[iu] & F_HARD != 0 {
                continue;
            }
            let c = field.centre_of((x, y));
            let (vx, vy) = ((c.x - at.x) as f64, (c.y - at.y) as f64);
            let t = (vx * dir.0 + vy * dir.1).clamp(0.0, len);
            let (dx, dy) = (vx - t * dir.0, vy - t * dir.1);
            if dx * dx + dy * dy > half * half {
                continue;
            }
            field.mult[iu] += add;
            if !field.buoy[iu] {
                field.buoy[iu] = true;
            }
            newly.push(i);
        }
    }
}

/// The sign (`±1` along `normal`) of the side of `at` with clearly less
/// hard-blocked water within `radius_m`, or `None` when neither side has
/// any or they are about even.
fn danger_free_side(field: &Field, at: WorldXy, normal: (f64, f64), radius_m: f64) -> Option<f64> {
    let r = radius_world_units(at, radius_m);
    let cw = field.cell_world as i64;
    let mcx = (at.x as i64 - field.origin_x as i64).div_euclid(cw);
    let mcy = (at.y as i64 - field.origin_y as i64).div_euclid(cw);
    let rc = (r / cw as f64).ceil() as i64 + 1;
    let (mut pos, mut neg) = (0u32, 0u32);
    for y in (mcy - rc).max(0)..=(mcy + rc).min(field.rows as i64 - 1) {
        for x in (mcx - rc).max(0)..=(mcx + rc).min(field.cols as i64 - 1) {
            let (x, y) = (x as i32, y as i32);
            if field.flags[field.id(x, y) as usize] & F_HARD == 0 {
                continue;
            }
            let c = field.centre_of((x, y));
            let (vx, vy) = ((c.x - at.x) as f64, (c.y - at.y) as f64);
            if vx * vx + vy * vy > r * r {
                continue;
            }
            let d = normal.0 * vx + normal.1 * vy;
            if d > 0.0 {
                pos += 1;
            } else if d < 0.0 {
                neg += 1;
            }
        }
    }
    if pos.max(neg) == 0 || pos.min(neg) * 2 >= pos.max(neg) {
        return None;
    }
    Some(if pos < neg { 1.0 } else { -1.0 })
}

/// A same-shape, empty-flags `Field`, for the throwaway rasterizations above.
fn clone_shape(f: &Field) -> Field {
    Field {
        cols: f.cols,
        rows: f.rows,
        origin_x: f.origin_x,
        origin_y: f.origin_y,
        cell_world: f.cell_world,
        cell_size_m: f.cell_size_m,
        ladder_cell_m: f.ladder_cell_m,
        finest_allowed_cell_m: f.finest_allowed_cell_m,
        flags: Vec::new(),
        mult: Vec::new(),
        graced: Vec::new(),
        buoy: Vec::new(),
        lowest_mult: 1.0,
        ground_scale: f.ground_scale,
    }
}

/// Nonzero-winding scanline fill of `rings` onto the `(cols, rows)` grid
/// anchored at `(origin_x, origin_y)` with `cell_world`-sized cells, reporting
/// every filled run as `(row, col_start, col_end)`, `col_end` exclusive.
/// `mivnav::field`'s rasterizer uses the same fill.
///
/// The crossing sign is per edge, not per ring: with a per-ring sign the
/// winding number would never close across a ring's own two crossings.
pub(crate) fn scanline_spans(
    rings: &[Vec<WorldXy>],
    origin_x: i32,
    origin_y: i32,
    cell_world: i32,
    cols: u32,
    rows: u32,
    mut span: impl FnMut(u32, u32, u32),
) {
    if rings.is_empty() || cols == 0 || rows == 0 || cell_world <= 0 {
        return;
    }
    let boxes: Vec<RingBox> = rings.iter().map(|r| RingBox::of(r)).collect();
    let cw = cell_world as f64;
    let ox = origin_x as f64;
    let xmax_world = origin_x.saturating_add((cols as i32).saturating_mul(cell_world));
    for ry in 0..rows {
        let y = origin_y as f64 + (ry as f64 + 0.5) * cw;
        let (y_lo, y_hi) = (y.floor() as i32, y.ceil() as i32);
        let mut crossings: Vec<(f64, i32)> = Vec::new();
        for (ring, bb) in rings.iter().zip(&boxes) {
            if !bb.overlaps(origin_x, xmax_world, y_lo, y_hi) {
                continue;
            }
            let n = ring.len();
            for i in 0..n {
                let a = ring[i];
                let b = ring[(i + 1) % n];
                let (ay, by) = (a.y as f64, b.y as f64);
                if (ay > y) != (by > y) {
                    let t = (y - ay) / (by - ay);
                    let x = a.x as f64 + t * (b.x as f64 - a.x as f64);
                    crossings.push((x, if by > ay { 1 } else { -1 }));
                }
            }
        }
        if crossings.is_empty() {
            continue;
        }
        crossings.sort_by(|p, q| p.0.total_cmp(&q.0));
        let mut winding = 0i32;
        let mut span_start: Option<f64> = None;
        for &(x, sign) in &crossings {
            let was_inside = winding != 0;
            winding += sign;
            let is_inside = winding != 0;
            if !was_inside && is_inside {
                span_start = Some(x);
            } else if was_inside && !is_inside {
                if let Some(start) = span_start.take() {
                    if x <= ox {
                        continue;
                    }
                    let col_start = ((start - ox) / cw).floor().max(0.0) as u32;
                    let col_end = (((x - ox) / cw).ceil().max(0.0) as u32).min(cols);
                    if col_start < col_end {
                        span(ry, col_start, col_end);
                    }
                }
            }
        }
    }
}

/// Scanline-fill `rings` into `bit`, then stamp their boundaries.
fn rasterize_into(field: &mut Field, rings: &[Vec<WorldXy>], bit: u8) {
    if rings.is_empty() || field.cols == 0 || field.rows == 0 {
        return;
    }
    let (cols, rows) = (field.cols, field.rows);
    let (origin_x, origin_y, cell_world) = (field.origin_x, field.origin_y, field.cell_world);
    let flags = &mut field.flags;
    scanline_spans(
        rings,
        origin_x,
        origin_y,
        cell_world,
        cols,
        rows,
        |row, col_start, col_end| {
            let base = (row * cols) as usize;
            for c in col_start..col_end {
                flags[base + c as usize] |= bit;
            }
        },
    );

    // Also stamp every cell a ring's boundary touches. The scanline pass
    // samples centres, so a hazard could poke into a cell that still reads
    // clear, and a feature thinner than a cell would vanish. With the boundary
    // stamped, a chord can only cross a ring inside a stamped cell, and
    // `Traversal::los` visits every cell it touches.
    //
    // On the soft bits this only grows a zone by one cell. On the coverage bit
    // it grows the covered area by one cell, which is well inside the endpoint
    // grace radius.
    for ring in rings {
        let n = ring.len();
        for i in 0..n {
            stamp_segment(field, bit, ring[i], ring[(i + 1) % n]);
        }
    }
}

/// Stamp every cell the segment `a`→`b` touches — the shared
/// [`Supercover`] walk, mark-only (no cost integration).
fn stamp_segment(field: &mut Field, bit: u8, a: WorldXy, b: WorldXy) {
    let cw = field.cell_world as f64;
    // A ring edge can be far longer than the corridor; the traversal is
    // bounded by the grid it can actually reach, plus corner slack.
    let limit = 4 * (field.cols + field.rows) as usize + 8;
    let mut walk = Supercover::new(
        (a.x - field.origin_x) as f64 / cw,
        (a.y - field.origin_y) as f64 / cw,
        (b.x - field.origin_x) as f64 / cw,
        (b.y - field.origin_y) as f64 / cw,
        limit,
    );
    let set = |field: &mut Field, x: i32, y: i32| {
        if field.in_range(x, y) {
            let i = field.id(x, y) as usize;
            field.flags[i] |= bit;
        }
    };
    for c in &mut walk {
        set(field, c.x, c.y);
    }
    if walk.end() == SupercoverEnd::Overshot {
        // Past the far endpoint (only through float slop): stamp it anyway,
        // the conservative direction for a rasterizer.
        let (ex, ey) = walk.end_cell();
        set(field, ex, ey);
    }
}

/// Refuse a diagonal step unless both orthogonal neighbours it would cut
/// across are navigable. A step that is not diagonal always passes. Shared
/// with `mivnav::topology::union_within_tile`.
pub(crate) fn diagonal_step_allowed(
    is_diagonal: bool,
    orth_a_navigable: bool,
    orth_b_navigable: bool,
) -> bool {
    !is_diagonal || (orth_a_navigable && orth_b_navigable)
}

/// 8-connected neighbour offsets, in a fixed order. The result does not depend
/// on it, but the expansion trace is reproducible for debugging.
const NEIGHBORS_8: [(i32, i32); 8] = [
    (1, 0),
    (1, 1),
    (0, 1),
    (-1, 1),
    (-1, 0),
    (-1, -1),
    (0, -1),
    (1, -1),
];

/// The nearest walkable cell to `anchor` (the requested endpoint, not
/// `start`'s discretized cell), never farther than `max_ground_m` true ground
/// metres.
///
/// BFS over grid steps. The step count only bounds how far the search looks: a
/// diagonal step reaches `sqrt(2)` times farther than a straight one, so the
/// acceptance test is the true ground distance from `anchor`. Neighbours are
/// visited in [`NEIGHBORS_8`] order, which keeps ties deterministic.
fn nearest_walkable(
    field: &Field,
    start: (i32, i32),
    anchor: WorldXy,
    max_ground_m: f64,
) -> Option<(i32, i32)> {
    if field.walkable(start.0, start.1) {
        return Some(start);
    }
    if max_ground_m <= 0.0 || field.cell_size_m <= 0.0 {
        return None;
    }
    let max_cells = (max_ground_m / field.cell_size_m).ceil() as i32;
    let within_radius = |cell: (i32, i32)| {
        ground_distance_m(anchor, field.centre_of(cell), field.ground_scale) <= max_ground_m
    };
    let n = field.cols as usize * field.rows as usize;
    let mut seen = vec![false; n];
    seen[field.id(start.0, start.1) as usize] = true;
    let mut queue = VecDeque::new();
    queue.push_back((start, 0i32));
    while let Some(((x, y), d)) = queue.pop_front() {
        if d >= max_cells {
            continue;
        }
        for &(dx, dy) in &NEIGHBORS_8 {
            let (nx, ny) = (x + dx, y + dy);
            if !field.in_range(nx, ny) {
                continue;
            }
            let i = field.id(nx, ny) as usize;
            if seen[i] {
                continue;
            }
            seen[i] = true;
            if field.walkable(nx, ny) && within_radius((nx, ny)) {
                return Some((nx, ny));
            }
            queue.push_back(((nx, ny), d + 1));
        }
    }
    None
}

/// A\* over `field`'s walkable cells. Returns the raw cell path (as cell ids),
/// its integer cost, and the node-expansion count.
///
/// The open set is ordered by [`OpenNode`]. `g` is an array indexed by cell
/// id, never a `HashMap`, so no hash order can leak into the result.
fn astar(field: &Field, start: (i32, i32), goal: (i32, i32)) -> Option<(Vec<u32>, i64, u32)> {
    let n = field.cols as usize * field.rows as usize;
    let start_id = field.id(start.0, start.1);
    let goal_id = field.id(goal.0, goal.1);
    let mut g = vec![i64::MAX; n];
    let mut came: Vec<u32> = vec![u32::MAX; n];
    let mut closed = vec![false; n];
    let mut open: BinaryHeap<std::cmp::Reverse<OpenNode>> = BinaryHeap::new();

    let h_of = |id: u32| -> i64 {
        let (x, y) = ((id % field.cols) as i32, (id / field.cols) as i32);
        let dx = (x - goal.0).unsigned_abs() as f64;
        let dy = (y - goal.1).unsigned_abs() as f64;
        let (lo, hi) = if dx < dy { (dx, dy) } else { (dy, dx) };
        let octile_m = (lo * std::f64::consts::SQRT_2 + (hi - lo)) * field.cell_size_m;
        heuristic_mm(octile_m, field.lowest_mult)
    };
    // `OpenNode::line_dev`: twice the area of the triangle (start, goal,
    // cell) — the cell's distance off the start→goal line, scaled by the
    // line's length. Its magnitude is the same with start and goal
    // swapped.
    let (lx, ly) = ((goal.0 - start.0) as i64, (goal.1 - start.1) as i64);
    let dev_of = |id: u32| -> i64 {
        let (x, y) = ((id % field.cols) as i64, (id / field.cols) as i64);
        ((x - start.0 as i64) * ly - (y - start.1 as i64) * lx).abs()
    };

    g[start_id as usize] = 0;
    open.push(std::cmp::Reverse(OpenNode {
        f: h_of(start_id),
        line_dev: 0,
        h: h_of(start_id),
        cell_id: start_id,
    }));
    let mut expanded = 0u32;

    while let Some(std::cmp::Reverse(node)) = open.pop() {
        let id = node.cell_id;
        if closed[id as usize] {
            continue;
        }
        closed[id as usize] = true;
        expanded += 1;
        if id == goal_id {
            let mut path = vec![id];
            let mut cur = id;
            while cur != start_id {
                cur = came[cur as usize];
                if cur == u32::MAX {
                    return None;
                }
                path.push(cur);
            }
            path.reverse();
            return Some((path, g[goal_id as usize], expanded));
        }
        let (x, y) = ((id % field.cols) as i32, (id / field.cols) as i32);
        let here_mult = field.multiplier(x, y);
        for &(dx, dy) in &NEIGHBORS_8 {
            let (nx, ny) = (x + dx, y + dy);
            if !field.walkable(nx, ny) {
                continue;
            }
            // Never squeeze between two diagonally touching blocked cells.
            if !diagonal_step_allowed(
                dx != 0 && dy != 0,
                field.walkable(x + dx, y),
                field.walkable(x, y + dy),
            ) {
                continue;
            }
            let nid = field.id(nx, ny);
            if closed[nid as usize] {
                continue;
            }
            let len_m = if dx != 0 && dy != 0 {
                field.cell_size_m * std::f64::consts::SQRT_2
            } else {
                field.cell_size_m
            };
            // The average of the two cells' multipliers, not the
            // destination's: a direction-dependent step cost would make
            // `route(A,B)` and `route(B,A)` different problems.
            let step = step_cost_mm(len_m, 0.5 * (here_mult + field.multiplier(nx, ny)));
            let tentative = g[id as usize].saturating_add(step);
            if tentative < g[nid as usize] {
                g[nid as usize] = tentative;
                came[nid as usize] = id;
                let h = h_of(nid);
                open.push(std::cmp::Reverse(OpenNode {
                    f: tentative.saturating_add(h),
                    line_dev: dev_of(nid),
                    h,
                    cell_id: nid,
                }));
            }
        }
    }
    None
}

/// The result of walking a straight chord across the field.
pub(super) struct Traversal {
    /// Integrated cost in millimetre-equivalents.
    pub cost_mm: i64,
    /// Did the chord cross any unknown (no-coverage) cell?
    pub touched_unknown: bool,
    /// How many side-of-mark cells the chord crosses (with real span).
    pub buoy_cells: u32,
}

impl Traversal {
    /// Supercover traversal of the chord `a`→`b`, integrating the cost field
    /// along it. `None` when the chord is not passable.
    ///
    /// The only line-of-sight primitive in this module; it has no
    /// passability-only mode by design, see the module docs.
    pub(super) fn los(field: &Field, a: WorldXy, b: WorldXy) -> Option<Traversal> {
        let cw = field.cell_world as f64;
        let ax = (a.x - field.origin_x) as f64 / cw;
        let ay = (a.y - field.origin_y) as f64 / cw;
        let bx = (b.x - field.origin_x) as f64 / cw;
        let by = (b.y - field.origin_y) as f64 / cw;
        let (dx, dy) = (bx - ax, by - ay);
        let len_m = (dx * dx + dy * dy).sqrt() * field.cell_size_m;

        // Bound: a straight chord cannot touch more cells than the grid's
        // own perimeter walk, with slack for the corner-doubling.
        let limit = 4 * (field.cols + field.rows) as usize + 8;
        let mut walk = Supercover::new(ax, ay, bx, by, limit);

        let mut cost = 0.0f64;
        let mut touched_unknown = false;
        let mut buoy_cells = 0u32;
        // A corner crossing touches its two corner-adjacent cells at a single
        // point. One blocked corner cell is not entered and cannot hide a
        // hazard there: hazard outlines are stamped by supercover, so an
        // outline through that point would have blocked the traversed cells
        // too. Only both blocked is a diagonal wall the chord would slip
        // through. Refusing on either would leave a staircase along every
        // diagonal wall.
        let mut corner_blocked: Option<bool> = None;
        for c in &mut walk {
            let walkable = field.walkable(c.x, c.y);
            if c.span() == 0.0 {
                match corner_blocked.take() {
                    None => corner_blocked = Some(!walkable),
                    Some(other) if other && !walkable => return None,
                    Some(_) => {}
                }
                if walkable {
                    touched_unknown |= field.unknown(c.x, c.y);
                }
                continue;
            }
            if !walkable {
                return None;
            }
            touched_unknown |= field.unknown(c.x, c.y);
            // A corner-adjacent cell has a zero span: it is checked for
            // passability and unknown-ness but charges no cost.
            cost += c.span() * len_m * field.multiplier(c.x, c.y);
            if field.buoy.get(field.id(c.x, c.y) as usize) == Some(&true) {
                buoy_cells += 1;
            }
        }
        // Anything but reaching `b`'s own cell means the chord was not proven
        // clear all the way: refuse it.
        if walk.end() != SupercoverEnd::Reached {
            return None;
        }
        Some(Traversal {
            cost_mm: (cost * super::cost::MM_PER_M).round() as i64,
            touched_unknown,
            buoy_cells,
        })
    }
}

/// The heading of `a`→`b` in degrees, from world deltas. WebMercator is
/// conformal, so no latitude correction is needed for an angle.
fn heading_deg(a: WorldXy, b: WorldXy) -> f64 {
    ((b.y - a.y) as f64).atan2((b.x - a.x) as f64).to_degrees()
}

fn turn_deg(prev: WorldXy, at: WorldXy, next: WorldXy) -> f64 {
    let mut d = heading_deg(at, next) - heading_deg(prev, at);
    while d > 180.0 {
        d -= 360.0;
    }
    while d < -180.0 {
        d += 360.0;
    }
    d.abs()
}

/// The raw sub-path's integrated cost from `points[i]` to `points[mid]`,
/// including the turn cost of every bend it contains. Without the turn term a
/// shortcut that removes three bends would be rejected whenever it cost a
/// metre more.
fn raw_subpath_cost_mm(
    field: &Field,
    points: &[WorldXy],
    i: usize,
    mid: usize,
    turn_weight: f64,
) -> Option<(i64, u32)> {
    let mut total: i64 = 0;
    let mut buoy: u32 = 0;
    for k in i..mid {
        let t = Traversal::los(field, points[k], points[k + 1])?;
        total = total.saturating_add(t.cost_mm);
        buoy = buoy.saturating_add(t.buoy_cells);
    }
    for k in (i + 1)..mid {
        total = total.saturating_add(turn_cost_mm(
            turn_deg(points[k - 1], points[k], points[k + 1]),
            turn_weight,
        ));
    }
    Some((total, buoy))
}

/// String-pulling with a cost-integrating line of sight: a shortcut is
/// accepted only when it is traversable and no more expensive than the
/// sub-path it replaces. Without the cost half every cost-motivated bulge
/// would collapse back to the direct line.
fn simplify(field: &Field, points: &[WorldXy], turn_weight: f64) -> Vec<WorldXy> {
    if points.len() <= 2 {
        return points.to_vec();
    }
    let mut result = vec![points[0]];
    let mut i = 0usize;
    while i < points.len() - 1 {
        let (mut lo, mut hi) = (i + 1, points.len() - 1);
        while lo < hi {
            let mid = lo + (hi - lo).div_ceil(2); // bias high: find the furthest reachable index
            let ok = match Traversal::los(field, points[i], points[mid]) {
                None => false,
                Some(t) => match raw_subpath_cost_mm(field, points, i, mid, turn_weight) {
                    None => false,
                    // Also never cross more side-of-mark cells than the raw
                    // sub-path: those zones are a few cells across, so the
                    // length the shortcut saves over the grid staircase would
                    // otherwise pay for cutting straight through them.
                    Some((raw, raw_buoy)) => {
                        (t.cost_mm as f64) <= (raw as f64) * (1.0 + SHORTCUT_COST_TOLERANCE)
                            && t.buoy_cells <= raw_buoy
                    }
                },
            };
            if ok {
                lo = mid;
            } else {
                hi = mid - 1;
            }
        }
        result.push(points[lo]);
        i = lo;
    }
    result
}

/// Where [`search`] reads each widen attempt's constraints from: one set
/// for every attempt (an [`ArtifactConstraints`] itself), or a set
/// cropped to each attempt's own corridor (`super::AttemptCrops`).
pub(super) trait AttemptConstraints {
    /// The set widen attempt `attempt` (its index in [`widen_attempts`] for
    /// the canonical endpoints) searches on, holding at least every piece of
    /// geometry that attempt's fields read, in either `relax` pass.
    fn attempt(&self, attempt: u32) -> &ArtifactConstraints;
    /// `false` only when no attempt's set has any `depth_band` ring, so
    /// a `relax` pass would rebuild the very fields the strict one had.
    fn may_relax(&self) -> bool;
}

impl AttemptConstraints for ArtifactConstraints {
    fn attempt(&self, _: u32) -> &ArtifactConstraints {
        self
    }
    fn may_relax(&self) -> bool {
        !self.depth_band.is_empty()
    }
}

/// What one corridor attempt produced.
pub(super) struct SearchOutcome {
    pub waypoints: Vec<WorldXy>,
    pub graced_legs: Vec<bool>,
    pub cost_mm: i64,
    pub nodes_expanded: u32,
    pub cols: u32,
    pub rows: u32,
    pub cell_size_m: f64,
    pub ladder_cell_m: f64,
    pub finest_allowed_cell_m: f64,
    pub blocked_cells: u32,
    pub unknown_cells: u32,
    pub corridor_widen_attempts: u32,
    pub start_snap_m: f64,
    pub end_snap_m: f64,
}

/// Run the widen ladder until a corridor produces a path. `None` when none
/// does: there is no partial route.
pub(super) fn search(
    from: WorldXy,
    to: WorldXy,
    constraints: &dyn AttemptConstraints,
    weights: &ArtifactWeights,
    grace_radius_m: f64,
    force_finest: bool,
    relax_depth_band: bool,
) -> Option<SearchOutcome> {
    for (attempt, pad_m) in widen_attempts(from, to) {
        let constraints = constraints.attempt(attempt);
        let corridor = corridor_with_pad(from, to, pad_m);
        let Some(mut field) = build_field(
            &corridor,
            constraints,
            weights,
            from,
            to,
            grace_radius_m,
            force_finest,
            relax_depth_band,
        ) else {
            continue;
        };
        // An endpoint may be snapped only within the grace radius, a true
        // ground distance (see `nearest_walkable`).
        let max_ground_m = grace_radius_m.max(0.0);
        let Some(start) = nearest_walkable(&field, field.cell_of(from), from, max_ground_m) else {
            continue;
        };
        let Some(goal) = nearest_walkable(&field, field.cell_of(to), to, max_ground_m) else {
            continue;
        };
        let start_pt = field.centre_of(start);
        let goal_pt = field.centre_of(goal);

        let (mut raw, mut cost_mm, mut expanded) = if start == goal {
            (vec![field.id(start.0, start.1)], 0i64, 1u32)
        } else {
            astar(&field, start, goal)?
        };

        // Lateral marks need the channel axis at the mark, which only a found
        // path gives: stamp their wrong sides along this path's local heading,
        // then search again only if the path itself crosses a newly penalised
        // cell. If it does not, raising the cost of cells off the path cannot
        // make any other path cheaper.
        if buoyage_on(weights) && start != goal {
            let centres: Vec<WorldXy> = raw
                .iter()
                .map(|&id| field.centre_of(((id % field.cols) as i32, (id / field.cols) as i32)))
                .collect();
            let newly = stamp_lateral_marks(&mut field, constraints, weights, &centres);
            if !newly.is_empty() {
                let mut hit = vec![false; field.flags.len()];
                for &i in &newly {
                    hit[i as usize] = true;
                }
                if raw.iter().any(|&i| hit[i as usize]) {
                    if let Some((r, c, e)) = astar(&field, start, goal) {
                        raw = r;
                        cost_mm = c;
                        expanded = expanded.saturating_add(e);
                    }
                }
            }
        }

        let dense: Vec<WorldXy> = raw
            .iter()
            .map(|&id| field.centre_of(((id % field.cols) as i32, (id / field.cols) as i32)))
            .collect();
        // Two passes: the raw path is an octile staircase, and charging turn
        // cost on its 45° grid steps would make any chord look cheap, cutting
        // across shallows in a bend. Straighten without turn cost first, so
        // the second pass only pays for the real bends.
        let mut waypoints = simplify(&field, &dense, 0.0);
        if weights.turn_cost_weight > 0.0 {
            waypoints = simplify(&field, &waypoints, weights.turn_cost_weight);
        }
        if waypoints.len() < 2 {
            waypoints = vec![start_pt, goal_pt];
        }

        let graced_legs = waypoints
            .windows(2)
            .map(|w| {
                Traversal::los(&field, w[0], w[1])
                    .map(|t| t.touched_unknown)
                    .unwrap_or(true)
            })
            .collect();

        return Some(SearchOutcome {
            start_snap_m: ground_distance_m(from, waypoints[0], field.ground_scale),
            end_snap_m: ground_distance_m(to, *waypoints.last().unwrap(), field.ground_scale),
            waypoints,
            graced_legs,
            cost_mm,
            nodes_expanded: expanded,
            cols: field.cols,
            rows: field.rows,
            cell_size_m: field.cell_size_m,
            ladder_cell_m: field.ladder_cell_m,
            finest_allowed_cell_m: field.finest_allowed_cell_m,
            blocked_cells: field.blocked_count(),
            unknown_cells: field.unknown_count(),
            corridor_widen_attempts: attempt,
        });
    }
    None
}

/// The padded box for one widen attempt. Symmetric in `from`/`to`
/// (`min`/`max`, and a midpoint that is the same either way round), so
/// `route(A,B)` and `route(B,A)` see the same search space.
fn corridor_with_pad(from: WorldXy, to: WorldXy, pad_m: f64) -> Corridor {
    let centre = WorldXy::new(
        ((from.x as i64 + to.x as i64) / 2) as i32,
        ((from.y as i64 + to.y as i64) / 2) as i32,
    );
    let pad = radius_world_units(centre, pad_m) as i32;
    Corridor {
        xmin: from.x.min(to.x).saturating_sub(pad),
        xmax: from.x.max(to.x).saturating_add(pad),
        ymin: from.y.min(to.y).saturating_sub(pad),
        ymax: from.y.max(to.y).saturating_add(pad),
    }
}

pub(super) fn ground_distance_m(a: WorldXy, b: WorldXy, ground_scale: f64) -> f64 {
    let (x0, y0) = sm_from_world(a, a);
    let (x1, y1) = sm_from_world(b, a);
    (((x1 - x0).powi(2) + (y1 - y0).powi(2)).sqrt()) * ground_scale
}

/// Sum of ground-metre distances along consecutive `points`.
///
/// The `ground_scale` reference is the midpoint of the path's own y range, not
/// `points[0]`, so reversing the point list does not change it. The sum itself
/// is run once per route, on the canonical point order, because float addition
/// is not associative.
pub(super) fn path_distance_m(points: &[WorldXy]) -> f64 {
    if points.len() < 2 {
        return 0.0;
    }
    let reference = points[0];
    let (mut ymin, mut ymax) = (i32::MAX, i32::MIN);
    for p in points {
        ymin = ymin.min(p.y);
        ymax = ymax.max(p.y);
    }
    let mid_y = ((ymin as i64 + ymax as i64) / 2) as i32;
    let ground_scale = worldy_to_lat(mid_y).to_radians().cos();
    points
        .windows(2)
        .map(|w| {
            let (x0, y0) = sm_from_world(w[0], reference);
            let (x1, y1) = sm_from_world(w[1], reference);
            ((x1 - x0).powi(2) + (y1 - y0).powi(2)).sqrt()
        })
        .sum::<f64>()
        * ground_scale
}

pub(super) fn to_lonlat(p: WorldXy) -> (f64, f64) {
    (worldx_to_lon(p.x), worldy_to_lat(p.y))
}

pub(super) fn from_lonlat(lon: f64, lat: f64) -> WorldXy {
    lat_lon_to_world(lat, lon)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::coords::lat_lon_to_world;
    use crate::coverage::signed_area2_world;
    use crate::routing::artifact::{ArtifactConstraints, ArtifactWeights};

    const LAT: f64 = 55.0;
    const LON: f64 = 12.0;

    fn square(lat: f64, lon: f64, half_side_m: f64) -> Vec<WorldXy> {
        let dlat = half_side_m / 111_320.0;
        let dlon = half_side_m / (111_320.0 * lat.to_radians().cos());
        let mut ring = vec![
            lat_lon_to_world(lat - dlat, lon - dlon),
            lat_lon_to_world(lat - dlat, lon + dlon),
            lat_lon_to_world(lat + dlat, lon + dlon),
            lat_lon_to_world(lat + dlat, lon - dlon),
        ];
        if signed_area2_world(&ring) < 0 {
            ring.reverse();
        }
        ring
    }

    fn field_with(hard: Vec<Vec<WorldXy>>) -> Field {
        let c = ArtifactConstraints {
            hard,
            compilation_scale: 10_000,
            catzoc_horizontal_m: 0.0,
            ..ArtifactConstraints::default()
        };
        let from = lat_lon_to_world(LAT, LON - 0.02);
        let to = lat_lon_to_world(LAT, LON + 0.02);
        let corridor = corridor_with_pad(from, to, CORRIDOR_PAD_FLOOR_M);
        build_field(
            &corridor,
            &c,
            &ArtifactWeights::default(),
            from,
            to,
            0.0,
            false,
            false,
        )
        .unwrap()
    }

    #[test]
    fn the_grid_lattice_is_globally_anchored_not_corridor_anchored() {
        // Two queries whose corridors differ by a few world units must land on
        // the same lattice, so two nearby clicks give the same endpoints.
        let f = field_with(vec![]);
        assert_eq!(f.origin_x % f.cell_world, 0);
        assert_eq!(f.origin_y % f.cell_world, 0);
    }

    #[test]
    fn a_cell_centre_round_trips_through_cell_of() {
        let f = field_with(vec![]);
        for (x, y) in [(0, 0), (3, 7), (f.cols as i32 - 1, f.rows as i32 - 1)] {
            assert_eq!(f.cell_of(f.centre_of((x, y))), (x, y));
        }
    }

    #[test]
    fn los_refuses_a_chord_through_a_blocked_cell_and_costs_a_clear_one() {
        let obstacle = square(LAT, LON, 400.0);
        let f = field_with(vec![obstacle]);
        let a = lat_lon_to_world(LAT, LON - 0.02);
        let b = lat_lon_to_world(LAT, LON + 0.02);
        assert!(
            Traversal::los(&f, a, b).is_none(),
            "a chord straight through the obstacle must be refused"
        );
        let clear = Traversal::los(&f, a, lat_lon_to_world(LAT - 0.01, LON - 0.015))
            .expect("a chord in open water is clear");
        assert!(clear.cost_mm > 0);
    }

    #[test]
    fn los_passes_one_blocked_corner_cell_but_not_a_diagonal_wall() {
        // A chord from cell centre to cell centre two cells diagonally
        // away crosses exact cell corners. One blocked corner-adjacent
        // cell is only touched at a point; both blocked is a wall.
        let mut f = field_with(vec![]);
        let (cx, cy) = (f.cols as i32 / 2, f.rows as i32 / 2);
        let a = f.centre_of((cx, cy));
        let b = f.centre_of((cx + 2, cy + 2));
        assert!(Traversal::los(&f, a, b).is_some(), "open water");

        let block = |f: &mut Field, x: i32, y: i32| {
            let i = f.id(x, y) as usize;
            f.flags[i] |= F_HARD;
        };
        block(&mut f, cx + 1, cy);
        assert!(
            Traversal::los(&f, a, b).is_some(),
            "a single blocked corner cell is touched, not entered"
        );
        block(&mut f, cx, cy + 1);
        assert!(
            Traversal::los(&f, a, b).is_none(),
            "two diagonally touching blocked cells are a wall"
        );
    }

    #[test]
    fn los_is_symmetric_in_both_cost_and_passability() {
        let f = field_with(vec![square(LAT + 0.01, LON, 300.0)]);
        let a = lat_lon_to_world(LAT - 0.01, LON - 0.02);
        let b = lat_lon_to_world(LAT - 0.005, LON + 0.02);
        let ab = Traversal::los(&f, a, b).expect("clear");
        let ba = Traversal::los(&f, b, a).expect("clear");
        // Sampling the same cells in the opposite order can differ by at
        // most rounding of the final millimetre.
        assert!(
            (ab.cost_mm - ba.cost_mm).abs() <= 1,
            "{} vs {}",
            ab.cost_mm,
            ba.cost_mm
        );
    }

    #[test]
    fn a_diagonal_barrier_is_not_hopped_by_the_search() {
        // Two blocked cells touching only at a corner: an 8-connected search
        // without corner-cut prevention walks straight between them.
        let f = field_with(vec![]);
        let mut f = f;
        let mid = (f.cols as i32 / 2, f.rows as i32 / 2);
        let a = (mid.0, mid.1);
        let b = (mid.0 + 1, mid.1 + 1);
        let (ia, ib) = (f.id(a.0, a.1) as usize, f.id(b.0, b.1) as usize);
        f.flags[ia] |= F_HARD;
        f.flags[ib] |= F_HARD;
        // The only way from (mid.0+1, mid.1) to (mid.0, mid.1+1) that
        // does not go the long way round is the forbidden diagonal.
        let start = (mid.0 + 1, mid.1);
        let goal = (mid.0, mid.1 + 1);
        let (path, _, _) = astar(&f, start, goal).expect("a long way round exists");
        assert!(
            path.len() > 2,
            "the search must not slip through the corner: {path:?}"
        );
    }

    #[test]
    fn nearest_walkable_is_bounded_by_the_grace_radius_in_ground_metres() {
        let mut f = field_with(vec![]);
        // Block a solid disc of radius ~5 cells around the centre.
        let mid = (f.cols as i32 / 2, f.rows as i32 / 2);
        for dy in -5..=5 {
            for dx in -5..=5 {
                if f.in_range(mid.0 + dx, mid.1 + dy) {
                    let id = f.id(mid.0 + dx, mid.1 + dy) as usize;
                    f.flags[id] |= F_HARD;
                }
            }
        }
        let anchor = f.centre_of(mid);
        assert!(
            nearest_walkable(&f, mid, anchor, 2.0 * f.cell_size_m).is_none(),
            "2 cells' worth of metres is not enough"
        );
        assert!(
            nearest_walkable(&f, mid, anchor, 12.0 * f.cell_size_m).is_some(),
            "12 cells' worth of metres is"
        );
    }

    /// The radius is a true ground distance, not a step count: a diagonal
    /// neighbour is one step away but `sqrt(2)` cells off, so it must be
    /// rejected at a radius of one cell and accepted at its true distance.
    #[test]
    fn the_grace_radius_is_ground_distance_not_chebyshev_steps() {
        let mut f = field_with(vec![]);
        let mid = (f.cols as i32 / 2, f.rows as i32 / 2);
        let cs = f.cell_size_m;
        // Block only `mid` itself, so the search must step outward.
        let id = f.id(mid.0, mid.1) as usize;
        f.flags[id] |= F_HARD;
        let anchor = f.centre_of(mid);

        // A radius of one cell's diagonal (cs * sqrt(2)) reaches the diagonal
        // neighbour...
        let diagonal_radius = cs * std::f64::consts::SQRT_2;
        assert!(
            nearest_walkable(&f, mid, anchor, diagonal_radius).is_some(),
            "a diagonal neighbour at exactly cs*sqrt(2) must be reachable"
        );

        // ...but a radius of one cell (cs) must not accept it, even though it
        // is one grid step away. Every orthogonal neighbour is blocked too, so
        // the only walkable cells within one step are the four diagonals, all
        // out of range at radius `cs`.
        for &(dx, dy) in &[(1, 0), (-1, 0), (0, 1), (0, -1)] {
            let (nx, ny) = (mid.0 + dx, mid.1 + dy);
            let id = f.id(nx, ny) as usize;
            f.flags[id] |= F_HARD;
        }
        assert!(
            nearest_walkable(&f, mid, anchor, cs).is_none(),
            "a diagonal neighbour must not be accepted at a radius shorter than its true distance"
        );
    }
}
