// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! The mesh as one boat sees it: which triangles are open, where the nearest
//! unusable water is, and which side of every mark to keep. Depends on draft,
//! mast height and the preference weights but not on the trip, so it is built
//! once (about a second for a national set on a Raspberry Pi) and kept.

use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, OnceLock};

use rayon::prelude::*;
use rstar::primitives::GeomWithData;
use rstar::RTree;

use super::sparse::{Sparse, RUN};
use super::{
    crosses, length, lerp, metres_per_unit, Mark, Mesh, DEPTH_ANY, FLAG_ATBA, FLAG_CAUTION,
    FLAG_CHARTED, FLAG_RESTRICTED, FLAG_SURVEY, FLAG_TSS, NONE, P,
};
use crate::routing::buoyage::{IalaRegion, LateralSide};

/// Lookup grid cell, world units (~350 m at 56°N).
pub(super) const CELL: f64 = 8192.0;
/// Pieces of shore that are looked at or skipped together.
const BUNDLE: usize = 8;
/// Grid cells along a side of those that are looked at together: a part of [`RUN`].
const WIDE: usize = 8;
/// Extra cost per metre right at a shoal's edge, fading over this distance,
/// whatever the configured preference: a route never hugs an edge for free.
const EDGE_COST: f64 = 10.0;
const EDGE_M: f64 = 15.0;
/// Extra cost per metre within the configured lateral clearance. Not a
/// wall — the final check is — but dear enough to go round.
const MARGIN_COST: f64 = 50.0;
/// Extra cost per metre through a "may be deep enough" depth area.
const DEPTH_BAND_COST: f64 = 20.0;
/// A poor survey costs nothing over water charted this much deeper than the
/// boat needs: twice what CATZOC C may be wrong by at 10 m.
const SURVEY_SPARE_DM: i16 = 50;
/// What pleasant water is worth when choosing between ways that differ in
/// kind: this much of what it is worth to the line itself. At a higher price a
/// shallow fjord sends boats round a whole country instead of through it.
pub(super) const GENTLE: f64 = 0.25;
/// `Tri::lo` where the chart gives no depth.
const UNKNOWN_DM: i16 = (DEPTH_ANY * 10.0) as i16;
/// How far a cardinal mark's wrong side reaches, metres.
const CARDINAL_M: f64 = 500.0;
/// How far marks are paired with one another, metres.
const PAIR_M: f64 = 500.0;
/// A red and a green closer than this are a harbour entrance.
const HARBOUR_M: f64 = 60.0;

/// Soft costs, per metre on top of the metre itself. `0` turns one off.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Weights {
    pub tss: f64,
    pub caution: f64,
    pub survey: f64,
    pub avoid_depth: f64,
    pub prefer_depth: f64,
    pub shoal: f64,
    pub shoal_radius_m: f64,
    pub buoy: f64,
    pub buoy_radius_m: f64,
    /// Metres of pleasant water one course change is worth.
    pub turn_m: f64,
}

/// Everything a [`Layer`] depends on besides the mesh.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct LayerParams {
    /// Decimetres: water must be charted at least this deep.
    pub required_dm: i16,
    /// Decimetres. `None`: no clearance check at all.
    pub air_dm: Option<i16>,
    /// Decimetres: upper edges of the two "prefer deeper" tiers.
    pub avoid_dm: i16,
    pub prefer_dm: i16,
    pub lateral_margin_m: f64,
    pub allow_restricted: bool,
    /// Also open depth areas that only MAY be deep enough.
    pub relaxed: bool,
    pub iala_region: IalaRegion,
    pub weights: Weights,
}

/// A half-disc round a mark that costs to be in.
#[derive(Clone)]
pub(super) struct Zone {
    pub(super) at: P,
    /// Unit vector away from the channel; zero when unknown.
    wrong: P,
    pub(super) radius: f64,
    /// Within this (units) either side costs: keep off the buoy itself.
    clear: f64,
    /// One of a red/green pair to pass between.
    gate: bool,
}

/// A line from a mark across its wrong side: crossing it costs once.
#[derive(Clone)]
pub(super) struct Fence {
    /// Where the mark is.
    pub(super) a: P,
    b: P,
    cost: f64,
}

impl Zone {
    /// As plain numbers, to be kept ([`super::ready`]).
    pub(super) fn numbers(&self) -> [f64; 7] {
        let ([x, y], [wx, wy]) = (self.at, self.wrong);
        let gate = f64::from(u8::from(self.gate));
        [x, y, wx, wy, self.radius, self.clear, gate]
    }

    pub(super) fn from_numbers([x, y, wx, wy, radius, clear, gate]: [f64; 7]) -> Zone {
        Zone {
            at: [x, y],
            wrong: [wx, wy],
            radius,
            clear,
            gate: gate != 0.0,
        }
    }
}

impl Fence {
    pub(super) fn numbers(&self) -> [f64; 5] {
        [self.a[0], self.a[1], self.b[0], self.b[1], self.cost]
    }

    pub(super) fn from_numbers([ax, ay, bx, by, cost]: [f64; 5]) -> Fence {
        Fence {
            a: [ax, ay],
            b: [bx, by],
            cost,
        }
    }
}

/// A lateral mark: where, and is it to port coming in?
struct Lateral {
    at: P,
    side: LateralSide,
}

/// Which way a lateral mark's channel lies.
#[derive(Clone, Copy)]
struct Channel {
    /// Unit vector towards the channel; zero when unknown.
    dir: P,
    /// Longest fence allowed, metres.
    fence_m: f64,
}

pub struct Layer {
    pub(super) mesh: Arc<Mesh>,
    pub(super) params: LayerParams,
    /// Per triangle: 0 closed, 1 open, 2 open only because relaxed.
    pub(super) open: Vec<u8>,
    pub(super) origin: P,
    pub(super) nx: usize,
    pub(super) ny: usize,
    /// Cells from one row to the next: `nx` and some that are never used.
    row: usize,
    /// Edges between open and closed water, listed per grid cell
    /// (`shore[start[c]..start[c + 1]]`).
    start: Sparse<u32>,
    pub(super) shore: Vec<[i32; 4]>,
    /// The box round every `BUNDLE` of them in a row: low corner, high corner.
    shore_box: Vec<[i32; 4]>,
    pub(super) zones: Vec<Zone>,
    pub(super) fences: Vec<Fence>,
    /// Per grid cell, which of `near_marks` it uses (0: none). Empty when
    /// marks cost nothing.
    marks_at: Option<Sparse<u32>>,
    near_marks: Vec<NearMarks>,
    /// Per grid cell: no shoal or mark near enough to cost anything.
    quiet: Sparse<bool>,
    /// Per `WIDE` by `WIDE` of them: all are quiet.
    calm: Sparse<bool>,
    /// The network of ways through this water, made when first asked for.
    net: OnceLock<super::net::Net>,
    /// It is on disk as well ([`super::ready`]).
    pub(super) on_disk: AtomicBool,
}

#[derive(Default)]
pub(super) struct NearMarks {
    pub(super) zones: Vec<u32>,
    pub(super) fences: Vec<u32>,
}

/// Finds the triangle at a point, within the grid cells it was built for.
pub(super) struct Locator(HashMap<(i64, i64), Vec<u32>>);

impl Locator {
    pub(super) fn find(&self, layer: &Layer, p: P) -> Option<u32> {
        let here = self.0.get(&layer.cell(p))?;
        here.iter().copied().find(|&t| layer.mesh.contains(t, p))
    }
}

fn dot(a: P, b: P) -> f64 {
    a[0] * b[0] + a[1] * b[1]
}

fn scale(a: P, k: f64) -> P {
    [a[0] * k, a[1] * k]
}

fn offset(a: P, dir: P, k: f64) -> P {
    [a[0] + dir[0] * k, a[1] + dir[1] * k]
}

/// What sort of water a triangle is.
pub(super) struct Kind {
    pub shallow: bool,
    pub shallowish: bool,
    pub lane: bool,
    pub caution: bool,
    pub poor_survey: bool,
}

impl Layer {
    pub fn new(mesh: Arc<Mesh>, params: LayerParams) -> Layer {
        let mut layer = Layer::bare(mesh, params);
        if layer.marks_count() {
            let (zones, fences) = layer.place_marks();
            layer.set_marks(zones, fences);
        }
        layer.quiet = layer.quiet_cells();
        layer.calm = layer.calm_cells();
        layer
    }

    /// From what was worked out before. `None` when `patch_of` belongs to
    /// other water.
    pub(super) fn kept(
        mesh: Arc<Mesh>,
        params: LayerParams,
        patch_of: &[u32],
        zones: Vec<Zone>,
        fences: Vec<Fence>,
    ) -> Option<Layer> {
        let mut layer = Layer::bare(mesh, params);
        let both = layer.open.par_iter().zip(patch_of);
        if !both.all(|(open, p)| (*open != 0) == (*p != NONE)) {
            return None;
        }
        if layer.marks_count() {
            layer.set_marks(zones, fences);
        }
        layer.quiet = layer.quiet_cells();
        layer.calm = layer.calm_cells();

        Some(layer)
    }

    /// With its network, as kept.
    pub(super) fn with_net(mut self, net: super::net::Net) -> Option<Layer> {
        self.on_disk = AtomicBool::new(true);
        self.net.set(net).ok()?;
        Some(self)
    }

    fn marks_count(&self) -> bool {
        self.params.weights.buoy > 0.0 && self.params.weights.buoy_radius_m > 0.0
    }

    /// All that takes no time: open water and its shore.
    fn bare(mesh: Arc<Mesh>, params: LayerParams) -> Layer {
        let state = |t: &super::Tri| {
            let blocked = t.flags & FLAG_CHARTED == 0
                || params.air_dm.is_some_and(|a| t.air <= a)
                || (!params.allow_restricted && t.flags & FLAG_RESTRICTED != 0);
            if blocked {
                0
            } else if t.lo >= params.required_dm {
                1
            } else if params.relaxed && t.hi > params.required_dm {
                2
            } else {
                0
            }
        };
        let open: Vec<u8> = mesh.tris.par_iter().map(state).collect();
        let (lo, hi) = mesh.bounds();
        let nx = ((hi[0] - lo[0]) / CELL) as usize + 1;
        let ny = ((hi[1] - lo[1]) / CELL) as usize + 1;
        let row = nx.next_multiple_of(RUN);
        let (start, shore) = shoreline(&mesh, &open, lo, row, ny);
        Layer {
            mesh,
            params,
            open,
            origin: lo,
            nx,
            ny,
            row,
            start,
            shore_box: shore.par_chunks(BUNDLE).map(around).collect(),
            shore,
            zones: vec![],
            fences: vec![],
            marks_at: None,
            near_marks: vec![NearMarks::default()],
            quiet: Sparse::of_nothing(),
            calm: Sparse::of_nothing(),
            net: OnceLock::new(),
            on_disk: AtomicBool::new(false),
        }
    }

    /// The network, if some search has asked for it already.
    pub(super) fn net_if_made(&self) -> Option<&super::net::Net> {
        self.net.get()
    }

    pub(super) fn net(&self) -> &super::net::Net {
        self.net.get_or_init(|| super::net::Net::new(self))
    }

    fn cell(&self, p: P) -> (i64, i64) {
        (
            ((p[0] - self.origin[0]) / CELL).floor() as i64,
            ((p[1] - self.origin[1]) / CELL).floor() as i64,
        )
    }

    /// Grid cells of the box `lo..hi`, clamped to the grid.
    fn cells(&self, lo: P, hi: P) -> impl Iterator<Item = usize> + use<> {
        let (a, b) = (self.cell(lo), self.cell(hi));
        let (nx, ny, row) = (self.nx as i64, self.ny as i64, self.row as i64);
        (a.1.max(0)..=b.1.min(ny - 1))
            .flat_map(move |y| (a.0.max(0)..=b.0.min(nx - 1)).map(move |x| (y * row + x) as usize))
    }

    /// Metres to the nearest water this boat cannot use, at most `max`.
    pub(super) fn clearance(&self, p: P, max: f64) -> f64 {
        let m = metres_per_unit(p[1]);
        let u = max / m;
        let mut best = u * u;
        let (nx, ny, row) = (self.nx as i64, self.ny as i64, self.row as i64);
        let (a, b) = (
            self.cell(offset(p, [-1.0, -1.0], u)),
            self.cell(offset(p, [1.0, 1.0], u)),
        );
        let (x0, x1) = (a.0.max(0), b.0.min(nx - 1));
        for y in a.1.max(0)..=b.1.min(ny - 1) {
            if x0 > x1 {
                break;
            }
            // Cells of a row lie side by side in `shore`.
            let from = self.start.get((y * row + x0) as usize) as usize;
            let to = self.start.get((y * row + x1) as usize + 1) as usize;
            for k in from / BUNDLE..to.div_ceil(BUNDLE) {
                let b = &self.shore_box[k];
                let off = |i: usize| {
                    let (lo, hi) = (f64::from(b[i]) - p[i], p[i] - f64::from(b[i + 2]));
                    lo.max(hi).max(0.0)
                };
                if off(0).powi(2) + off(1).powi(2) >= best {
                    continue;
                }
                for s in &self.shore[from.max(k * BUNDLE)..to.min((k + 1) * BUNDLE)] {
                    let (cx, cy) = (s[0] as f64, s[1] as f64);
                    let (dx, dy) = ((s[2] - s[0]) as f64, (s[3] - s[1]) as f64);
                    let t = ((p[0] - cx) * dx + (p[1] - cy) * dy) / (dx * dx + dy * dy).max(1e-9);
                    let t = t.clamp(0.0, 1.0);
                    let d = (p[0] - cx - t * dx).powi(2) + (p[1] - cy - t * dy).powi(2);
                    best = best.min(d);
                }
            }
        }
        best.sqrt() * m
    }

    pub(super) fn at_edge(&self, p: P) -> bool {
        self.clearance(p, 5.0) < 0.1
    }

    /// Metres along unit `dir` to the first unusable water, if within `max`.
    fn ray(&self, p: P, dir: P, max: f64) -> Option<f64> {
        let mut d = 0.0;
        while d < max {
            let n = self.clearance(offset(p, dir, d / metres_per_unit(p[1])), 100.0);
            if n < 3.0 {
                return Some(d);
            }
            d += n;
        }
        None
    }

    fn marks_near(&self, cell: (i64, i64)) -> &NearMarks {
        let (x, y) = cell;
        let inside = x >= 0 && y >= 0 && x < self.nx as i64 && y < self.ny as i64;
        let which = match &self.marks_at {
            Some(at) if inside => at.get(y as usize * self.row + x as usize),
            _ => 0,
        };
        &self.near_marks[which as usize]
    }

    /// `(extra cost per metre, clearance in metres)` at a point: nearness
    /// to shoals and the wrong side of marks.
    pub(super) fn point_cost(&self, p: P) -> (f64, f64) {
        self.point_cost_within(p, f64::MAX)
    }

    /// The same where the nearest shoal is known to be `reach` off at most
    /// (or too far off to matter): there is no need to look farther.
    pub(super) fn point_cost_within(&self, p: P, reach: f64) -> (f64, f64) {
        let w = &self.params.weights;
        let margin = self.params.lateral_margin_m;
        let far = self.far();
        if self.quiet_at(p) {
            return (0.0, far);
        }
        let d = self.clearance(p, far.min(reach));
        let mut c = EDGE_COST * (1.0 - d / EDGE_M).max(0.0);
        if w.shoal_radius_m > 0.0 {
            c += w.shoal * (1.0 - d / w.shoal_radius_m).max(0.0);
        }
        if d < margin {
            c += MARGIN_COST;
        }
        for &z in &self.marks_near(self.cell(p)).zones {
            let z = &self.zones[z as usize];
            let v = [p[0] - z.at[0], p[1] - z.at[1]];
            let r = length(v[0], v[1]);
            c += w.buoy * (1.0 - r / (4.0 * z.clear)).max(0.0);
            if r <= z.clear || (r <= z.radius && dot(v, z.wrong) > 0.0) {
                c += w.buoy;
                break;
            }
        }
        (c, d)
    }

    /// Nothing near enough to cost anything, anywhere in this grid cell.
    fn quiet_at(&self, p: P) -> bool {
        let (x, y) = self.cell(p);
        let inside = x >= 0 && y >= 0 && x < self.nx as i64 && y < self.ny as i64;
        inside && self.quiet.get(y as usize * self.row + x as usize)
    }

    fn quiet_cells(&self) -> Sparse<bool> {
        let far = self.far();
        Sparse::new(self.ny * self.row, false, |first, out| {
            let (y, from) = (first / self.row, first % self.row);
            // World units per metre vary with latitude: take the most.
            let top = self.origin[1] + y as f64 * CELL;
            let m = metres_per_unit(top).min(metres_per_unit(top + CELL));
            let k = (far / m / CELL).ceil() as usize;
            let rows = y.saturating_sub(k)..=(y + k).min(self.ny - 1);
            let no_shore = |x0: usize, x1: usize| {
                let (x0, x1) = (x0.saturating_sub(k), (x1 + k).min(self.nx - 1));
                let at = |y: usize, x: usize| self.start.get(y * self.row + x);
                rows.clone().all(|y| at(y, x0) == at(y, x1 + 1))
            };
            let marks = self.marks_at.as_ref();
            if marks.is_none_or(|m| m.same(first) == Some(0)) && no_shore(from, from + RUN - 1) {
                return Some(true);
            }
            for (x, quiet) in (from..self.nx).zip(out) {
                let which = marks.map_or(0, |m| m.get(y * self.row + x));
                *quiet = no_shore(x, x) && self.near_marks[which as usize].zones.is_empty();
            }
            None
        })
    }

    fn calm_cells(&self) -> Sparse<bool> {
        let row = self.row / WIDE;
        Sparse::new(self.ny / WIDE * row, false, |first, out| {
            for (i, calm) in out
                .iter_mut()
                .enumerate()
                .take(self.ny / WIDE * row - first)
            {
                let (x, y) = ((first + i) % row * WIDE, (first + i) / row * WIDE);
                *calm = x + WIDE <= self.nx
                    && (y..y + WIDE).all(|y| {
                        let from = y * self.row + x;
                        // Runs hold a whole number of these.
                        let whole = self.quiet.same(from);
                        whole.unwrap_or_else(|| (from..from + WIDE).all(|i| self.quiet.get(i)))
                    });
            }
            None
        })
    }

    /// Where nothing costs anything: how far that goes on at least from `a` along
    /// `by`, world units a metre, in metres; 0 where it does not. There
    /// [`Self::point_cost`] is `(0, `[`Self::far`]`)`.
    pub(super) fn calm(&self, a: P, by: P) -> f64 {
        const SIDE: f64 = CELL * WIDE as f64;
        let at = [0, 1].map(|k| (a[k] - self.origin[k]) / SIDE);
        let (x, y) = (at[0] as usize, at[1] as usize);
        let inside = at[0] >= 0.0 && at[1] >= 0.0 && x < self.nx / WIDE && y < self.ny / WIDE;
        if !inside || !self.calm.get(y * (self.row / WIDE) + x) {
            return 0.0;
        }
        let to = |k: usize| {
            let part = at[k].fract();
            match by[k] {
                v if v > 0.0 => (1.0 - part) * SIDE / v,
                v if v < 0.0 => part * SIDE / -v,
                _ => f64::MAX,
            }
        };
        // Never over the edge by rounding.
        (to(0).min(to(1)) - 0.01).max(0.0)
    }

    /// How far off the nearest shoal is looked for, metres.
    pub(super) fn far(&self) -> f64 {
        let w = &self.params.weights;
        w.shoal_radius_m.max(self.params.lateral_margin_m).max(20.0)
    }

    pub(super) fn has_marks(&self, p: P) -> bool {
        !self.marks_near(self.cell(p)).zones.is_empty()
    }

    /// Cost of every fence the segment `a b` crosses.
    pub(super) fn fence_cost(&self, a: P, b: P) -> f64 {
        if self.marks_at.is_none() {
            return 0.0;
        }
        let l = self.cell([a[0].min(b[0]), a[1].min(b[1])]);
        let h = self.cell([a[0].max(b[0]), a[1].max(b[1])]);
        if (h.0 - l.0).max(h.1 - l.1) > 2 {
            let m = lerp(a, b, 0.5);
            return self.fence_cost(a, m) + self.fence_cost(m, b);
        }
        // A fence is listed in every cell it touches; count it once.
        let mut seen = [NONE; 32];
        let mut n = 0;
        let mut cost = 0.0;
        for y in l.1..=h.1 {
            for x in l.0..=h.0 {
                for &f in &self.marks_near((x, y)).fences {
                    if seen[..n].contains(&f) {
                        continue;
                    }
                    if n < seen.len() {
                        seen[n] = f;
                        n += 1;
                    }
                    let fence = &self.fences[f as usize];
                    if crosses(a, b, fence.a, fence.b) {
                        cost += fence.cost;
                    }
                }
            }
        }
        cost
    }

    /// Cost per metre inside a triangle, from what it lies in.
    pub(super) fn tri_cost(&self, t: u32) -> f64 {
        let (dull, against) = self.dislikes(t);
        1.0 + dull + against
    }

    /// What a metre there counts when ways that differ in kind are compared.
    pub(super) fn tri_worth(&self, t: u32) -> f64 {
        let (dull, against) = self.dislikes(t);
        1.0 + GENTLE * dull + against
    }

    /// What sort of water it is, as [`Self::dislikes`] sees it but whatever
    /// the weights.
    pub(super) fn kind(&self, t: u32) -> Kind {
        let tr = &self.mesh.tris[t as usize];
        let sure = self.params.required_dm + SURVEY_SPARE_DM..UNKNOWN_DM;
        Kind {
            shallow: tr.lo < self.params.avoid_dm,
            shallowish: tr.lo < self.params.prefer_dm,
            lane: tr.flags & FLAG_TSS != 0,
            caution: tr.flags & (FLAG_CAUTION | FLAG_RESTRICTED | FLAG_ATBA) != 0,
            poor_survey: tr.flags & FLAG_SURVEY != 0 && !sure.contains(&tr.lo),
        }
    }

    /// What speaks against a metre inside a triangle: that it is less pleasant
    /// than other water (shallower, a caution area, a poor survey), and that
    /// one should not be there (a traffic lane, an area to be avoided, water
    /// that only may be deep enough).
    fn dislikes(&self, t: u32) -> (f64, f64) {
        let (tr, w) = (&self.mesh.tris[t as usize], &self.params.weights);
        let (mut m, mut against) = (0.0, 0.0);
        if tr.flags & FLAG_TSS != 0 {
            against += w.tss;
        }
        if tr.flags & (FLAG_CAUTION | FLAG_RESTRICTED) != 0 {
            m += w.caution;
        }
        if tr.flags & FLAG_ATBA != 0 && w.caution > 0.0 {
            against += 5.0 + w.caution;
        }
        // Over water charted this deep the bottom is far below the keel even
        // if a poor survey is wrong. (No depth at all is not deep.)
        let sure = self.params.required_dm + SURVEY_SPARE_DM..UNKNOWN_DM;
        if tr.flags & FLAG_SURVEY != 0 && !sure.contains(&tr.lo) {
            m += w.survey;
        }
        if self.open[t as usize] == 2 {
            against += DEPTH_BAND_COST;
        }
        // A limit means shallower than it: 6 m says nothing against 6 to 10 m.
        if tr.lo < self.params.avoid_dm {
            m += w.avoid_depth;
        } else if tr.lo < self.params.prefer_dm {
            m += w.prefer_depth;
        }
        (m, against)
    }

    /// A [`Locator`] for the grid cells `wanted`.
    fn locator(&self, wanted: &HashSet<(i64, i64)>) -> Locator {
        let hits: Vec<((i64, i64), u32)> = (0..self.mesh.tris.len() as u32)
            .into_par_iter()
            .flat_map_iter(|t| {
                let v = self.mesh.corners(t);
                let min = |k: usize| v[0][k].min(v[1][k]).min(v[2][k]);
                let max = |k: usize| v[0][k].max(v[1][k]).max(v[2][k]);
                let (a, b) = (self.cell([min(0), min(1)]), self.cell([max(0), max(1)]));
                let many = (b.0 - a.0 + 1) * (b.1 - a.1 + 1) > wanted.len() as i64;
                let mut out = vec![];
                if many {
                    let within =
                        |c: &(i64, i64)| (a.0..=b.0).contains(&c.0) && (a.1..=b.1).contains(&c.1);
                    out.extend(wanted.iter().filter(|c| within(c)).map(|c| (*c, t)));
                } else {
                    for y in a.1..=b.1 {
                        for x in a.0..=b.0 {
                            if wanted.contains(&(x, y)) {
                                out.push(((x, y), t));
                            }
                        }
                    }
                }
                out
            })
            .collect();
        let mut m: HashMap<(i64, i64), Vec<u32>> = HashMap::new();
        for (k, t) in hits {
            m.entry(k).or_default().push(t);
        }
        Locator(m)
    }

    fn add_marks(
        &mut self,
        at: &mut HashMap<usize, u32>,
        (lo, hi): (P, P),
        add: impl Fn(&mut NearMarks),
    ) {
        for i in self.cells(lo, hi) {
            let near = &mut self.near_marks;
            let which = *at.entry(i).or_insert_with(|| {
                near.push(NearMarks::default());
                near.len() as u32 - 1
            });
            add(&mut near[which as usize]);
        }
    }

    /// Turn every mark into a cost zone and fences.
    fn place_marks(&self) -> (Vec<Zone>, Vec<Fence>) {
        let region = self.params.iala_region;
        let mut lateral: Vec<Lateral> = vec![];
        let mut cardinal: Vec<(P, P)> = vec![];
        for (at, mark) in &self.mesh.marks {
            let at = at.map(f64::from);
            // y runs south, so north of a mark is negative.
            match (mark, region) {
                (Mark::Port, _) | (Mark::Red, IalaRegion::A) | (Mark::Green, IalaRegion::B) => {
                    lateral.push(Lateral {
                        at,
                        side: LateralSide::Port,
                    })
                }
                (Mark::Starboard, _) | (Mark::Green, _) | (Mark::Red, _) => lateral.push(Lateral {
                    at,
                    side: LateralSide::Starboard,
                }),
                (Mark::North, _) => cardinal.push((at, [0.0, 1.0])),
                (Mark::East, _) => cardinal.push((at, [-1.0, 0.0])),
                (Mark::South, _) => cardinal.push((at, [0.0, -1.0])),
                (Mark::West, _) => cardinal.push((at, [1.0, 0.0])),
            }
        }
        let tree = RTree::bulk_load(
            lateral
                .iter()
                .enumerate()
                .map(|(i, m)| GeomWithData::new(m.at, i))
                .collect(),
        );
        let channels = self.channels(&lateral, &tree);
        let mut made: Vec<(Zone, Vec<Fence>)> = cardinal
            .par_iter()
            .map(|&(at, wrong)| self.cardinal_mark(at, wrong))
            .chain(
                (0..lateral.len())
                    .into_par_iter()
                    .map(|i| self.lateral_mark(i, &lateral, &tree, channels[i])),
            )
            .collect();
        keep_agreed_links(&mut made);
        let (zones, fences): (Vec<Zone>, Vec<Vec<Fence>>) = made.into_iter().unzip();
        (zones, fences.into_iter().flatten().collect())
    }

    fn set_marks(&mut self, mut zones: Vec<Zone>, mut fences: Vec<Fence>) {
        // In the same order however they came together: which zone comes first
        // decides.
        let order = |a: &[f64], b: &[f64]| {
            let all = a.iter().zip(b).map(|(a, b)| a.total_cmp(b));
            all.fold(Ordering::Equal, Ordering::then)
        };
        zones.par_sort_unstable_by(|a, b| order(&a.numbers(), &b.numbers()));
        fences.par_sort_unstable_by(|a, b| order(&a.numbers(), &b.numbers()));
        let mut at = HashMap::new();
        for (i, z) in zones.iter().enumerate() {
            let (lo, hi) = ([-1.0, -1.0], [1.0, 1.0]);
            let (lo, hi) = (offset(z.at, lo, z.radius), offset(z.at, hi, z.radius));
            self.add_marks(&mut at, (lo, hi), |m| m.zones.push(i as u32));
        }
        for (i, f) in fences.iter().enumerate() {
            let lo = [f.a[0].min(f.b[0]), f.a[1].min(f.b[1])];
            let hi = [f.a[0].max(f.b[0]), f.a[1].max(f.b[1])];
            self.add_marks(&mut at, (lo, hi), |m| m.fences.push(i as u32));
        }
        let mut at: Vec<(usize, u32)> = at.into_iter().collect();
        at.par_sort_unstable();
        self.marks_at = Some(Sparse::of(self.ny * self.row, &at));
        (self.zones, self.fences) = (zones, fences);
    }

    /// A fence from `at` to the shoal behind it, or `reach` metres, or
    /// exactly `limit` when that is given.
    fn fence(&self, at: P, dir: P, reach: f64, limit: Option<f64>) -> Fence {
        let u = 1.0 / metres_per_unit(at[1]);
        let len = limit.unwrap_or_else(|| {
            self.ray(offset(at, dir, 10.0 * u), dir, 2.0 * reach)
                .map_or(reach, |d| (d + 15.0).max(reach))
        });
        Fence {
            a: at,
            b: offset(at, dir, len * u),
            cost: self.params.weights.buoy * reach.max(300.0),
        }
    }

    fn cardinal_mark(&self, at: P, wrong: P) -> (Zone, Vec<Fence>) {
        let u = 1.0 / metres_per_unit(at[1]);
        let zone = Zone {
            at,
            wrong,
            radius: CARDINAL_M * u,
            clear: self.params.weights.buoy_radius_m * 0.25 * u,
            gate: false,
        };
        (zone, vec![self.fence(at, wrong, CARDINAL_M, None)])
    }

    fn lateral_mark(
        &self,
        me: usize,
        lateral: &[Lateral],
        tree: &RTree<GeomWithData<P, usize>>,
        channel: Channel,
    ) -> (Zone, Vec<Fence>) {
        let w = &self.params.weights;
        let Lateral { at, side } = lateral[me];
        let u = 1.0 / metres_per_unit(at[1]);
        let near = neighbours(at, PAIR_M, tree);
        let same = near.iter().find(|n| lateral[n.id].side == side);
        let opposite = near.iter().find(|n| lateral[n.id].side != side);
        // A red/green pair clearly closer than the next same-hand mark is a
        // gate: go between them.
        let gate = opposite.filter(|o| same.is_none_or(|s| o.metres < 0.5 * s.metres));
        let known = channel.dir != [0.0; 2];
        let wrong = scale(channel.dir, -1.0);
        let zone = Zone {
            at,
            wrong: if known { wrong } else { [0.0; 2] },
            radius: w.buoy_radius_m * u,
            clear: w.buoy_radius_m * 0.25 * u,
            gate: gate.is_some(),
        };
        let mut fences = vec![];
        if known {
            let reach = gate.map_or(300.0, |o| (4.0 * o.metres).clamp(60.0, 300.0));
            let limit = (channel.fence_m < f64::MAX).then_some(channel.fence_m);
            fences.push(self.fence(at, wrong, reach, limit));
            // The channel's edge runs on to the next mark of the same hand.
            if let (Some(s), Some(_)) = (same, opposite) {
                if s.metres <= 300.0 && dot(s.dir, wrong).abs() < 0.5 {
                    fences.push(Fence {
                        a: at,
                        b: lateral[s.id].at,
                        cost: w.buoy * 300.0,
                    });
                }
            }
        }
        (zone, fences)
    }

    /// For every lateral mark, which way its channel lies — from the chart
    /// alone, so it is the same for every boat and trip. Evidence: the
    /// charted depth around the mark, opposite marks across the channel,
    /// and neighbours, which must agree on one direction of buoyage.
    fn channels(&self, lateral: &[Lateral], tree: &RTree<GeomWithData<P, usize>>) -> Vec<Channel> {
        const RINGS: [(f64, f64); 6] = [
            (25.0, 1.0),
            (50.0, 1.0),
            (90.0, 0.8),
            (150.0, 0.5),
            (220.0, 0.3),
            (300.0, 0.2),
        ];
        let mut wanted = HashSet::new();
        for m in lateral {
            let u = 320.0 / metres_per_unit(m.at[1]);
            let a = self.cell(offset(m.at, [-1.0, -1.0], u));
            let b = self.cell(offset(m.at, [1.0, 1.0], u));
            wanted.extend((a.1..=b.1).flat_map(|y| (a.0..=b.0).map(move |x| (x, y))));
        }
        let locator = self.locator(&wanted);

        // Width of the red/green pair a mark belongs to, if it does: much
        // closer to an opposite mark than to any of its own hand.
        let gate_m: Vec<Option<f64>> = lateral
            .par_iter()
            .map(|m| {
                let near = neighbours(m.at, PAIR_M, tree);
                let first = |same: bool| {
                    near.iter()
                        .find(|n| (lateral[n.id].side == m.side) == same)
                        .map(|n| n.metres)
                };
                first(false).filter(|o| first(true).is_none_or(|s| *o < 0.5 * s))
            })
            .collect();
        let harbour: Vec<bool> = gate_m
            .iter()
            .map(|w| w.is_some_and(|w| w < HARBOUR_M))
            .collect();

        struct Evidence {
            /// Towards deeper water, and how clearly (0..1).
            deep: P,
            confidence: f64,
            /// Across the line of same-hand marks: the channel is one way or
            /// the other along it.
            across: Option<P>,
            /// Which way along `across` the opposite marks lie.
            vote: f64,
            gate: Option<P>,
            near: Vec<Neighbour>,
        }
        let evidence: Vec<Evidence> = lateral
            .par_iter()
            .enumerate()
            .map(|(me, m)| {
                let u = 1.0 / metres_per_unit(m.at[1]);
                let (mut d, mut weight) = ([0.0; 2], 0.0);
                for (r, k) in RINGS {
                    for i in 0..24 {
                        let a = i as f64 * std::f64::consts::TAU / 24.0;
                        let dir = [a.cos(), a.sin()];
                        let depth = locator
                            .find(self, offset(m.at, dir, r * u))
                            .map(|t| &self.mesh.tris[t as usize])
                            .filter(|t| t.flags & FLAG_CHARTED != 0)
                            .map_or(0.0, |t| (t.lo as f64).clamp(0.0, 100.0).sqrt() / 10.0);
                        d = offset(d, dir, k * depth);
                        weight += k;
                    }
                }
                let len = d[0].hypot(d[1]) / weight;
                let deep = if len > 1e-6 {
                    scale(d, 1.0 / (len * weight))
                } else {
                    [0.0; 2]
                };
                let near = neighbours(m.at, 800.0, tree);
                let same_hand = |n: &&Neighbour| lateral[n.id].side == m.side;
                let paired = || near.iter().filter(|n| n.metres <= PAIR_M);
                let same = paired()
                    .filter(same_hand)
                    .find(|n| harbour[me] || !harbour[n.id]);
                let across = same.map(|s| [-s.dir[1], s.dir[0]]);
                let vote = across.map_or(0.0, |n| {
                    paired()
                        .filter(|o| !same_hand(o) && !harbour[o.id])
                        .map(|o| {
                            let c = dot(n, o.dir);
                            if c.abs() > 0.3 {
                                c * (60.0 / o.metres).min(1.0)
                            } else {
                                0.0
                            }
                        })
                        .sum::<f64>()
                        .clamp(-1.0, 1.0)
                });
                let gate = gate_m[me]
                    .and_then(|_| paired().find(|n| !same_hand(n)))
                    .map(|o| o.dir);
                Evidence {
                    deep,
                    confidence: (len * 8.0).min(1.0),
                    across,
                    vote,
                    gate,
                    near,
                }
            })
            .collect();

        // The direction of buoyage a channel direction implies: coming in, a
        // port-hand mark has the channel to starboard.
        let inbound = |c: P, side: LateralSide| match side {
            LateralSide::Port => [c[1], -c[0]],
            LateralSide::Starboard => [-c[1], c[0]],
        };
        let pick = |i: usize, flow: P| -> P {
            let e = &evidence[i];
            if let Some(g) = e.gate {
                return g;
            }
            // Same-hand marks across the slope are not one channel's edge.
            let across = e
                .across
                .filter(|n| !(e.confidence > 0.7 && dot(*n, e.deep).abs() < 0.35));
            match across {
                Some(n) => {
                    let s = 2.0 * e.confidence * dot(n, e.deep)
                        + 1.5 * e.vote
                        + dot(inbound(n, lateral[i].side), flow);
                    if s >= 0.0 {
                        n
                    } else {
                        scale(n, -1.0)
                    }
                }
                None if e.confidence > 0.15 => e.deep,
                None => [0.0; 2],
            }
        };
        let mut dirs: Vec<P> = (0..lateral.len()).map(|i| pick(i, [0.0; 2])).collect();
        for _ in 0..4 {
            dirs = (0..lateral.len())
                .into_par_iter()
                .map(|i| {
                    let (mut flow, mut weight) = ([0.0; 2], 0.0);
                    for n in evidence[i]
                        .near
                        .iter()
                        .filter(|n| harbour[n.id] == harbour[i])
                    {
                        let k = (-n.metres / 400.0).exp();
                        flow = offset(flow, inbound(dirs[n.id], lateral[n.id].side), k);
                        weight += k;
                    }
                    pick(
                        i,
                        if weight > 0.0 {
                            scale(flow, 1.0 / weight)
                        } else {
                            flow
                        },
                    )
                })
                .collect();
        }
        dirs.into_iter()
            .enumerate()
            .map(|(i, dir)| {
                let e = &evidence[i];
                // Short fences where there is water to pass on the other
                // side: a harbour entrance, or a side channel's gate with
                // the deep water behind it.
                let deep_behind = e.confidence > 0.25 && dot(dir, e.deep) < -0.3;
                let fence_m = match gate_m[i] {
                    Some(w) if harbour[i] => 2.0 * w,
                    Some(_) if deep_behind => 60.0,
                    _ => f64::MAX,
                };
                Channel { dir, fence_m }
            })
            .collect()
    }
}

#[derive(Clone, Copy)]
struct Neighbour {
    id: usize,
    metres: f64,
    /// Unit vector to it.
    dir: P,
}

/// Other marks within `max` metres, nearest first. Closer than 10 m it is
/// the same mark charted twice.
fn neighbours(at: P, max: f64, tree: &RTree<GeomWithData<P, usize>>) -> Vec<Neighbour> {
    let m = metres_per_unit(at[1]);
    let mut out: Vec<Neighbour> = tree
        .locate_within_distance(at, (max / m).powi(2))
        .filter_map(|g| {
            let v = [g.geom()[0] - at[0], g.geom()[1] - at[1]];
            let len = v[0].hypot(v[1]);
            (len * m > 10.0).then(|| Neighbour {
                id: g.data,
                metres: len * m,
                dir: scale(v, 1.0 / len),
            })
        })
        .collect();
    out.sort_by(|a, b| a.metres.total_cmp(&b.metres).then(a.id.cmp(&b.id)));
    out
}

/// A link between two marks stands only if both see it as their channel's
/// edge, and only once.
fn keep_agreed_links(made: &mut [(Zone, Vec<Fence>)]) {
    let key = |p: P| [p[0] as i64, p[1] as i64];
    let marks: HashMap<[i64; 2], (P, bool)> = made
        .iter()
        .map(|(z, _)| (key(z.at), (z.wrong, z.gate)))
        .collect();
    let mut seen = HashSet::new();
    for (zone, fences) in made {
        fences.retain(|f| {
            // Not a link: an ordinary fence ends in open water.
            let Some(&(wrong, gate)) = marks.get(&key(f.b)) else {
                return true;
            };
            let v = [f.b[0] - f.a[0], f.b[1] - f.a[1]];
            let (a, b) = (key(f.a), key(f.b));
            gate == zone.gate
                && dot(v, wrong).abs() < 0.5 * v[0].hypot(v[1])
                && dot(zone.wrong, wrong) > 0.3
                && seen.insert(if a < b { (a, b) } else { (b, a) })
        });
    }
}

/// Edges between open and closed triangles, bucketed into the grid.
fn shoreline(
    mesh: &Mesh,
    open: &[u8],
    origin: P,
    row: usize,
    ny: usize,
) -> (Sparse<u32>, Vec<[i32; 4]>) {
    let edges: Vec<[i32; 4]> = mesh
        .tris
        .par_iter()
        .enumerate()
        .flat_map_iter(|(i, t)| {
            (0..3).filter_map(move |k| {
                let n = t.n[k];
                let edge = if n == NONE {
                    open[i] != 0
                } else {
                    open[i] == 0 && open[n as usize] != 0
                };
                edge.then(|| {
                    let p = mesh.verts[t.v[k] as usize];
                    let q = mesh.verts[t.v[(k + 1) % 3] as usize];
                    [p[0], p[1], q[0], q[1]]
                })
            })
        })
        .collect();
    let cell = |x: i32, k: usize| ((x as f64 - origin[k]) / CELL) as usize;
    let cells = |s: &[i32; 4]| {
        let (x0, x1) = (cell(s[0].min(s[2]), 0), cell(s[0].max(s[2]), 0));
        let (y0, y1) = (cell(s[1].min(s[3]), 1), cell(s[1].max(s[3]), 1));
        (y0..=y1).flat_map(move |y| (x0..=x1).map(move |x| y * row + x))
    };
    // By cell, within one as they come.
    let mut listed: Vec<(u32, u32)> = edges
        .par_iter()
        .enumerate()
        .flat_map_iter(|(e, s)| cells(s).map(move |i| (i as u32, e as u32)))
        .collect();
    listed.par_sort_unstable();
    let keys: Vec<u32> = listed.par_iter().map(|l| l.0).collect();
    let mut sorted: Vec<[i32; 4]> = listed.par_iter().map(|l| edges[l.1 as usize]).collect();
    drop((listed, edges));
    let start = Sparse::starts(ny * row, &keys);
    // Within a cell what lies together comes together (Z-order), for the
    // bundles' boxes to be small.
    let mut rest = &mut sorted[..];
    let mut cells = vec![];
    for same in keys.chunk_by(|a, b| a == b) {
        let (cell, after) = rest.split_at_mut(same.len());
        if cell.len() > BUNDLE {
            cells.push(cell);
        }
        rest = after;
    }
    cells.into_par_iter().for_each(|cell| {
        cell.sort_by_cached_key(|s| {
            let bit = |k: usize| {
                let mid = (f64::from(s[k]) + f64::from(s[k + 2])) / 2.0 - origin[k];
                (mid.rem_euclid(CELL) / CELL * 256.0) as u32
            };
            let (x, y) = (bit(0), bit(1));
            (0..8).fold(0, |z, i| {
                z | (x >> i & 1) << (2 * i) | (y >> i & 1) << (2 * i + 1)
            })
        });
    });
    (start, sorted)
}

/// The box round some edges.
fn around(edges: &[[i32; 4]]) -> [i32; 4] {
    let mut b = [i32::MAX, i32::MAX, i32::MIN, i32::MIN];
    for s in edges {
        for k in 0..2 {
            b[k] = b[k].min(s[k]).min(s[k + 2]);
            b[k + 2] = b[k + 2].max(s[k]).max(s[k + 2]);
        }
    }
    b
}
