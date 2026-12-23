// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! The last word on a mesh route: is every leg legal on the current charts?
//!
//! The rules are the standard router's own (`build_one_cell`, finest chart
//! wins), applied to the cells the route passes through for this very boat —
//! not taken from the mesh. Only what lies near the route is looked at, and
//! nothing is clipped: along each leg we work out where a cell is the finest
//! one and where its polygons are, and see whether the two meet.

use geo::BoundingRect;
use rayon::prelude::*;

use super::{cross, dist, lerp, P};
use crate::coords::{Extent, WorldXy};
use crate::coverage::{cell_coverage, signed_area2_world, Coverage};
use crate::model::{AttrValue, Cell, Feature, Geometry, PointZ};
use crate::routing::artifact::catzoc::allowance;
use crate::routing::artifact::constraints::build_one_cell;
use crate::routing::hazards::{is_openable_bridge, radius_world_units};
use crate::routing::{CatzocMode, ConstraintParams};

/// Spacing of the points reported inside an obstruction.
const HIT_STEP_M: f64 = 2.0;
/// `build_one_cell` grows a point by at most this besides the margins.
const POINT_M: f64 = 10.0;
/// Finer charts reach this much farther (world units, ~4 cm): two that abut
/// on different vertices leave no crack for a coarser one to show through.
const SEAM: f64 = 1.5;
/// That along a leg which nearly runs along the seam, at most.
const SEAM_ALONG: f64 = 100.0;

/// What one leg runs into.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct LegCheck {
    /// Crosses something this boat must never cross.
    pub blocked: bool,
    /// Crosses a depth area whose shallow end is too shallow and whose deep
    /// end is not.
    pub depth_band: bool,
    /// Crosses something needing a human's judgement (an opening bridge,
    /// unsurveyed water).
    pub check_manually: bool,
}

/// Why a leg needs a human's judgement: one thing on the chart.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Reason {
    pub leg: usize,
    pub what: What,
    /// Charted depth, its shallow end; of a bridge the clearance when closed.
    pub least_m: Option<f64>,
    /// The deep end of a depth area charted as a range.
    pub most_m: Option<f64>,
    /// On the leg, in the middle of it.
    pub at: P,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum What {
    /// A depth area that is too shallow, or may be.
    Depth,
    Sounding,
    Wreck,
    Rock,
    Obstruction,
    Unsurveyed,
    /// One that opens.
    Bridge,
}

/// Stretches of a leg, 0 its start and 1 its end: sorted, apart.
type Spans = Vec<(f64, f64)>;

/// The current charts for one boat.
pub struct RouteCheck<'a> {
    /// Finest first, each with what it covers.
    cells: Vec<(&'a Cell, Option<Cover>)>,
    params: ConstraintParams,
}

/// Outlines of what a cell charts, and of what in there it says it does not.
struct Cover {
    extent: Extent,
    charted: Vec<Vec<[P; 2]>>,
    blank: Vec<Vec<[P; 2]>>,
}

impl Cover {
    fn new(c: Coverage) -> Cover {
        let sides = |r: Vec<WorldXy>| {
            let p = |i: usize| [f64::from(r[i].x), f64::from(r[i].y)];
            (0..r.len()).map(|i| [p(i), p((i + 1) % r.len())]).collect()
        };
        let extent = c.extent;
        let (charted, blank): (Vec<_>, Vec<_>) =
            c.rings.into_iter().partition(|r| signed_area2_world(r) > 0);
        Cover {
            extent,
            charted: charted.into_iter().map(sides).collect(),
            blank: blank.into_iter().map(sides).collect(),
        }
    }

    /// Where a leg is on it.
    fn along(&self, leg: &[P; 2]) -> Spans {
        if !meets(leg, &self.extent, SEAM) {
            return vec![];
        }
        let of = |rings: &[Vec<[P; 2]>], grow: f64| {
            let each = rings
                .iter()
                .flat_map(|r| inside(r.iter().copied(), leg, grow));
            join(each.collect())
        };
        minus(&of(&self.charted, SEAM), &of(&self.blank, 0.0))
    }
}

/// Per leg: what blocks it where, and the two softer verdicts.
#[derive(Default)]
struct Found {
    blocked: Spans,
    depth_band: bool,
    check_manually: bool,
}

impl<'a> RouteCheck<'a> {
    /// `params.split_depth_band` is forced on: the mesh needs to know the
    /// two kinds of too-shallow apart.
    pub fn new(cells: &[&'a Cell], params: &ConstraintParams) -> RouteCheck<'a> {
        let mut cells: Vec<_> = cells
            .iter()
            .map(|c| (*c, cell_coverage(c).map(Cover::new)))
            .collect();
        // Stable: ties stay in the order given, as in `build_cells_ring_clipped`.
        cells.sort_by_key(|(c, _)| match c.meta.compilation_scale {
            0 => u32::MAX,
            s => s,
        });
        let params = ConstraintParams {
            split_depth_band: true,
            build_charted_depth: false,
            ..*params
        };
        RouteCheck { cells, params }
    }

    pub fn legs(&self, route: &[P]) -> Vec<LegCheck> {
        self.check(route).0
    }

    /// The verdict on every leg, and points of the route inside what blocks
    /// it, for the next search to keep away from.
    pub fn check(&self, route: &[P]) -> (Vec<LegCheck>, Vec<P>) {
        let legs: Vec<[P; 2]> = route
            .windows(2)
            // A leg of no length is still somewhere.
            .map(|l| {
                [
                    l[0],
                    if l[0] == l[1] {
                        [l[1][0] + 0.5, l[1][1]]
                    } else {
                        l[1]
                    },
                ]
            })
            .collect();
        let mut found: Vec<Found> = legs.iter().map(|_| Found::default()).collect();
        let hits: Vec<_> = self
            .finest(&legs)
            .into_par_iter()
            .zip(&self.cells)
            .map(|(seen, (cell, _))| self.look(cell, &legs, &seen))
            .collect();
        for (leg, kind, spans) in hits.into_iter().flatten() {
            match kind {
                Kind::Hard => found[leg].blocked.extend(spans),
                Kind::Band => found[leg].depth_band = true,
                Kind::Manual => found[leg].check_manually = true,
            }
        }
        let mut points = vec![];
        for (l, f) in legs.iter().zip(&mut found) {
            f.blocked = join(std::mem::take(&mut f.blocked));
            let k = (dist(l[0], l[1]) / HIT_STEP_M).ceil().max(1.0);
            for &(s, e) in &f.blocked {
                let steps = (s * k).ceil() as usize..=(e * k).floor() as usize;
                if steps.is_empty() {
                    // Thinner than a step.
                    points.push(lerp(l[0], l[1], (s + e) / 2.0));
                }
                points.extend(steps.map(|j| lerp(l[0], l[1], j as f64 / k)));
            }
        }
        let verdict = |f: &Found| LegCheck {
            blocked: !f.blocked.is_empty(),
            depth_band: f.depth_band,
            check_manually: f.check_manually,
        };
        (found.iter().map(verdict).collect(), points)
    }

    /// What on the charts makes legs need a human's judgement, or refuses them
    /// for want of depth: of each kind the shallowest per leg. The same rules
    /// as [`Self::check`], asked of one feature at a time, so dearer: for the
    /// few legs in question.
    pub fn reasons(&self, route: &[P]) -> Vec<Reason> {
        let legs: Vec<[P; 2]> = route.windows(2).map(|l| [l[0], l[1]]).collect();
        let look = |(seen, (cell, _)): (Vec<(usize, Spans)>, &(&Cell, _))| {
            let mut part = self.near(cell, &legs, &seen);
            let mut out = vec![];
            for f in std::mem::take(&mut part.features) {
                let Some(what) = what(&f) else { continue };
                for one in apart(f) {
                    let (least_m, most_m) = numbers(what, &one);
                    part.features = vec![one];
                    for (leg, _, spans) in self.hits(&part, &legs, &seen) {
                        let long = |s: &&(f64, f64)| s.1 - s.0;
                        let Some(s) = spans.iter().max_by(|a, b| long(a).total_cmp(&long(b)))
                        else {
                            continue;
                        };
                        let at = lerp(legs[leg][0], legs[leg][1], (s.0 + s.1) / 2.0);
                        out.push(Reason {
                            leg,
                            what,
                            least_m,
                            most_m,
                            at,
                        });
                    }
                }
            }
            out
        };
        let mut all: Vec<Reason> = self
            .finest(&legs)
            .into_par_iter()
            .zip(&self.cells)
            .flat_map_iter(look)
            .collect();
        let depth = |r: &Reason| r.least_m.unwrap_or(f64::NEG_INFINITY);
        all.sort_by(|a, b| {
            let kind = (a.leg, a.what as u8).cmp(&(b.leg, b.what as u8));
            kind.then(depth(a).total_cmp(&depth(b)))
        });
        all.dedup_by_key(|r| (r.leg, r.what as u8));
        all
    }

    /// Is `p` on land, by the finest chart that covers it?
    pub fn on_land(&self, p: P) -> bool {
        let leg = [p, [p[0] + 0.5, p[1]]];
        let land = |cell: &Cell| {
            let areas = cell.features.iter().filter(|f| f.acronym == "LNDARE");
            areas.filter(|f| meets(&leg, &f.extent, 1.0)).any(|f| {
                let Some(Geometry::Areas(polys)) = &f.geometry else {
                    return false;
                };
                let side = |r: &[WorldXy], i: usize| {
                    let at = |i: usize| [f64::from(r[i].x), f64::from(r[i].y)];
                    [at(i), at((i + 1) % r.len())]
                };
                polys.iter().any(|poly| {
                    let rings = std::iter::once(&poly.outer).chain(&poly.holes);
                    let sides = rings.flat_map(|r| (0..r.len()).map(move |i| side(r, i)));
                    !inside(sides, &leg, 0.0).is_empty()
                })
            })
        };
        let covers = |c: &Option<Cover>| c.as_ref().is_some_and(|c| !c.along(&leg).is_empty());
        match self.cells.iter().find(|(_, c)| covers(c)) {
            Some((cell, _)) => land(cell),
            None => self.cells.iter().any(|(cell, _)| land(cell)),
        }
    }

    /// For every cell, the stretches of the legs where no finer one covers:
    /// the leg and the stretch.
    fn finest(&self, legs: &[[P; 2]]) -> Vec<Vec<(usize, Spans)>> {
        let covered: Vec<Vec<Spans>> = self
            .cells
            .par_iter()
            .map(|(_, c)| {
                legs.iter()
                    .map(|l| c.as_ref().map_or(vec![], |c| c.along(l)))
                    .collect()
            })
            .collect();
        let mut open: Vec<Spans> = vec![vec![(0.0, 1.0)]; legs.len()];
        let mut out = vec![];
        for covered in covered {
            let left = open.iter().cloned().enumerate();
            out.push(left.filter(|(_, s)| !s.is_empty()).collect());
            for (open, c) in open.iter_mut().zip(covered) {
                if !c.is_empty() {
                    *open = minus(open, &c);
                }
            }
        }
        out
    }

    /// What `cell` puts in the way where it is the one to go by.
    fn look(
        &self,
        cell: &Cell,
        legs: &[[P; 2]],
        seen: &[(usize, Spans)],
    ) -> Vec<(usize, Kind, Spans)> {
        let part = self.near(cell, legs, seen);
        if part.features.is_empty() {
            return vec![];
        }
        self.hits(&part, legs, seen)
    }

    /// `cell` without what is not near those stretches.
    fn near(&self, cell: &Cell, legs: &[[P; 2]], seen: &[(usize, Spans)]) -> Cell {
        let worst = allowance(None, self.params.catzoc_mode).horizontal_m;
        let centre = WorldXy::new(
            cell.extent.xmin,
            (cell.extent.ymin / 2) + (cell.extent.ymax / 2),
        );
        let pad = 2.0
            + radius_world_units(
                centre,
                1.1 * (self.params.lateral_margin_m + worst + POINT_M),
            );
        let mut pieces: Vec<[P; 2]> = vec![];
        for (i, spans) in seen {
            let l = legs[*i];
            pieces.extend(
                spans
                    .iter()
                    .map(|s| [lerp(l[0], l[1], s.0), lerp(l[0], l[1], s.1)]),
            );
        }
        pieces.retain(|p| meets(p, &cell.extent, pad));
        let near = |e: &Extent| e.valid && pieces.iter().any(|p| meets(p, e, pad));
        let zones = self.params.catzoc_mode != CatzocMode::Off;
        let features = cell.features.iter().filter(|_| !pieces.is_empty());
        Cell {
            meta: cell.meta.clone(),
            features: features.filter_map(|f| cut_down(f, &near, zones)).collect(),
            extent: cell.extent,
        }
    }

    /// Where the legs are in what stops the boat in `part`.
    fn hits(
        &self,
        part: &Cell,
        legs: &[[P; 2]],
        seen: &[(usize, Spans)],
    ) -> Vec<(usize, Kind, Spans)> {
        let built = build_one_cell(part, &self.params);
        let mut out = vec![];
        for (kind, polys) in [
            (Kind::Hard, &built.hard),
            (Kind::Band, &built.depth_band),
            (Kind::Manual, &built.check_manually),
        ] {
            for poly in polys {
                let Some(b) = poly.bounding_rect() else {
                    continue;
                };
                let (lo, hi) = (b.min().x_y(), b.max().x_y());
                let rings = || {
                    std::iter::once(poly.exterior())
                        .chain(poly.interiors())
                        .flat_map(|r| r.0.windows(2).map(|e| [[e[0].x, e[0].y], [e[1].x, e[1].y]]))
                };
                for (i, spans) in seen {
                    if passes(&legs[*i], [lo.0, lo.1], [hi.0, hi.1]) {
                        let hit = both(&inside(rings(), &legs[*i], 0.0), spans);
                        if !hit.is_empty() {
                            out.push((*i, kind, hit));
                        }
                    }
                }
            }
        }
        out
    }
}

#[derive(Clone, Copy)]
enum Kind {
    Hard,
    Band,
    Manual,
}

fn what(f: &Feature) -> Option<What> {
    Some(match f.acronym.as_str() {
        "DEPARE" | "DRGARE" => What::Depth,
        "SOUNDG" => What::Sounding,
        "WRECKS" => What::Wreck,
        "UWTROC" => What::Rock,
        "OBSTRN" => What::Obstruction,
        "UNSARE" => What::Unsurveyed,
        "BRIDGE" if is_openable_bridge(f) => What::Bridge,
        _ => return None,
    })
}

/// Soundings one by one: each has its own depth.
fn apart(f: Feature) -> Vec<Feature> {
    match &f.geometry {
        Some(Geometry::MultiPoint(ps)) => {
            let one = |p: &PointZ| Feature {
                geometry: Some(Geometry::MultiPoint(vec![*p])),
                ..f.clone()
            };
            ps.iter().map(one).collect()
        }
        _ => vec![f],
    }
}

fn numbers(what: What, f: &Feature) -> (Option<f64>, Option<f64>) {
    let num = |name: &str| f.attr(name).and_then(AttrValue::as_float);
    match what {
        What::Depth => {
            // A dredged area's is the maintained depth, not a range.
            let most = num("drval2").filter(|_| f.acronym == "DEPARE");
            (num("drval1"), most)
        }
        What::Sounding => match &f.geometry {
            Some(Geometry::MultiPoint(ps)) => (ps.first().map(|p| p.z), None),
            _ => (None, None),
        },
        What::Wreck | What::Rock | What::Obstruction => (num("VALSOU"), None),
        What::Unsurveyed => (None, None),
        What::Bridge => (num("VERCLR").or_else(|| num("VERCCL")), None),
    }
}

/// `f` if it is near, without the parts that are not.
fn cut_down(f: &Feature, near: &impl Fn(&Extent) -> bool, zones: bool) -> Option<Feature> {
    if zones && f.acronym == "M_QUAL" {
        return Some(f.clone());
    }
    if !near(&f.extent) {
        return None;
    }
    let at = |p: WorldXy| Extent::new(p.x, p.x, p.y, p.y);
    let geometry = match f.geometry.as_ref()? {
        Geometry::MultiPoint(ps) => {
            let ps: Vec<_> = ps.iter().filter(|p| near(&at(p.pos))).copied().collect();
            if ps.is_empty() {
                return None;
            }
            Geometry::MultiPoint(ps)
        }
        // Growing a line into an outline is dear, and quays are long.
        Geometry::Lines(lines) => {
            let mut parts: Vec<Vec<WorldXy>> = vec![];
            for line in lines {
                let mut open = false;
                for s in line.windows(2) {
                    let mut e = at(s[0]);
                    e.extend_point(s[1]);
                    let is = near(&e);
                    match parts.last_mut() {
                        Some(part) if is && open => part.push(s[1]),
                        _ if is => parts.push(s.to_vec()),
                        _ => {}
                    }
                    open = is;
                }
            }
            Geometry::Lines(parts)
        }
        g => g.clone(),
    };
    // Its extent stays the whole feature's: buffers are sized at its centre.
    Some(Feature {
        type_code: f.type_code,
        acronym: f.acronym.clone(),
        attributes: f.attributes.clone(),
        geometry: Some(geometry),
        extent: f.extent,
        scamin: None,
        rcid: None,
        lnam: None,
        lnam_refs: vec![],
        group: None,
        spatial_quapos: vec![],
    })
}

/// Does the line come within `pad` of the box?
fn meets(l: &[P; 2], e: &Extent, pad: f64) -> bool {
    let lo = [f64::from(e.xmin) - pad, f64::from(e.ymin) - pad];
    let hi = [f64::from(e.xmax) + pad, f64::from(e.ymax) + pad];
    passes(l, lo, hi)
}

fn passes(l: &[P; 2], lo: P, hi: P) -> bool {
    let (mut from, mut to) = (0.0f64, 1.0f64);
    for k in 0..2 {
        let (a, d) = (l[0][k], l[1][k] - l[0][k]);
        if d == 0.0 {
            if a < lo[k] || a > hi[k] {
                return false;
            }
            continue;
        }
        let (s, e) = ((lo[k] - a) / d, (hi[k] - a) / d);
        from = from.max(s.min(e));
        to = to.min(s.max(e));
    }
    from <= to
}

/// Where a leg is inside an outline (even-odd), `grow` world units across it
/// to either side.
fn inside(outline: impl Iterator<Item = [P; 2]>, leg: &[P; 2], grow: f64) -> Spans {
    let [a, b] = *leg;
    let d = [b[0] - a[0], b[1] - a[1]];
    let long2 = d[0] * d[0] + d[1] * d[1];
    // Every crossing with the endless line: in and out take turns.
    let mut cuts: Vec<(f64, f64)> = vec![];
    for [c, e] in outline {
        let (o, q) = (cross(a, b, c), cross(a, b, e));
        if (o > 0.0) == (q > 0.0) {
            continue;
        }
        let x = lerp(c, e, o / (o - q));
        let t = ((x[0] - a[0]) * d[0] + (x[1] - a[1]) * d[1]) / long2;
        let wider = if grow > 0.0 {
            let edge = (e[0] - c[0]).hypot(e[1] - c[1]);
            (grow * edge / (o - q).abs()).min(SEAM_ALONG / long2.sqrt())
        } else {
            0.0
        };
        cuts.push((t, wider));
    }
    cuts.sort_by(|x, y| x.0.total_cmp(&y.0));
    let pairs = cuts.chunks_exact(2);
    let spans = pairs.map(|c| ((c[0].0 - c[0].1).max(0.0), (c[1].0 + c[1].1).min(1.0)));
    join(spans.filter(|s| s.0 < s.1).collect())
}

fn join(mut spans: Spans) -> Spans {
    spans.sort_by(|x, y| x.0.total_cmp(&y.0));
    let mut out: Spans = vec![];
    for s in spans {
        match out.last_mut() {
            Some(l) if s.0 <= l.1 => l.1 = l.1.max(s.1),
            _ => out.push(s),
        }
    }
    out
}

fn minus(from: &Spans, what: &Spans) -> Spans {
    let mut out = vec![];
    for &(mut s, e) in from {
        for &(x, y) in what {
            if x > s {
                out.push((s, x.min(e)));
            }
            s = s.max(y);
            if s >= e {
                break;
            }
        }
        if s < e {
            out.push((s, e));
        }
    }
    out
}

fn both(a: &Spans, b: &Spans) -> Spans {
    let pairs = a
        .iter()
        .flat_map(|x| b.iter().map(move |y| (x.0.max(y.0), x.1.min(y.1))));
    pairs.filter(|s| s.0 < s.1).collect()
}
