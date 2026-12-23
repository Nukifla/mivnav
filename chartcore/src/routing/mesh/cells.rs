// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! The charts of a set as the mesh router reads them, kept in one file: no
//! chart has to be decoded for a check ([`super::check`]) or for a square
//! ([`super::squares`]). A cell keeps every feature that could stop some boat
//! or that the mesh is made from, with its own outline and attributes, and
//! what it covers; so the same rules run on it as on the whole cell.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use super::extract::says_something;
use crate::coords::{Extent, WorldXy};
use crate::mivnav::format::{ArtifactReader, FormatError, SectionEntry, SectionKind};
use crate::model::{AttrValue, Cell, CellMeta, Feature, Geometry, PointZ, Polygon};
use crate::routing::artifact::constraints::build_one_cell;
use crate::routing::buoyage::buoy_marks;
use crate::routing::{CatzocMode, ConstraintParams};

/// A boat needing more water than this must be checked on the whole cells.
pub const DEEPEST_M: f64 = 15.0;

/// Text for people: no rule reads it. Everything else is kept, so a rule may
/// start to read another attribute without a new file.
const TEXT: [&str; 10] = [
    "OBJNAM", "NOBJNM", "INFORM", "NINFOM", "TXTDSC", "NTXTDS", "PICREP", "SORDAT", "SORIND",
    "RECDAT",
];

/// Kept whatever they say: what a cell covers, and which way its buoys go.
const MARKS: [&str; 2] = ["M_COVR", "M_NSYS"];

/// `cell` without what the mesh has no use for and what stops no boat needing
/// up to [`DEEPEST_M`]. Found out
/// by asking the rules about the neediest boat there is, feature by feature.
pub fn slim(cell: &Cell) -> Cell {
    let neediest = ConstraintParams {
        required_depth_m: DEEPEST_M,
        avoid_depth_m: 0.0,
        soft_prefer_depth_m: 0.0,
        required_air_draft_m: 1e6,
        lateral_margin_m: 0.0,
        catzoc_mode: CatzocMode::Off,
        allow_restricted_entry: false,
        build_charted_depth: false,
        split_depth_band: true,
    };
    let keep = |f: &Feature| {
        let mut f = f.clone();
        f.type_code = 0;
        if f.acronym == "SOUNDG" {
            if let Some(Geometry::MultiPoint(ps)) = &mut f.geometry {
                ps.retain(|p| p.z <= DEEPEST_M);
            }
        }
        let alone = Cell {
            meta: cell.meta.clone(),
            features: vec![f],
            extent: cell.extent,
        };
        let c = build_one_cell(&alone, &neediest);
        let matters =
            !(c.hard.is_empty() && c.depth_band.is_empty() && c.check_manually.is_empty());
        let wanted = says_something(&alone)
            || MARKS.contains(&alone.features[0].acronym.as_str())
            || !buoy_marks(&alone).is_empty();
        let mut f = alone.features.into_iter().next()?;
        f.attributes.retain(|k, _| !TEXT.contains(&k.as_str()));
        (f.scamin, f.rcid, f.lnam, f.group) = (None, None, None, None);
        f.lnam_refs.clear();
        f.spatial_quapos.clear();
        (matters || wanted).then_some(f)
    };
    Cell {
        meta: CellMeta {
            compilation_scale: cell.meta.compilation_scale,
            ..CellMeta::default()
        },
        features: cell.features.iter().filter_map(keep).collect(),
        extent: cell.extent,
    }
}

/// Whole numbers as few bytes as they need, words once.
#[derive(Default)]
struct Writer {
    out: Vec<u8>,
    words: HashMap<String, u64>,
    last: WorldXy,
}

impl Writer {
    fn uint(&mut self, mut v: u64) {
        while v > 0x7f {
            self.out.push(v as u8 | 0x80);
            v >>= 7;
        }
        self.out.push(v as u8);
    }

    fn int(&mut self, v: i64) {
        self.uint(((v << 1) ^ (v >> 63)) as u64);
    }

    fn float(&mut self, v: f64) {
        self.out.extend_from_slice(&v.to_le_bytes());
    }

    fn word(&mut self, w: &str) {
        let next = self.words.len() as u64;
        let id = *self.words.entry(w.to_string()).or_insert(next);
        self.uint(id);
        if id == next {
            self.uint(w.len() as u64);
            self.out.extend_from_slice(w.as_bytes());
        }
    }

    /// As the step from the point before.
    fn point(&mut self, p: WorldXy) {
        self.int(i64::from(p.x) - i64::from(self.last.x));
        self.int(i64::from(p.y) - i64::from(self.last.y));
        self.last = p;
    }

    fn line(&mut self, line: &[WorldXy]) {
        self.uint(line.len() as u64);
        line.iter().for_each(|p| self.point(*p));
    }

    fn extent(&mut self, e: &Extent) {
        self.uint(u64::from(e.valid));
        self.point(WorldXy::new(e.xmin, e.ymin));
        self.point(WorldXy::new(e.xmax, e.ymax));
    }

    fn value(&mut self, v: &AttrValue) {
        match v {
            AttrValue::Int(v) => {
                self.uint(0);
                self.int(*v);
            }
            AttrValue::Float(v) => {
                self.uint(1);
                self.float(*v);
            }
            AttrValue::Str(v) => {
                self.uint(2);
                self.word(v);
            }
            AttrValue::Bool(v) => {
                self.uint(3);
                self.uint(u64::from(*v));
            }
            AttrValue::IntList(v) => {
                self.uint(4);
                self.uint(v.len() as u64);
                v.iter().for_each(|v| self.int(*v));
            }
            AttrValue::FloatList(v) => {
                self.uint(5);
                self.uint(v.len() as u64);
                v.iter().for_each(|v| self.float(*v));
            }
            AttrValue::StrList(v) => {
                self.uint(6);
                self.uint(v.len() as u64);
                v.iter().for_each(|v| self.word(v));
            }
        }
    }
}

/// The bytes of a [`slim`] cell.
pub fn encode(cell: &Cell) -> Vec<u8> {
    let mut w = Writer::default();
    w.uint(u64::from(cell.meta.compilation_scale));
    w.extent(&cell.extent);
    w.uint(cell.features.len() as u64);
    for f in &cell.features {
        w.word(&f.acronym);
        w.uint(f.attributes.len() as u64);
        for (k, v) in &f.attributes {
            w.word(k);
            w.value(v);
        }
        w.extent(&f.extent);
        match &f.geometry {
            None => w.uint(0),
            Some(Geometry::Point(p)) => {
                w.uint(1);
                w.point(*p);
            }
            Some(Geometry::MultiPoint(ps)) => {
                w.uint(2);
                w.uint(ps.len() as u64);
                for p in ps {
                    w.point(p.pos);
                    w.float(p.z);
                }
            }
            Some(Geometry::Lines(lines)) => {
                w.uint(3);
                w.uint(lines.len() as u64);
                lines.iter().for_each(|l| w.line(l));
            }
            Some(Geometry::Areas(polys)) => {
                w.uint(4);
                w.uint(polys.len() as u64);
                for p in polys {
                    w.line(&p.outer);
                    w.uint(p.holes.len() as u64);
                    p.holes.iter().for_each(|h| w.line(h));
                }
            }
        }
    }
    w.out
}

struct Reader<'a> {
    left: &'a [u8],
    words: Vec<String>,
    last: WorldXy,
}

impl<'a> Reader<'a> {
    fn new(bytes: &'a [u8]) -> Reader<'a> {
        Reader {
            left: bytes,
            words: vec![],
            last: WorldXy::default(),
        }
    }

    fn bytes(&mut self, n: usize) -> Option<&'a [u8]> {
        let (head, tail) = self.left.split_at_checked(n)?;
        self.left = tail;
        Some(head)
    }

    fn uint(&mut self) -> Option<u64> {
        let mut v = 0;
        for shift in (0..64).step_by(7) {
            let b = self.bytes(1)?[0];
            v |= u64::from(b & 0x7f) << shift;
            if b < 0x80 {
                return Some(v);
            }
        }
        None
    }

    fn int(&mut self) -> Option<i64> {
        let v = self.uint()?;
        Some((v >> 1) as i64 ^ -((v & 1) as i64))
    }

    fn float(&mut self) -> Option<f64> {
        Some(f64::from_le_bytes(self.bytes(8)?.try_into().ok()?))
    }

    fn word(&mut self) -> Option<String> {
        let id = self.uint()? as usize;
        if id == self.words.len() {
            let n = self.uint()? as usize;
            let w = String::from_utf8(self.bytes(n)?.to_vec()).ok()?;
            self.words.push(w);
        }
        self.words.get(id).cloned()
    }

    fn point(&mut self) -> Option<WorldXy> {
        let x = i64::from(self.last.x).checked_add(self.int()?)?;
        let y = i64::from(self.last.y).checked_add(self.int()?)?;
        self.last = WorldXy::new(x.try_into().ok()?, y.try_into().ok()?);
        Some(self.last)
    }

    /// Everything takes a byte at least: a damaged count asks for no memory
    /// that is not there.
    fn many<T>(&mut self, mut one: impl FnMut(&mut Self) -> Option<T>) -> Option<Vec<T>> {
        let n = self.uint()? as usize;
        if n > self.left.len() {
            return None;
        }
        (0..n).map(|_| one(self)).collect()
    }

    fn line(&mut self) -> Option<Vec<WorldXy>> {
        self.many(Self::point)
    }

    fn extent(&mut self) -> Option<Extent> {
        let valid = self.uint()? != 0;
        let (lo, hi) = (self.point()?, self.point()?);
        let e = Extent::new(lo.x, hi.x, lo.y, hi.y);
        Some(Extent { valid, ..e })
    }

    fn value(&mut self) -> Option<AttrValue> {
        Some(match self.uint()? {
            0 => AttrValue::Int(self.int()?),
            1 => AttrValue::Float(self.float()?),
            2 => AttrValue::Str(self.word()?),
            3 => AttrValue::Bool(self.uint()? != 0),
            4 => AttrValue::IntList(self.many(Self::int)?),
            5 => AttrValue::FloatList(self.many(Self::float)?),
            6 => AttrValue::StrList(self.many(Self::word)?),
            _ => return None,
        })
    }

    fn feature(&mut self) -> Option<Feature> {
        let acronym = self.word()?;
        let attributes = self.many(|r| Some((r.word()?, r.value()?)))?;
        let extent = self.extent()?;
        let geometry = match self.uint()? {
            0 => None,
            1 => Some(Geometry::Point(self.point()?)),
            2 => Some(Geometry::MultiPoint(self.many(|r| {
                let (pos, z) = (r.point()?, r.float()?);
                Some(PointZ { pos, z })
            })?)),
            3 => Some(Geometry::Lines(self.many(Self::line)?)),
            4 => Some(Geometry::Areas(self.many(|r| {
                let (outer, holes) = (r.line()?, r.many(Self::line)?);
                Some(Polygon { outer, holes })
            })?)),
            _ => return None,
        };
        let mut f = Feature::new(0, acronym, attributes.into_iter().collect(), None);
        (f.geometry, f.extent, f.scamin) = (geometry, extent, None);
        Some(f)
    }
}

/// `None` for bytes [`encode`] did not write.
pub(super) fn decode(bytes: &[u8]) -> Option<Cell> {
    let mut r = Reader::new(bytes);
    let compilation_scale = r.uint()?.try_into().ok()?;
    let extent = r.extent()?;
    let features = r.many(Reader::feature)?;
    let meta = CellMeta {
        compilation_scale,
        ..CellMeta::default()
    };
    r.left.is_empty().then_some(Cell {
        meta,
        features,
        extent,
    })
}

/// Cells kept in memory once read, by their size in the file (about seven
/// times that in memory): those of a long trip or two. Reading takes a moment.
const KEPT_BYTES: u64 = 4 << 20;

/// The cells in an opened mesh file, read one by one.
pub struct ChartCells {
    file: ArtifactReader<'static>,
    section: SectionEntry,
    /// Offset and length in the section.
    at: HashMap<String, (u64, u64)>,
    /// The last used last.
    kept: Mutex<Vec<(String, Arc<Cell>)>>,
}

impl ChartCells {
    pub(super) fn new(file: ArtifactReader<'static>) -> Result<ChartCells, FormatError> {
        let bad = || FormatError::Format("mesh file: its charts cannot be read".into());
        let section = file.section_entry(SectionKind::MeshCells).ok_or_else(bad)?;
        let index = file.find_section(SectionKind::MeshCellIndex)?;
        let mut r = Reader::new(index.as_deref().ok_or_else(bad)?);
        let mut from = 0u64;
        let mut entry = |r: &mut Reader| {
            let (name, len) = (r.word()?, r.uint()?);
            let at = (from, len);
            from = from.checked_add(len)?;
            Some((name, at))
        };
        let at = r.many(&mut entry).ok_or_else(bad)?.into_iter().collect();
        Ok(ChartCells {
            file,
            section,
            at,
            kept: Mutex::default(),
        })
    }

    /// The cell itself, not kept in memory. `None` when there is none of that
    /// name.
    pub fn read(&self, name: &str) -> Result<Option<Cell>, FormatError> {
        let Some(&(offset, len)) = self.at.get(name) else {
            return Ok(None);
        };
        let bytes = self.file.section_part(self.section, offset, len)?;
        let cell = decode(&bytes)
            .ok_or_else(|| FormatError::Format(format!("kept charts: {name} is damaged")))?;
        Ok(Some(cell))
    }

    /// The same, kept for the next time.
    pub fn get(&self, name: &str) -> Result<Option<Arc<Cell>>, FormatError> {
        let kept = || self.kept.lock().unwrap_or_else(|p| p.into_inner());
        {
            let mut kept = kept();
            if let Some(i) = kept.iter().position(|(n, _)| n == name) {
                kept[i..].rotate_left(1);
                return Ok(kept.last().map(|(_, c)| c.clone()));
            }
        }
        let Some(cell) = self.read(name)?.map(Arc::new) else {
            return Ok(None);
        };
        let mut kept = kept();
        kept.push((name.to_string(), cell.clone()));
        let mut size: u64 = kept.iter().map(|(n, _)| self.at[n].1).sum();
        while size > KEPT_BYTES && kept.len() > 1 {
            size -= self.at[&kept.remove(0).0].1;
        }
        Ok(Some(cell))
    }
}

/// The index and the cells' bytes, as [`ChartCells`] reads them.
pub(super) fn index(cells: &[(String, Vec<u8>)]) -> Vec<u8> {
    let mut w = Writer::default();
    w.uint(cells.len() as u64);
    for (name, bytes) in cells {
        w.word(name);
        w.uint(bytes.len() as u64);
    }
    w.out
}
