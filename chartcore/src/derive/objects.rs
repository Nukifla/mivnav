// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! Every chart object no other module draws, from racons and leading lines to
//! lakes and railways: one table, [`look`], from class and shape to a plain
//! symbol / label / fill / line. The picks follow the rows of OpenCPN's
//! `chartsymbols.xml` (GPLv2).
//!
//! They all go into one tile layer, [`LAYER`], with the class in `cls`, so
//! eighty classes cost the map a handful of style layers
//! (`frontend/src/core/style/objects.ts`). `tests/every_class_is_drawn.rs`
//! walks the S-57 catalogue: a class is drawn, or skipped there by name.

use super::restricted::restrn01;
use crate::coords::WorldXy;
use crate::model::{AttrValue, Cell, Feature, Geometry};

/// The tile layer these objects share.
pub const LAYER: &str = "CHTOBJ";

/// A line: colour token, width, dashed.
type Stroke = (&'static str, i64, bool);

#[derive(Default)]
struct Look {
    sym: Option<&'static str>,
    /// Topmark standing on `sym`.
    top: Option<&'static str>,
    /// `sym` points along `ORIENT`.
    turned: bool,
    /// Label beside the symbol.
    txt: Option<String>,
    /// Label inside the symbol's ring.
    inside: Option<String>,
    fill: Option<&'static str>,
    line: Option<Stroke>,
    /// Arrows along a line: one way or both.
    way: Option<&'static str>,
    /// Restriction symbol beside the centred one.
    restricted: bool,
}

impl Look {
    fn txt(mut self, txt: Option<String>) -> Self {
        self.txt = txt;
        self
    }
    fn line(mut self, colour: &'static str, width: i64) -> Self {
        self.line = Some((colour, width, false));
        self
    }
    fn dash(mut self, colour: &'static str, width: i64) -> Self {
        self.line = Some((colour, width, true));
        self
    }
    fn turned(mut self) -> Self {
        self.turned = true;
        self
    }
    fn restricted(mut self) -> Self {
        self.restricted = true;
        self
    }
}

fn sym(sym: &'static str) -> Look {
    Look {
        sym: Some(sym),
        ..Look::default()
    }
}

fn fill(token: &'static str) -> Look {
    Look {
        fill: Some(token),
        ..Look::default()
    }
}

fn plain() -> Look {
    Look::default()
}

#[derive(Clone, Copy, PartialEq)]
enum Shape {
    Point,
    Line,
    Area,
}

/// Detail on land that carries no `SCAMIN` of its own is hidden zoomed out,
/// like a point symbol without one.
pub fn is_land_detail(acronym: &str) -> bool {
    matches!(
        acronym,
        "BUISGL"
            | "CANALS"
            | "CANBNK"
            | "CRANES"
            | "FNCLNE"
            | "FORSTC"
            | "LAKARE"
            | "LAKSHR"
            | "LNDELV"
            | "RAILWY"
            | "RAPIDS"
            | "RIVBNK"
            | "RIVERS"
            | "ROADWY"
            | "RUNWAY"
            | "SLOGRD"
            | "SLOTOP"
            | "SQUARE"
            | "VEGATN"
            | "WATFAL"
    )
}

/// A mark's extra equipment: it says something about the mark it sits on and
/// does not mark the position itself.
pub fn is_equipment(acronym: &str) -> bool {
    matches!(
        acronym,
        "FOGSIG" | "RADRFL" | "RADSTA" | "RETRFL" | "RTPBCN"
    )
}

/// Inland charts write their own copies of the sea classes in small letters
/// (`resare`, `boylat`): the same objects, drawn the same. `inland` keeps the
/// lookup table's own rows for them in reach (`S52Data::find_lup`).
pub fn unify_inland_names(cell: &mut Cell) {
    for f in &mut cell.features {
        if f.acronym.starts_with(|c: char| c.is_ascii_lowercase()) {
            f.acronym.make_ascii_uppercase();
            f.attributes.insert("inland".into(), AttrValue::Bool(true));
        }
    }
}

pub fn apply(cell: &mut Cell) {
    for f in &mut cell.features {
        let shape = match f.geometry {
            Some(Geometry::Point(_) | Geometry::MultiPoint(_)) => Shape::Point,
            Some(Geometry::Lines(_)) => Shape::Line,
            Some(Geometry::Areas(_)) => Shape::Area,
            _ => continue,
        };
        let Some(look) = look(f, shape) else { continue };
        let str = |s: &str| AttrValue::Str(s.into());
        let mut out: Vec<(&str, AttrValue)> = vec![("cls", str(&f.acronym))];
        let bearing = number(f, "ORIENT");
        if let Some(v) = look.sym {
            out.push(("sym", str(v)));
            if let (true, Some(deg)) = (look.turned, bearing) {
                out.push(("turn", AttrValue::Float(deg)));
            }
        }
        if let Some(v) = look.top {
            out.push(("sym_top", str(v)));
        }
        if let Some(v) = look.txt.filter(|t| !t.is_empty()) {
            out.push(("txt", AttrValue::Str(v)));
        }
        if let Some(v) = look.inside {
            out.push(("txt_in", AttrValue::Str(v)));
        }
        if let Some(v) = look.fill {
            out.push(("fill", str(v)));
        }
        if let Some((colour, width, dashed)) = look.line {
            out.push(("bcol", str(colour)));
            out.push(("bwid", AttrValue::Int(width)));
            if dashed {
                out.push(("lsty", str("dash")));
            }
        }
        if let Some(v) = look.way {
            out.push(("way", str(v)));
            if bearing.is_some_and(|deg| runs_against(f, deg)) {
                out.push(("flip", AttrValue::Bool(true)));
            }
        }
        if look.restricted {
            let restrn = f.attr("RESTRN").and_then(AttrValue::as_int_list);
            if let Some(v) = restrn01(restrn.as_deref()) {
                out.push(("sym_cs", str(v)));
            }
        }
        for (key, value) in out {
            f.attributes.insert(key.into(), value);
        }
    }
}

/// How close to the sheet's limit an edge counts as lying on it, world units
/// (about half a metre).
const ON_EDGE: f64 = 16.0;

/// A chart cuts its areas where the sheet ends, and that cut is no border: a
/// district would draw the sheet's frame. Such an area gives its outline to a
/// line of its own without those edges. Runs last, so the line inherits every
/// fact, and goes by [`LAYER`]: routing must not take it for a second object.
pub fn open_at_sheet_edges(cell: &mut Cell) {
    let Some(coverage) = crate::coverage::cell_coverage(cell) else {
        return;
    };
    let limits: Vec<(WorldXy, WorldXy)> = coverage
        .rings
        .iter()
        .flat_map(|r| r.windows(2).map(|w| (w[0], w[1])))
        .collect();
    let mut outlines = Vec::new();
    for f in &mut cell.features {
        let Some(Geometry::Areas(polys)) = &f.geometry else {
            continue;
        };
        if !f.attributes.contains_key("cls") || !f.attributes.contains_key("bcol") {
            continue;
        }
        // Most areas lie well inside the sheet, and a limit can have thousands
        // of corners: look only at the part of it this area reaches.
        let reach = f.extent;
        let limits: Vec<_> = limits
            .iter()
            .filter(|(p, q)| {
                let e = ON_EDGE as i32;
                p.x.min(q.x) <= reach.xmax.saturating_add(e)
                    && p.x.max(q.x) >= reach.xmin.saturating_sub(e)
                    && p.y.min(q.y) <= reach.ymax.saturating_add(e)
                    && p.y.max(q.y) >= reach.ymin.saturating_sub(e)
            })
            .collect();
        if limits.is_empty() {
            continue;
        }
        let on_limit = |a: WorldXy, b: WorldXy| {
            limits
                .iter()
                .any(|(p, q)| near_segment(a, *p, *q) && near_segment(b, *p, *q))
        };
        let mut cut = false;
        let mut lines: Vec<Vec<WorldXy>> = Vec::new();
        for ring in polys
            .iter()
            .flat_map(|p| std::iter::once(&p.outer).chain(&p.holes))
        {
            let mut open: Vec<WorldXy> = Vec::new();
            for w in ring.windows(2) {
                if on_limit(w[0], w[1]) {
                    cut = true;
                    lines.push(std::mem::take(&mut open));
                } else {
                    if open.is_empty() {
                        open.push(w[0]);
                    }
                    open.push(w[1]);
                }
            }
            lines.push(open);
        }
        if !cut {
            continue;
        }
        lines.retain(|l| l.len() > 1);
        let mut outline = f.clone();
        outline.acronym = LAYER.into();
        for key in ["bcol", "bwid", "lsty"] {
            f.attributes.remove(key);
        }
        for key in ["sym", "turn", "sym_top", "sym_cs", "txt", "txt_in", "fill"] {
            outline.attributes.remove(key);
        }
        if !lines.is_empty() {
            let geometry = Geometry::Lines(lines);
            outline.extent = geometry.extent();
            outline.geometry = Some(geometry);
            outlines.push(outline);
        }
    }
    cell.features.extend(outlines);
}

fn near_segment(at: WorldXy, p: WorldXy, q: WorldXy) -> bool {
    let xy = |w: WorldXy| (f64::from(w.x), f64::from(w.y));
    let ((x, y), (px, py), (qx, qy)) = (xy(at), xy(p), xy(q));
    let (dx, dy) = (qx - px, qy - py);
    let len2 = dx * dx + dy * dy;
    let t = if len2 > 0.0 {
        (((x - px) * dx + (y - py) * dy) / len2).clamp(0.0, 1.0)
    } else {
        0.0
    };
    (x - px - t * dx).hypot(y - py - t * dy) <= ON_EDGE
}

/// Is the line drawn from its far end to its near end, seen along `bearing`?
fn runs_against(f: &Feature, bearing: f64) -> bool {
    let Some(Geometry::Lines(lines)) = &f.geometry else {
        return false;
    };
    let (Some(a), Some(b)) = (
        lines.first().and_then(|l| l.first()),
        lines.last().and_then(|l| l.last()),
    ) else {
        return false;
    };
    // world y grows southwards
    let (east, north) = (
        f64::from(b.x) - f64::from(a.x),
        f64::from(a.y) - f64::from(b.y),
    );
    let (sin, cos) = bearing.to_radians().sin_cos();
    east * sin + north * cos < 0.0
}

fn number(f: &Feature, key: &str) -> Option<f64> {
    let v = f.attr(key)?;
    v.as_float()
        .or_else(|| v.as_str().and_then(|s| s.trim().parse().ok()))
        .filter(|n| n.is_finite())
}

fn code(f: &Feature, key: &str) -> i64 {
    codes(f, key).first().copied().unwrap_or(0)
}

/// A coded attribute, whether the chart stores one value or a list.
fn codes(f: &Feature, key: &str) -> Vec<i64> {
    match f.attr(key) {
        Some(AttrValue::Int(v)) => vec![*v],
        Some(v) => v.as_int_list().unwrap_or_default(),
        None => Vec::new(),
    }
}

fn has(f: &Feature, key: &str, any: &[i64]) -> bool {
    codes(f, key).iter().any(|v| any.contains(v))
}

/// A landmark that is a lighthouse, or a light itself.
pub(crate) fn is_lighthouse(f: &Feature) -> bool {
    f.acronym == "LIGHTS" || (f.acronym == "LNDMRK" && has(f, "FUNCTN", &[33]))
}

fn text(f: &Feature, key: &str) -> Option<String> {
    let s = f.attr(key)?.as_str()?.trim();
    (!s.is_empty()).then(|| s.to_string())
}

fn name(f: &Feature) -> Option<String> {
    text(f, "OBJNAM")
}

/// `12.5`, `7`: at most one decimal.
fn short(v: f64) -> String {
    let s = format!("{v:.1}");
    s.strip_suffix(".0").map_or(s.clone(), str::to_string)
}

fn measure(f: &Feature, key: &str, unit: &str) -> Option<String> {
    number(f, key).map(|v| format!("{}{unit}", short(v)))
}

fn bearing(f: &Feature) -> Option<String> {
    number(f, "ORIENT").map(|v| format!("{:03}°", v.round() as i64 % 360))
}

fn joined(parts: [Option<String>; 2]) -> Option<String> {
    let parts: Vec<String> = parts.into_iter().flatten().collect();
    (!parts.is_empty()).then(|| parts.join(" "))
}

/// One way or both, from `TRAFIC`; `None` when the chart doesn't say.
fn way(f: &Feature) -> Option<&'static str> {
    match code(f, "TRAFIC") {
        1..=3 => Some("one"),
        4 => Some("two"),
        _ => None,
    }
}

/// A traffic lane's arrow. With no direction on the chart: caution, as for a
/// separation lane without one.
fn lane(f: &Feature, one_way: &'static str) -> Look {
    if number(f, "ORIENT").is_none() {
        return sym("caution");
    }
    sym(if way(f) == Some("two") {
        "lane-two-way"
    } else {
        one_way
    })
    .turned()
}

/// A track or route drawn as its centreline.
fn track(f: &Feature, colour: &'static str, label: Option<String>) -> Look {
    let look = Look {
        way: way(f),
        ..plain()
    }
    .txt(label);
    // dashed when no marks ashore or afloat hold you on it
    if code(f, "CATTRK") == 1 {
        look.line(colour, 1)
    } else {
        look.dash(colour, 1)
    }
}

fn on_land(f: &Feature) -> Look {
    let conspicuous = code(f, "CONVIS") == 1;
    fill("CHBRN").line(if conspicuous { "CHBLK" } else { "LANDF" }, 1)
}

fn stream(f: &Feature, symbol: &'static str) -> Look {
    let speed = measure(f, "CURVEL", " kn");
    if number(f, "ORIENT").is_some() {
        sym(symbol).turned().txt(speed)
    } else {
        sym("stream-unknown").txt(speed)
    }
}

/// What a new kind of object looks like. In practice: virtual AIS marks,
/// which exist only as a radio signal.
fn new_object(f: &Feature) -> Look {
    let class = text(f, "CLSNAM").unwrap_or_default().to_lowercase();
    if !class.contains("virtual") {
        return sym("caution").txt(name(f).or_else(|| text(f, "CLSNAM")));
    }
    let top = [
        ("north", "2_cones_up/black"),
        ("east", "2_cones_base_together/black"),
        ("south", "2_cones_down/black"),
        ("west", "2_cones_point_together/black"),
        ("isolated", "2_spheres/black"),
        ("safe", "sphere/red"),
        ("special", "x-shape/yellow"),
        ("wreck", "cross/yellow"),
        ("port", "cylinder/x"),
        ("starboard", "cone_point_up/x"),
    ]
    .iter()
    .find(|(word, _)| class.contains(word))
    .map(|(_, top)| *top);
    Look {
        top,
        ..sym("virtual-aton").txt(joined([Some("V-AIS".into()), name(f)]))
    }
}

/// How a class looks in one shape; `None` when another module draws it, or
/// nothing does (`tests/every_class_is_drawn.rs` tells which).
fn look(f: &Feature, shape: Shape) -> Option<Look> {
    use Shape::{Area, Line, Point};
    Some(match (f.acronym.as_str(), shape) {
        // --- aids and what they carry ---
        ("RTPBCN", Point) => sym("racon").txt(joined([
            Some(
                if code(f, "CATRTB") == 1 {
                    "Ramark"
                } else {
                    "Racon"
                }
                .into(),
            ),
            text(f, "SIGGRP"),
        ])),
        ("FOGSIG", Point) => sym("fog-signal"),
        ("RADRFL", Point) => sym("radar-reflector"),
        ("RETRFL", Point) => sym("retro-reflector"),
        ("RADSTA", Point) if code(f, "CATRAS") == 2 => sym("radio-mast").txt(
            text(f, "COMCHA").map(|c| format!("ch {}", c.trim_matches(|b| b == '[' || b == ']'))),
        ),
        ("RADSTA", Point) => sym("POSGEN01").txt(Some("Ra".into())),
        ("CGUSTA", Point) => sym("coastguard"),
        ("DISMAR", Point) => sym("distance-mark").txt(text(f, "INFORM").or_else(|| name(f))),
        ("NOTMRK", Point) => sym("notice-board"),
        ("NEWOBJ", Point) => new_object(f),
        ("NEWOBJ", Line) => new_object(f).dash("CHMGD", 2),
        ("NEWOBJ", Area) => new_object(f).dash("CHMGD", 2),

        // --- routes ---
        ("NAVLNE", Line) => plain().txt(bearing(f)).dash("CHGRD", 1),
        ("RECTRC", Line) => track(f, "CHGRD", joined([bearing(f), measure(f, "DRVAL1", " m")])),
        ("RECTRC", Area) => lane(f, "lane-recommended").txt(bearing(f)).dash("CHGRD", 1),
        ("RCRTCL", Line) => track(f, "TRFCD", bearing(f)),
        ("DWRTCL", Line) => track(
            f,
            "TRFCD",
            joined([Some("DW".into()), measure(f, "DRVAL1", " m")]),
        ),
        ("DWRTPT", Area) => lane(f, "TSS-arrow")
            .txt(joined([Some("DW".into()), measure(f, "DRVAL1", " m")]))
            .dash("TRFCD", 2)
            .restricted(),
        ("TWRTPT", Area) => lane(f, "TSS-arrow").dash("TRFCD", 2),
        ("RCTLPT", Point | Area) => lane(f, "lane-recommended"),
        ("TSELNE", Line) => plain().line("TRFCF", 6),
        ("RADLNE", Line) => plain()
            .txt(joined([Some("Ra".into()), bearing(f)]))
            .dash("TRFCD", 2),
        ("RADRNG", Area) => plain().dash("TRFCF", 1),
        ("SUBTLN", Area) => sym("caution").dash("CHMGD", 1).restricted(),

        // --- things in the water ---
        ("OFSPLF", Point) => sym("platform").txt(name(f)),
        ("OFSPLF", Area) => fill("CHBRN").line("CSTLN", 4).txt(name(f)),
        ("OSPARE", Area) => sym("caution").dash("CHMGD", 2).restricted(),
        ("PILPNT", Point) => sym("pilpnt"),
        ("PYLONS", Point) => sym("POSGEN03"),
        ("PYLONS" | "PONTON" | "FLODOC" | "HULKES", Area) => fill("CHBRN").line("CSTLN", 2),
        ("PONTON", Line) => plain().line("CSTLN", 2),
        ("FLODOC", Line) => plain().line("CSTLN", 3),
        ("HULKES", Point) => sym("hulk"),
        // shapes the class's own module leaves open
        ("BRIDGE", Point) if f.attr("sym").is_none() => sym("POSGEN01").txt(Some("Bridge".into())),
        ("MORFAC", Line) => plain().line("CSTLN", 2),
        ("MORFAC", Area) => fill("CHBRN").line("CSTLN", 2),
        ("PRDARE", Point) if f.attr("sym").is_none() => sym("POSGEN01").txt(name(f)),
        ("FSHFAC", Line) => sym("fish").dash("CHGRD", 1),
        ("PIPSOL", Point) => sym("POSGEN01").txt(Some("Pipe".into())),
        ("OILBAR", Line) => plain().dash("CHBLK", 1),
        ("LOGPON", Point) => sym("notice-board").txt(Some("Logs".into())),
        ("LOGPON", Area) => plain().txt(Some("Logs".into())).dash("CHBLK", 1),
        ("WATTUR", _) => {
            let water = sym(if has(f, "CATWAT", &[2]) {
                "eddies"
            } else if has(f, "CATWAT", &[1, 5]) {
                "breakers"
            } else {
                "overfalls"
            });
            if shape == Point {
                water
            } else {
                water.dash("CHGRD", 1)
            }
        }
        ("WEDKLP", Point | Area) => {
            let weed = sym(if code(f, "CATWED") == 3 {
                "seagrass"
            } else {
                "kelp"
            });
            if shape == Point {
                weed
            } else {
                weed.dash("CHGRF", 1)
            }
        }
        ("SNDWAV", Point) => sym("sand-waves"),
        ("SNDWAV", _) => sym("sand-waves").dash("CHGRD", 2),
        ("SPRING", Point) => sym("spring"),
        ("SWPARE", Area) => sym("swept")
            .txt(measure(f, "DRVAL1", " m"))
            .dash("CHGRD", 1),
        ("ICEARE", Area) => plain().txt(Some("Ice".into())).dash("CHGRD", 1),
        ("CURENT", Point | Area) => stream(f, "stream-current"),
        ("TS_FEB", Point | Area) => stream(
            f,
            match code(f, "CAT_TS") {
                1 => "stream-flood",
                2 => "stream-ebb",
                _ => "stream-current",
            },
        ),
        ("TS_PRH" | "TS_PNH" | "TS_PAD" | "TS_TIS", Point) => sym("tidal-stream-table"),
        ("TS_PRH" | "TS_PNH" | "TS_PAD" | "TS_TIS", Area) => {
            sym("tidal-stream-table").dash("CHGRD", 1)
        }
        ("T_HMON" | "T_NHMN" | "T_TIMS", Point) => sym("tide-table"),
        ("T_HMON" | "T_NHMN" | "T_TIMS", Area) => sym("tide-table").dash("CHGRD", 1),
        ("LOCMAG", _) => {
            let look =
                sym("magnetic").txt(number(f, "VALLMA").map(|v| format!("±{}°", short(v.abs()))));
            if shape == Point {
                look
            } else {
                look.dash("CHMGF", 1)
            }
        }
        ("MAGVAR", _) => {
            let look =
                sym("magnetic")
                    .txt(number(f, "VALMAG").map(|v| {
                        format!("{}°{}", short(v.abs()), if v < 0.0 { "W" } else { "E" })
                    }));
            if shape == Line {
                look.line("CHMGF", 2)
            } else {
                look
            }
        }

        // --- harbour ---
        ("ACHBRT", Point) => sym("anchor-berth").txt(name(f)),
        ("ACHBRT", Area) => sym("anchor-berth").txt(name(f)).dash("CHMGF", 2),
        ("BERTHS", _) => {
            let (inside, beside) = match name(f) {
                Some(n) if n.chars().count() <= 3 => (Some(n), None),
                other => (None, other),
            };
            let look = Look {
                inside,
                ..sym("berth")
            }
            .txt(beside);
            if shape == Line {
                look.line("CHGRD", 3)
            } else {
                look
            }
        }
        ("HRBFAC", Point | Area) => match codes(f, "CATHAF") {
            c if c.contains(&5) => sym("marina"),
            c if c.contains(&4) => sym("fishing-harbour"),
            c if c.contains(&1) => sym("ferry").txt(Some("RoRo".into())),
            c if c.contains(&3) => sym("ferry"),
            _ => sym("notice-board").txt(name(f)),
        },
        ("SMCFAC", Point) => sym("marina"),
        ("SMCFAC", Area) => sym("marina").dash("CHMGF", 1),
        ("CHKPNT", Point | Area) => sym("customs"),
        ("CRANES", Point) => sym("crane"),
        ("GATCON", Point) => sym(gate(f)),
        ("GATCON", Line) if matches!(code(f, "CATGAT"), 3 | 4) => sym(gate(f)).line("CSTLN", 2),
        ("GATCON", Line) => plain().line("CSTLN", 2),
        ("GATCON", Area) => fill("CHBRN").line("CSTLN", 2),
        ("GRIDRN", Point) => sym("notice-board").txt(Some("Gridiron".into())),
        ("GRIDRN", Area) => plain().txt(Some("Gridiron".into())).dash("CHGRD", 1),
        ("DAMCON", Point) => sym("notice-board"),
        ("DAMCON", Line) if code(f, "CATDAM") == 3 => plain().line("CSTLN", 2),
        ("DAMCON", Line) => plain().line("LANDF", 4),
        ("DAMCON", Area) if code(f, "CATDAM") == 3 => fill("CHBRN").line("CSTLN", 2),
        ("DAMCON" | "DYKCON", Area) => fill("CHBRN").line("LANDF", 1),
        ("DYKCON", Line) => plain().line("LANDF", 3),
        ("CAUSWY", Line | Area) => {
            let floods = code(f, "WATLEV") == 4;
            match (shape, floods) {
                (Line, true) => plain().dash("LANDF", 3),
                (Line, false) => plain().line("LANDF", 3),
                (_, true) => fill("DEPIT").dash("CSTLN", 2),
                (_, false) => fill("CHBRN").line("CSTLN", 1),
            }
        }
        ("CONVYR", Line) => plain().txt(clearance(f)).line("CHGRD", 3),
        ("CONVYR", Area) => plain().txt(clearance(f)).line("CHGRD", 3),
        ("DOCARE", Area) => fill("DEPVS").txt(name(f)).line("CHBLK", 1),
        ("LOKBSN" | "LKBSPT" | "HRBBSN", Area) => fill("DEPVS").line("CHBLK", 1),
        ("DRYDOC", Area) => fill("LANDA").line("CSTLN", 1),
        ("BUNSTA", Point | Area) => sym("fuel"),
        ("REFDMP", Point) => sym("notice-board").txt(Some("Waste".into())),
        ("TERMNL", Point | Area) => sym("notice-board").txt(name(f)),
        ("TRNBSN", Point) => sym("turning-basin"),
        ("TRNBSN", Area) => sym("turning-basin").dash("CHBLK", 1),
        ("VEHTRF", Point | Area) => sym("ferry").txt(Some("Cars".into())),
        ("WTWGAG", Point | Area) => sym("tide-table"),
        ("EXCNST", Point | Area) => sym("notice-board").txt(name(f)),
        ("WTWAXS", Line) => plain().dash("CHGRD", 1),

        // --- limits ---
        ("ICNARE", Point) => sym("notice-board"),
        ("ICNARE", Area) => sym("notice-board").dash("CHMGF", 1).restricted(),
        ("SPLARE", Point) => sym("seaplane"),
        ("SPLARE", Area) => sym("seaplane").dash("CHMGD", 1).restricted(),
        ("FSHGRD", Area) => sym("fish").dash("CHGRF", 2),
        (
            "ADMARE" | "CONZNE" | "COSARE" | "EXEZNE" | "FSHZNE" | "FRPARE" | "TESARE" | "HRBARE"
            | "PRTARE",
            Area,
        ) => plain().dash("CHGRF", 2),
        ("CUSZNE" | "COMARE" | "LOKARE" | "BRGARE", Area) => plain().dash("CHGRF", 1),
        ("STSLNE", Line) => plain().dash("CHGRF", 1),

        // --- on land ---
        ("AIRARE", Point) => sym("airfield"),
        ("AIRARE", Area) => sym("airfield").line("LANDF", 1),
        ("BUAARE", Point) => sym("town").txt(name(f)),
        ("BUAARE", Area) => fill("CHBRN").txt(name(f)).line("LANDF", 1),
        ("BUISGL", Point) => building(f),
        ("BUISGL", Area) => on_land(f).txt(name(f).filter(|_| has(f, "FUNCTN", &[33]))),
        ("CRANES", Area) => on_land(f),
        ("FORSTC", Point) => sym("fort"),
        ("FORSTC", Line) => plain().line("LANDF", 3),
        ("FORSTC", Area) => on_land(f),
        ("CTRPNT" | "LNDELV", Point) => {
            sym("spot-height").txt(measure(f, "ELEVAT", "").or_else(|| measure(f, "HEIGHT", "")))
        }
        ("LNDELV", Line) => plain().line("LANDF", 1),
        ("CANALS" | "RIVERS", Line) => plain().line("CHBLK", 1),
        ("CANALS" | "RIVERS" | "LAKARE", Area) => fill("DEPVS").line("CHBLK", 1),
        ("TIDEWY", Line) => plain().line("CHGRF", 1),
        ("TIDEWY", Area) => plain().txt(name(f)).dash("CHGRF", 1),
        ("CANBNK" | "LAKSHR" | "RIVBNK", Line | Area) => plain().line("CSTLN", 1),
        ("RAPIDS", Point) => sym("overfalls"),
        ("RAPIDS", Line) => plain().line("CHGRD", 3),
        ("RAPIDS", Area) => sym("overfalls").dash("CHGRD", 1),
        ("WATFAL", Point) => sym("overfalls"),
        ("WATFAL", Line) => plain().line("CHGRF", 3),
        ("RAILWY", Line) => plain().line("LANDF", 2),
        ("ROADWY" | "SQUARE", Line) => plain().line("LANDF", 2),
        ("ROADWY" | "SQUARE", Area) => fill("LANDA").line("LANDF", 1),
        ("ROADWY" | "SQUARE", Point) => sym("spot-height").txt(name(f)),
        ("RUNWAY", Point) => sym("airfield"),
        ("RUNWAY", Line) => plain().line("LANDF", 3),
        ("RUNWAY", Area) => on_land(f),
        ("TUNNEL", Point) => sym("notice-board").txt(Some("Tunnel".into())),
        ("TUNNEL", Line | Area) => plain().dash("CHGRD", 1),
        ("FNCLNE", Line) => plain().line("LANDF", 1),
        ("SLOTOP", Line) => plain().line("LANDF", 1),
        ("SLOGRD", Point) => sym("hill"),
        ("SLOGRD", Area) => sym("hill"),
        ("VEGATN", Point) => sym(tree(f)),
        ("VEGATN", Line) => plain().dash("LANDF", 1),
        ("VEGATN", Area) => sym(tree(f)).dash("LANDF", 1),
        _ => return None,
    })
}

fn gate(f: &Feature) -> &'static str {
    if code(f, "CATGAT") == 4 {
        "lock-gate"
    } else {
        "gate"
    }
}

fn clearance(f: &Feature) -> Option<String> {
    measure(f, "VERCLR", " m").map(|m| format!("clr {m}"))
}

fn tree(f: &Feature) -> &'static str {
    if has(f, "CATVEG", &[21]) {
        "mangrove"
    } else {
        "tree"
    }
}

fn building(f: &Feature) -> Look {
    if has(f, "FUNCTN", &[20, 21]) {
        sym("church")
    } else if has(f, "FUNCTN", &[26, 27]) {
        sym("mosque")
    } else if has(f, "FUNCTN", &[33]) {
        sym(if code(f, "CONVIS") == 1 {
            "POSGEN03"
        } else {
            "POSGEN01"
        })
        .txt(name(f))
    } else {
        sym("building")
    }
}
