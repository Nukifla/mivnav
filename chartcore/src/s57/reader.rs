// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only
//
// Ported from GDAL's S-57 driver (ogr/ogrsf_frmts/s57/s57reader.cpp,
// ogrs57datasource.cpp, ddfrecordindex.cpp; MIT, Frank Warmerdam / Even
// Rouault), GDAL v3.10.3, plus the upstream fix for vector-record updates
// that carry SG2D without SGCC (GDAL issue #5306, in GDAL after 3.10).
// GDAL's MIT copyright and permission notice: see LICENSE-GDAL in this directory.

//! S-57 record ingest, update application and feature assembly.

use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;

use super::catalog::{catalog, FieldType, ObjectClass, QUAPOS};
use super::iso8211::{self, c_str, strtod, Field, File, Module, Record};
use super::polygon::{build_polygon_from_edges, Pt};
use super::{S57Error, S57OpenOptions};
use crate::coords::{lat_lon_to_world, Extent};
use crate::model::{AttrValue, Cell, CellMeta, Feature, Geometry, PointZ, Polygon};

const RCNM_VI: i32 = 110;
const RCNM_VC: i32 = 120;
const RCNM_VE: i32 = 130;
const RCNM_VF: i32 = 140;

const PRIM_P: i32 = 1;
const PRIM_L: i32 = 2;
const PRIM_A: i32 = 3;

const OBJL_SOUNDG: i32 = 129;

/// All records of a cell after ingest + updates, indexed like GDAL's
/// `DDFRecordIndex`es (sorted by RCID).
pub(super) struct Dataset {
    module: Module,
    vi: BTreeMap<i32, Record>,
    vc: BTreeMap<i32, Record>,
    ve: BTreeMap<i32, Record>,
    vf: BTreeMap<i32, Record>,
    fe: BTreeMap<i32, Record>,
    dsid: Option<Record>,
    dspm: Option<Record>,
    comf: f64,
    somf: f64,
    edtn: Option<String>,
    updn: Option<String>,
    /// Update files applied (0 = base cell only).
    pub applied_updates: usize,
}

fn bytes_string(b: &[u8]) -> String {
    String::from_utf8_lossy(c_str(b)).into_owned()
}

/// `GetStringSubfield(tag, 0, name, 0)`.
fn str_subfield(rec: &Record, tag: &str, name: &str) -> Option<String> {
    rec.find(tag, 0)
        .and_then(|f| f.bytes(name, 0))
        .map(bytes_string)
}

/// `S57Reader::ParseName`: `(RCNM, RCID)` of instance `idx` of a NAME
/// subfield, `None` (GDAL's -1) when absent or short.
fn parse_name(field: &Field, idx: usize) -> Option<(i32, i32)> {
    let sf = field.defn.subfield("NAME")?;
    let d = field.subfield_data(sf, idx)?;
    if d.len() < 5 {
        return None;
    }
    Some((d[0] as i32, i32::from_le_bytes([d[1], d[2], d[3], d[4]])))
}

impl Dataset {
    /// `S57Reader::Open` + `Ingest`.
    pub(super) fn ingest(file: File) -> Result<Dataset, S57Error> {
        if file.module.find("DSID").is_none() {
            return Err(S57Error::NotS57);
        }
        let mut ds = Dataset {
            module: file.module,
            vi: BTreeMap::new(),
            vc: BTreeMap::new(),
            ve: BTreeMap::new(),
            vf: BTreeMap::new(),
            fe: BTreeMap::new(),
            dsid: None,
            dspm: None,
            comf: 1_000_000.0,
            somf: 10.0,
            edtn: None,
            updn: None,
            applied_updates: 0,
        };
        for rec in file.records {
            let Some(key) = rec.key_tag() else {
                return Err(S57Error::Format("record without a key field".into()));
            };
            match key {
                "VRID" => {
                    let rcnm = rec.int("VRID", "RCNM", 0);
                    let rcid = rec.int("VRID", "RCID", 0);
                    if let Some(idx) = ds.vector_index(rcnm) {
                        idx.insert(rcid, rec);
                    }
                }
                "FRID" => {
                    let rcid = rec.int("FRID", "RCID", 0);
                    ds.fe.insert(rcid, rec);
                }
                "DSID" => {
                    if let Some(v) = str_subfield(&rec, "DSID", "EDTN") {
                        ds.edtn = Some(v);
                    }
                    if let Some(v) = str_subfield(&rec, "DSID", "UPDN") {
                        ds.updn = Some(v);
                    }
                    ds.dsid = Some(rec);
                }
                "DSPM" => {
                    ds.comf = rec.int("DSPM", "COMF", 0).max(1) as f64;
                    ds.somf = rec.int("DSPM", "SOMF", 0).max(1) as f64;
                    ds.dspm = Some(rec);
                }
                _ => {}
            }
        }
        Ok(ds)
    }

    fn vector_index(&mut self, rcnm: i32) -> Option<&mut BTreeMap<i32, Record>> {
        match rcnm {
            RCNM_VI => Some(&mut self.vi),
            RCNM_VC => Some(&mut self.vc),
            RCNM_VE => Some(&mut self.ve),
            RCNM_VF => Some(&mut self.vf),
            _ => None,
        }
    }

    /// `S57Reader::ApplyUpdates`. `Ok(false)` when the update does not
    /// follow on from the current edition/update number (GDAL then fails
    /// the whole open; the caller here stops applying further updates).
    pub(super) fn apply_update(&mut self, file: File) -> Result<bool, S57Error> {
        for mut rec in file.records {
            let Some(key) = rec.key_tag().map(str::to_string) else {
                return Err(S57Error::Format("update record without a key field".into()));
            };
            match key.as_str() {
                "VRID" | "FRID" => {
                    let rcnm = rec.int(&key, "RCNM", 0);
                    let rcid = rec.int(&key, "RCID", 0);
                    let rver = rec.int(&key, "RVER", 0);
                    let ruin = rec.int(&key, "RUIN", 0);
                    let module = self.module.clone();
                    let index = if key == "VRID" {
                        match self.vector_index(rcnm) {
                            Some(i) => i,
                            None => {
                                return Err(S57Error::Format(format!("update: bad RCNM {rcnm}")))
                            }
                        }
                    } else {
                        &mut self.fe
                    };
                    match ruin {
                        1 => {
                            if !rec.transfer_to(&module) {
                                return Err(S57Error::Format(
                                    "update record field unknown to base cell".into(),
                                ));
                            }
                            index.insert(rcid, rec);
                        }
                        2 => {
                            if let Some(t) = index.get(&rcid) {
                                if t.int(&key, "RVER", 0) == rver - 1 {
                                    index.remove(&rcid);
                                }
                            }
                        }
                        3 => {
                            if let Some(t) = index.get_mut(&rcid) {
                                apply_record_update(t, &rec, &module);
                            }
                        }
                        _ => {}
                    }
                }
                "DSID" => {
                    if let Some(e) = str_subfield(&rec, "DSID", "EDTN") {
                        if let Some(cur) = self.edtn.as_deref().filter(|c| !c.is_empty()) {
                            if e != "0" && !e.eq_ignore_ascii_case(cur) {
                                return Ok(false);
                            }
                        }
                        self.edtn = Some(e);
                    }
                    if let Some(u) = str_subfield(&rec, "DSID", "UPDN") {
                        if let Some(cur) = self.updn.as_deref().filter(|c| !c.is_empty()) {
                            if iso8211::atoi(cur.as_bytes()).wrapping_add(1)
                                != iso8211::atoi(u.as_bytes())
                            {
                                return Ok(false);
                            }
                        }
                        self.updn = Some(u);
                    }
                }
                _ => {}
            }
        }
        self.applied_updates += 1;
        Ok(true)
    }

    pub(super) fn meta(&self) -> Option<CellMeta> {
        if self.dsid.is_none() && self.dspm.is_none() {
            return None;
        }
        let num = |s: Option<String>| -> u32 { s.and_then(|s| s.trim().parse().ok()).unwrap_or(0) };
        let dsid_str = |name: &str| {
            self.dsid
                .as_ref()
                .and_then(|r| str_subfield(r, "DSID", name))
        };
        let pick = |upd: &Option<String>, name: &str| match upd.as_deref() {
            Some(v) if !v.is_empty() => Some(v.to_string()),
            _ => dsid_str(name),
        };
        Some(CellMeta {
            name: dsid_str("DSNM").unwrap_or_default(),
            edition: num(pick(&self.edtn, "EDTN")),
            update: num(pick(&self.updn, "UPDN")),
            compilation_scale: self
                .dspm
                .as_ref()
                .map(|r| r.int("DSPM", "CSCL", 0))
                .and_then(|v| u32::try_from(v).ok())
                .unwrap_or(0),
        })
    }

    /// DSSI NALL — lexical level of national attribute strings.
    fn nall(&self) -> i32 {
        self.dsid.as_ref().map_or(0, |r| r.int("DSSI", "NALL", 0))
    }

    fn fetch_point(&self, rcnm: i32, rcid: i32) -> Option<(f64, f64, f64)> {
        let rec = if rcnm == RCNM_VI {
            self.vi.get(&rcid)
        } else {
            self.vc.get(&rcid)
        }?;
        if let Some(f) = rec.find("SG2D", 0) {
            let x = f.int("XCOO", 0).unwrap_or(0) as f64 / self.comf;
            let y = f.int("YCOO", 0).unwrap_or(0) as f64 / self.comf;
            Some((x, y, 0.0))
        } else if let Some(f) = rec.find("SG3D", 0) {
            let x = f.int("XCOO", 0).unwrap_or(0) as f64 / self.comf;
            let y = f.int("YCOO", 0).unwrap_or(0) as f64 / self.comf;
            let z = f.int("VE3D", 0).unwrap_or(0) as f64 / self.somf;
            Some((x, y, z))
        } else {
            None
        }
    }

    /// QUAPOS of every spatial record, keyed `(RCNM, RCID)` — what the
    /// GDAL path read off the `RETURN_PRIMITIVES` layers.
    fn quapos_table(&self) -> HashMap<(i64, i64), i64> {
        let mut t = HashMap::new();
        for idx in [&self.vi, &self.vc, &self.ve, &self.vf] {
            for rec in idx.values() {
                let Some(attv) = rec.find("ATTV", 0) else {
                    continue;
                };
                let mut q = None;
                for j in 0..attv.repeat_count() {
                    if attv.int("ATTL", j).unwrap_or(0) == QUAPOS {
                        q = Some(attv.int("ATVL", j).unwrap_or(0));
                    }
                }
                if let Some(q) = q {
                    let rcnm = rec.int("VRID", "RCNM", 0) as i64;
                    let rcid = rec.int("VRID", "RCID", 0) as i64;
                    t.insert((rcnm, rcid), q as i64);
                }
            }
        }
        t
    }

    /// Assemble every feature record into the model, in GDAL's layer order:
    /// one layer per known object class in OBJL order, then the `Generic`
    /// layer for unknown classes; RCID order within each layer.
    pub(super) fn features(
        &self,
        options: &S57OpenOptions,
        only_objl: Option<i32>,
    ) -> Vec<Feature> {
        let cat = catalog();
        let quapos = if options.lift_spatial_quapos {
            self.quapos_table()
        } else {
            HashMap::new()
        };
        let mut by_objl: BTreeMap<i32, Vec<&Record>> = BTreeMap::new();
        for rec in self.fe.values() {
            by_objl
                .entry(rec.int("FRID", "OBJL", 0))
                .or_default()
                .push(rec);
        }
        let mut layers: Vec<(Option<&ObjectClass>, Vec<&Record>)> = Vec::new();
        let mut generic: Vec<&Record> = Vec::new();
        for (objl, recs) in &by_objl {
            if only_objl.is_some_and(|o| o != *objl) {
                continue;
            }
            match cat.class(*objl) {
                Some(c) => layers.push((Some(c), recs.clone())),
                None => generic.extend(recs.iter().copied()),
            }
        }
        if !generic.is_empty() {
            // the Generic layer reads the FE index in RCID order
            generic.sort_by_key(|r| r.int("FRID", "RCID", 0));
            layers.push((None, generic));
        }
        let nall = self.nall();
        let mut out = Vec::new();
        for (class, recs) in layers {
            for rec in recs {
                let f = self.assemble(rec, class, options, &quapos, nall);
                if options.split_multipoint {
                    if let Some(Geometry::MultiPoint(pts)) = &f.geometry {
                        for p in pts.clone() {
                            let mut attrs = f.attributes.clone();
                            attrs.insert("DEPTH".into(), AttrValue::Float(p.z));
                            let mut g = Feature::new(
                                f.type_code,
                                f.acronym.clone(),
                                attrs,
                                Some(Geometry::Point(p.pos)),
                            );
                            g.rcid = f.rcid;
                            g.lnam = f.lnam.clone();
                            g.lnam_refs = f.lnam_refs.clone();
                            g.group = f.group;
                            g.spatial_quapos = f.spatial_quapos.clone();
                            out.push(g);
                        }
                        continue;
                    }
                }
                out.push(f);
            }
        }
        out
    }

    /// `S57Reader::AssembleFeature` + the model conversion.
    fn assemble(
        &self,
        rec: &Record,
        class: Option<&ObjectClass>,
        options: &S57OpenOptions,
        quapos: &HashMap<(i64, i64), i64>,
        nall: i32,
    ) -> Feature {
        let objl = rec.int("FRID", "OBJL", 0);
        let rcid = rec.int("FRID", "RCID", 0);
        let prim = rec.int("FRID", "PRIM", 0);
        let grup = rec.int("FRID", "GRUP", 0);
        let attributes = match class {
            Some(c) => apply_attributes(rec, c, nall),
            None => BTreeMap::new(),
        };
        let geometry = match prim {
            PRIM_P if objl == OBJL_SOUNDG => self.sounding_geometry(rec),
            PRIM_P => self.point_geometry(rec),
            PRIM_L => self.line_geometry(rec),
            PRIM_A => Some(self.area_geometry(rec)),
            _ => None,
        };
        let acronym = class.map_or("Generic", |c| c.acronym).to_string();
        let mut f = Feature::new(
            u16::try_from(objl).unwrap_or(0),
            acronym,
            attributes,
            geometry,
        );
        f.rcid = u32::try_from(rcid).ok();
        f.group = u8::try_from(grup).ok();
        if options.lnam_refs {
            let agen = rec.int("FOID", "AGEN", 0) as u32;
            let fidn = rec.int("FOID", "FIDN", 0) as u32;
            let fids = rec.int("FOID", "FIDS", 0) as u32;
            f.lnam = Some(format!("{agen:04X}{fidn:08X}{fids:04X}"));
            f.lnam_refs = lnam_refs(rec);
        }
        if options.lift_spatial_quapos && !quapos.is_empty() {
            if let Some(fspt) = rec.find("FSPT", 0) {
                f.spatial_quapos = (0..fspt.repeat_count())
                    .filter_map(|i| {
                        let (rcnm, rcid) = parse_name(fspt, i).map_or((0, -1), |n| n);
                        quapos.get(&(rcnm as i64, rcid as i64)).copied()
                    })
                    .collect();
            }
        }
        f
    }

    fn point_geometry(&self, rec: &Record) -> Option<Geometry> {
        let fspt = rec.find("FSPT", 0)?;
        let (rcnm, rcid) = parse_name(fspt, 0)?;
        let (x, y, _) = self.fetch_point(rcnm, rcid)?;
        Some(Geometry::Point(lat_lon_to_world(y, x)))
    }

    fn sounding_geometry(&self, rec: &Record) -> Option<Geometry> {
        let fspt = rec.find("FSPT", 0)?;
        if fspt.repeat_count() != 1 {
            return None;
        }
        let (rcnm, rcid) = parse_name(fspt, 0).unwrap_or((0, -1));
        let srec = if rcnm == RCNM_VI {
            self.vi.get(&rcid)
        } else {
            self.vc.get(&rcid)
        }?;
        let field = srec.find("SG2D", 0).or_else(|| srec.find("SG3D", 0))?;
        let defn = &field.defn;
        let xs = &defn.subfields[defn.subfield("XCOO")?];
        let ys = &defn.subfields[defn.subfield("YCOO")?];
        let has_z = defn.subfield("VE3D").is_some();
        let data = &field.data[..];
        let mut off = 0usize;
        let mut pts = Vec::new();
        for _ in 0..field.repeat_count() {
            let (y, c) = ys.extract_int(&data[off.min(data.len())..]);
            off += c;
            let (x, c) = xs.extract_int(&data[off.min(data.len())..]);
            off += c;
            let mut z = 0.0;
            if has_z {
                let (zi, c) = ys.extract_int(&data[off.min(data.len())..]);
                off += c;
                z = zi as f64 / self.somf;
            }
            let (x, y) = (x as f64 / self.comf, y as f64 / self.comf);
            pts.push(PointZ {
                pos: lat_lon_to_world(y, x),
                z,
            });
        }
        Some(Geometry::MultiPoint(pts))
    }

    /// `S57Reader::AssembleLineGeometry`.
    fn line_geometry(&self, rec: &Record) -> Option<Geometry> {
        let mut line: Vec<Pt> = Vec::new();
        let mut parts: Vec<Vec<Pt>> = Vec::new();
        for fspt in rec.fields.iter().filter(|f| f.tag() == "FSPT") {
            let (mut lastx, mut lasty) = (0.0f64, 0.0f64);
            for e in 0..fspt.repeat_count() {
                let reverse = fspt.int("ORNT", e).unwrap_or(0) == 2;
                let rcid = parse_name(fspt, e).map_or(-1, |n| n.1);
                let Some(srec) = self.ve.get(&rcid) else {
                    continue;
                };
                let Some(vrpt) = srec.find("VRPT", 0) else {
                    continue;
                };
                let name_id = |f: &Field, i: usize| parse_name(f, i).map_or(-1, |n| n.1);
                let (first, last);
                if vrpt.repeat_count() == 1 {
                    let a = name_id(vrpt, 0);
                    let Some(v2) = srec.find("VRPT", 1) else {
                        continue;
                    };
                    let b = name_id(v2, 0);
                    (first, last) = if reverse { (b, a) } else { (a, b) };
                } else if reverse {
                    (last, first) = (name_id(vrpt, 0), name_id(vrpt, 1));
                } else {
                    (first, last) = (name_id(vrpt, 0), name_id(vrpt, 1));
                }
                let Some((mut x, mut y, _)) = (first != -1)
                    .then(|| self.fetch_point(RCNM_VC, first))
                    .flatten()
                else {
                    continue;
                };
                if line.is_empty() {
                    line.push((x, y));
                } else if (lastx - x).abs() > 0.000_000_01 || (lasty - y).abs() > 0.000_000_01 {
                    parts.push(std::mem::take(&mut line));
                    line.push((x, y));
                }
                for sg in srec
                    .fields
                    .iter()
                    .filter(|f| f.tag() == "SG2D" || f.tag() == "AR2D")
                {
                    let d = &sg.defn;
                    let (Some(xi), Some(yi)) = (d.subfield("XCOO"), d.subfield("YCOO")) else {
                        // GDAL returns with the geometry unset
                        return None;
                    };
                    let n = sg.repeat_count();
                    let order: Box<dyn Iterator<Item = usize>> = if reverse {
                        Box::new((0..n).rev())
                    } else {
                        Box::new(0..n)
                    };
                    for i in order {
                        let xd = sg.subfield_data(xi, i)?;
                        x = d.subfields[xi].extract_int(xd).0 as f64 / self.comf;
                        let yd = sg.subfield_data(yi, i)?;
                        // (GDAL decodes YCOO with XCOO's format)
                        y = d.subfields[xi].extract_int(yd).0 as f64 / self.comf;
                        line.push((x, y));
                    }
                }
                lastx = x;
                lasty = y;
                if last != -1 {
                    if let Some((ex, ey, _)) = self.fetch_point(RCNM_VC, last) {
                        line.push((ex, ey));
                        lastx = ex;
                        lasty = ey;
                    }
                }
            }
        }
        let to_world = |l: Vec<Pt>| {
            l.into_iter()
                .map(|(x, y)| lat_lon_to_world(y, x))
                .collect::<Vec<_>>()
        };
        if !parts.is_empty() {
            parts.push(line);
            Some(Geometry::Lines(parts.into_iter().map(to_world).collect()))
        } else if line.len() >= 2 {
            Some(Geometry::Lines(vec![to_world(line)]))
        } else {
            None
        }
    }

    /// `S57Reader::AssembleAreaGeometry`.
    fn area_geometry(&self, rec: &Record) -> Geometry {
        let mut edges: Vec<Vec<Pt>> = Vec::new();
        for fspt in rec.fields.iter().filter(|f| f.tag() == "FSPT") {
            for e in 0..fspt.repeat_count() {
                let rcid = parse_name(fspt, e).map_or(-1, |n| n.1);
                let Some(srec) = self.ve.get(&rcid) else {
                    continue;
                };
                let mut line: Vec<Pt> = Vec::new();
                let vrpt = srec.find("VRPT", 0);
                if let Some(v) = vrpt {
                    if let Some((_, id)) = parse_name(v, 0) {
                        if let Some((x, y, _)) = self.fetch_point(RCNM_VC, id) {
                            line.push((x, y));
                        }
                    }
                }
                self.fetch_line(srec, &mut line);
                let end = match vrpt {
                    Some(v) if v.repeat_count() > 1 => parse_name(v, 1),
                    _ => srec.find("VRPT", 1).and_then(|v| parse_name(v, 0)),
                };
                if let Some((_, id)) = end {
                    if let Some((x, y, _)) = self.fetch_point(RCNM_VC, id) {
                        line.push((x, y));
                    }
                }
                edges.push(line);
            }
        }
        let polys = build_polygon_from_edges(edges);
        let to_world = |r: Vec<Pt>| {
            r.into_iter()
                .map(|(x, y)| lat_lon_to_world(y, x))
                .collect::<Vec<_>>()
        };
        Geometry::Areas(
            polys
                .into_iter()
                .map(|rings| {
                    let mut it = rings.into_iter().map(to_world);
                    Polygon {
                        outer: it.next().unwrap_or_default(),
                        holes: it.collect(),
                    }
                })
                .collect(),
        )
    }

    /// `S57Reader::FetchLine(rec, line.len(), +1, line)`: append the edge's
    /// SG2D/AR2D vertices (AR2D arcs stroked to 30 points).
    fn fetch_line(&self, srec: &Record, line: &mut Vec<Pt>) {
        let start = line.len();
        let mut npoints = 0usize;
        for sg in &srec.fields {
            let is_arc = match sg.tag() {
                "SG2D" => false,
                "AR2D" => true,
                _ => continue,
            };
            let d = &sg.defn;
            let (Some(xi), Some(yi)) = (d.subfield("XCOO"), d.subfield("YCOO")) else {
                return;
            };
            let n = sg.repeat_count();
            if n == 0 {
                continue;
            }
            let mut base = start + npoints;
            if line.len() < start + npoints + n {
                line.resize(start + npoints + n, (0.0, 0.0));
            }
            npoints += n;
            let standard = d.subfields.len() == 2
                && d.subfields[xi].format.eq_ignore_ascii_case("b24")
                && d.subfields[yi].format.eq_ignore_ascii_case("b24");
            if standard {
                let Some(data) = sg.subfield_data(yi, 0) else {
                    return;
                };
                for i in 0..n {
                    let o = i * 8;
                    if o + 8 > data.len() {
                        return;
                    }
                    let yv = i32::from_le_bytes(data[o..o + 4].try_into().unwrap());
                    let xv = i32::from_le_bytes(data[o + 4..o + 8].try_into().unwrap());
                    line[base] = (xv as f64 / self.comf, yv as f64 / self.comf);
                    base += 1;
                }
            } else {
                for i in 0..n {
                    let Some(xd) = sg.subfield_data(xi, i) else {
                        return;
                    };
                    let xv = d.subfields[xi].extract_int(xd).0;
                    let Some(yd) = sg.subfield_data(yi, i) else {
                        return;
                    };
                    let yv = d.subfields[xi].extract_int(yd).0;
                    line[base] = (xv as f64 / self.comf, yv as f64 / self.comf);
                    base += 1;
                }
            }
            if is_arc && line.len() >= 3 {
                let last = line.len() - 1;
                let arc = stroke_arc_points(line[last], line[last - 1], line[last - 2], 30);
                line.truncate(last - 2);
                line.extend(arc);
            }
        }
    }

    /// Lon/lat bounds of every spatial record (`S57Reader::GetExtent`).
    pub(super) fn vector_extent(&self) -> Option<(f64, f64, f64, f64)> {
        let mut b: Option<(i32, i32, i32, i32)> = None;
        let mut add = |x: i32, y: i32| {
            b = Some(match b {
                None => (x, y, x, y),
                Some((x0, y0, x1, y1)) => (x0.min(x), y0.min(y), x1.max(x), y1.max(y)),
            });
        };
        for idx in [&self.vi, &self.vc, &self.ve, &self.vf] {
            for rec in idx.values() {
                if let Some(f) = rec.find("SG3D", 0) {
                    for c in f.data.chunks_exact(12) {
                        add(
                            i32::from_le_bytes(c[4..8].try_into().unwrap()),
                            i32::from_le_bytes(c[0..4].try_into().unwrap()),
                        );
                    }
                } else if let Some(f) = rec.find("SG2D", 0) {
                    for c in f.data.chunks_exact(8) {
                        add(
                            i32::from_le_bytes(c[4..8].try_into().unwrap()),
                            i32::from_le_bytes(c[0..4].try_into().unwrap()),
                        );
                    }
                }
            }
        }
        b.map(|(x0, y0, x1, y1)| {
            (
                x0 as f64 / self.comf,
                y0 as f64 / self.comf,
                x1 as f64 / self.comf,
                y1 as f64 / self.comf,
            )
        })
    }
}

/// `S57StrokeArcToOGRGeometry_Points`.
fn stroke_arc_points(start: Pt, center: Pt, end: Pt, n: usize) -> Vec<Pt> {
    let (mut a0, mut a1) = (0.0f64, 360.0f64);
    if start != end {
        a0 = (start.1 - center.1).atan2(start.0 - center.0).to_degrees();
        a1 = (end.1 - center.1).atan2(end.0 - center.0).to_degrees();
        while a0 < a1 {
            a0 += 360.0;
        }
        if a1 - a0 > 360.0 {
            std::mem::swap(&mut a0, &mut a1);
            while a1 < a0 {
                a0 -= 360.0;
            }
        }
    }
    let r = ((center.0 - start.0).powi(2) + (center.1 - start.1).powi(2)).sqrt();
    let n = n.max(2);
    let slice = (a1 - a0) / (n - 1) as f64;
    (0..n)
        .map(|i| {
            let a = (a0 + i as f64 * slice) * std::f64::consts::PI / 180.0;
            (center.0 + a.cos() * r, center.1 + a.sin() * r)
        })
        .collect()
}

/// LNAM_REFS from the FFPT field (`GenerateLNAMAndRefs`).
fn lnam_refs(rec: &Record) -> Vec<String> {
    let Some(ffpt) = rec.find("FFPT", 0) else {
        return Vec::new();
    };
    let (Some(li), Some(ri)) = (ffpt.defn.subfield("LNAM"), ffpt.defn.subfield("RIND")) else {
        return Vec::new();
    };
    let mut refs = Vec::new();
    for i in 0..ffpt.repeat_count() {
        match ffpt.subfield_data(li, i) {
            Some(d) if d.len() >= 8 => refs.push(format!(
                "{:02X}{:02X}{:02X}{:02X}{:02X}{:02X}{:02X}{:02X}",
                d[1], d[0], d[5], d[4], d[3], d[2], d[7], d[6]
            )),
            _ => return Vec::new(),
        }
        match ffpt.subfield_data(ri, i) {
            Some(d) if !d.is_empty() => {}
            _ => return Vec::new(),
        }
    }
    refs
}

fn latin1(b: &[u8]) -> String {
    c_str(b).iter().map(|&c| c as char).collect()
}

/// UCS-2 national string (DSSI NALL = 2), as `RecodeByDSSI` decodes it.
fn ucs2(raw: &[u8]) -> String {
    let mut b = raw.to_vec();
    b.extend_from_slice(&[0, 0, 0]);
    let end = |i: usize| {
        (b[2 * i] == iso8211::UT && b[2 * i + 1] == 0) || (b[2 * i] == 0 && b[2 * i + 1] == 0)
    };
    let mut i = 0;
    let mut le = true;
    if b[0] == 0xFF && b[1] == 0xFE {
        i = 1;
    } else if b[0] == 0xFE && b[1] == 0xFF {
        le = false;
        i = 1;
    }
    let mut units = Vec::new();
    while 2 * i + 1 < b.len() && !end(i) {
        units.push(if le {
            u16::from_le_bytes([b[2 * i], b[2 * i + 1]])
        } else {
            u16::from_be_bytes([b[2 * i], b[2 * i + 1]])
        });
        i += 1;
    }
    char::decode_utf16(units)
        .map(|c| c.unwrap_or(char::REPLACEMENT_CHARACTER))
        .collect()
}

/// OGR `SetField(int, const char*)` on an integer field: `strtoll`,
/// clamped to 32 bits.
fn ogr_int(s: &str) -> i64 {
    let b = s.as_bytes();
    let mut i = 0;
    while i < b.len() && matches!(b[i], b' ' | b'\t' | b'\n' | b'\r' | 0x0b | 0x0c) {
        i += 1;
    }
    let mut neg = false;
    if i < b.len() && (b[i] == b'+' || b[i] == b'-') {
        neg = b[i] == b'-';
        i += 1;
    }
    let mut v: i128 = 0;
    while i < b.len() && b[i].is_ascii_digit() {
        v = (v * 10 + (b[i] - b'0') as i128).min(i64::MAX as i128 + 1);
        i += 1;
    }
    let v = if neg { -v } else { v };
    v.clamp(i32::MIN as i128, i32::MAX as i128) as i64
}

fn ogr_value(ty: FieldType, value: String) -> AttrValue {
    match ty {
        FieldType::Integer => AttrValue::Int(ogr_int(&value)),
        FieldType::Real => AttrValue::Float(strtod(value.as_bytes()).0),
        FieldType::String => AttrValue::Str(value),
        FieldType::StringList => AttrValue::StrList(
            value
                .split(',')
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .collect(),
        ),
    }
}

/// `ApplyObjectClassAttributes`: ATTF then NATF, keeping only attributes in
/// the class's schema, typed as GDAL types them.
fn apply_attributes(rec: &Record, class: &ObjectClass, nall: i32) -> BTreeMap<String, AttrValue> {
    let cat = catalog();
    let mut attrs = BTreeMap::new();
    let Some(attf) = rec.find("ATTF", 0) else {
        return attrs;
    };
    for i in 0..attf.repeat_count() {
        let code = attf.int("ATTL", i).unwrap_or(0);
        let Some(acronym) = cat.attr_acronym(code) else {
            continue;
        };
        let Some(raw) = attf.bytes("ATVL", i) else {
            return attrs;
        };
        let value = latin1(raw);
        let Some(ty) = class.field(acronym) else {
            continue;
        };
        match ty {
            FieldType::Integer | FieldType::Real if value.is_empty() => {}
            _ => {
                attrs.insert(acronym.to_string(), ogr_value(ty, value));
            }
        }
    }
    let Some(natf) = rec.find("NATF", 0) else {
        return attrs;
    };
    for i in 0..natf.repeat_count() {
        let code = natf.int("ATTL", i).unwrap_or(0);
        let Some(acronym) = cat.attr_acronym(code) else {
            continue;
        };
        let Some(raw) = natf.bytes("ATVL", i) else {
            continue;
        };
        let value = if nall == 2 { ucs2(raw) } else { latin1(raw) };
        let Some(ty) = class.field(acronym) else {
            continue;
        };
        match ty {
            FieldType::StringList if value.is_empty() => {}
            FieldType::StringList => {
                attrs.insert(acronym.to_string(), AttrValue::StrList(vec![value]));
            }
            _ => {
                attrs.insert(acronym.to_string(), ogr_value(ty, value));
            }
        }
    }
    attrs
}

/// Byte range `[start, start + n * size)` of `field`'s data, if present.
fn raw_slice(field: &Field, start: usize, len: usize) -> Option<Vec<u8>> {
    field.data.get(start..start + len).map(<[u8]>::to_vec)
}

/// The insert / delete / modify of fixed-size pointer or coordinate
/// instances shared by FSPC, VRPC, SGCC and FFPC updates.
fn splice_instances(
    target: &mut Record,
    dst: usize,
    src: Option<&Field>,
    op: i32,
    index: i32,
    count: i32,
    size: usize,
) -> bool {
    if count < 0 || size == 0 {
        return false;
    }
    let count = count as usize;
    match op {
        1 => {
            let Some(src) = src else { return false };
            let Some(mut ins) = raw_slice(src, 0, size * count) else {
                return false;
            };
            if index >= 1 && (index as usize) <= target.fields[dst].repeat_count() {
                let Some(existing) =
                    raw_slice(&target.fields[dst], size * (index as usize - 1), size)
                else {
                    return false;
                };
                ins.extend_from_slice(&existing);
            }
            index >= 1 && target.set_field_raw(dst, index as usize - 1, &ins)
        }
        2 => {
            for i in (0..count).rev() {
                let at = i as i64 + index as i64 - 1;
                if at >= 0 {
                    target.set_field_raw(dst, at as usize, &[]);
                }
            }
            true
        }
        3 => {
            let Some(src) = src else { return false };
            if src.data.len() < count * size {
                return false;
            }
            for i in 0..count {
                let at = i as i64 + index as i64 - 1;
                let raw = src.data[size * i..size * (i + 1)].to_vec();
                if at >= 0 {
                    target.set_field_raw(dst, at as usize, &raw);
                }
            }
            true
        }
        _ => true,
    }
}

/// Field `tag` of `target`, adding it (with the given default handling) if
/// missing. `delete_default` drops the default instance `AddField` makes.
fn ensure_field(
    target: &mut Record,
    module: &Module,
    tag: &str,
    delete_default: bool,
) -> Option<usize> {
    if let Some(i) = target.find_index(tag) {
        return Some(i);
    }
    let defn: Arc<_> = module.find(tag)?.clone();
    let i = target.add_field(defn);
    if delete_default {
        target.set_field_raw(i, 0, &[]);
    }
    Some(i)
}

/// `S57Reader::ApplyRecordUpdate` (RUIN = 3, modify in place).
fn apply_record_update(target: &mut Record, upd: &Record, module: &Module) -> bool {
    let Some(key) = upd.key_tag().map(str::to_string) else {
        return false;
    };
    if target.int(&key, "RVER", 0) + 1 != upd.int(&key, "RVER", 0) {
        return false;
    }
    let Some(ki) = target.find_index(&key) else {
        return false;
    };
    {
        let kf = &target.fields[ki];
        let Some(si) = kf.defn.subfield("RVER") else {
            return false;
        };
        if !kf.defn.subfields[si].format.eq_ignore_ascii_case("b12") {
            return false;
        }
        let Some(d) = kf.subfield_data(si, 0) else {
            return false;
        };
        let off = kf.data.len() - d.len();
        let v = (upd.int(&key, "RVER", 0) as u16).to_le_bytes();
        if off + 2 > kf.data.len() {
            return false;
        }
        target.fields[ki].data[off..off + 2].copy_from_slice(&v);
    }

    // feature → spatial pointers
    if let Some(fspc) = upd.find("FSPC", 0) {
        let op = fspc.int("FSUI", 0).unwrap_or(0);
        let src = upd.find("FSPT", 0);
        let Some(dst) = target.find_index("FSPT") else {
            return false;
        };
        if src.is_none() && op != 2 {
            return false;
        }
        let size = target.fields[dst].defn.fixed_width;
        let (ix, n) = (
            fspc.int("FSIX", 0).unwrap_or(0),
            fspc.int("NSPT", 0).unwrap_or(0),
        );
        if !splice_instances(target, dst, src, op, ix, n, size) {
            return false;
        }
    }

    // vector → vector pointers
    if let Some(vrpc) = upd.find("VRPC", 0) {
        let op = vrpc.int("VPUI", 0).unwrap_or(0);
        let src = upd.find("VRPT", 0);
        let Some(dst) = target.find_index("VRPT") else {
            return false;
        };
        if src.is_none() && op != 2 {
            return false;
        }
        let size = target.fields[dst].defn.fixed_width;
        let (ix, n) = (
            vrpc.int("VPIX", 0).unwrap_or(0),
            vrpc.int("NVPT", 0).unwrap_or(0),
        );
        if !splice_instances(target, dst, src, op, ix, n, size) {
            return false;
        }
    }

    // coordinates
    if let Some(sgcc) = upd.find("SGCC", 0) {
        let op = sgcc.int("CCUI", 0).unwrap_or(0);
        let mut src = upd.find("SG2D", 0);
        let dst = match target.find_index("SG2D") {
            Some(i) => i,
            None => match target.find_index("SG3D") {
                Some(i) => {
                    src = upd.find("SG3D", 0);
                    i
                }
                None => {
                    if op != 1 {
                        return false;
                    }
                    let Some(i) = ensure_field(target, module, "SG2D", true) else {
                        return false;
                    };
                    i
                }
            },
        };
        if src.is_none() && op != 2 {
            return false;
        }
        let size = target.fields[dst].defn.fixed_width;
        let (ix, n) = (
            sgcc.int("CCIX", 0).unwrap_or(0),
            sgcc.int("CCNC", 0).unwrap_or(0),
        );
        if !splice_instances(target, dst, src, op, ix, n, size) {
            return false;
        }
    } else if target.find_index("VRID").is_some() && upd.find_index("VRID").is_some() {
        // vector record update carrying SG2D without SGCC: replace the
        // coordinates wholesale (GDAL #5306)
        if let Some(src) = upd.find("SG2D", 0) {
            let Some(dst) = ensure_field(target, module, "SG2D", false) else {
                return false;
            };
            target.set_field_whole(dst, &src.data);
        }
    }

    // feature → feature pointers (10-byte FFPT, COMT assumed empty)
    if let Some(ffpc) = upd.find("FFPC", 0) {
        let op = ffpc.int("FFUI", 0).unwrap_or(0);
        let src = upd.find("FFPT", 0);
        let has_dst = target.find_index("FFPT").is_some();
        if (src.is_none() && op != 2) || (!has_dst && op != 1) {
            return false;
        }
        let Some(dst) = ensure_field(target, module, "FFPT", true) else {
            return false;
        };
        let (ix, n) = (
            ffpc.int("FFIX", 0).unwrap_or(0),
            ffpc.int("NFPT", 0).unwrap_or(0),
        );
        if !splice_instances(target, dst, src, op, ix, n, 10) {
            return false;
        }
    }

    // attributes: replace / add / delete (0x7f) by ATTL
    if let Some(src) = upd.find("ATTF", 0) {
        let Some(dst) = ensure_field(target, module, "ATTF", false) else {
            return false;
        };
        for a in 0..src.repeat_count() {
            let attl = src.int("ATTL", a).unwrap_or(0);
            let n = target.fields[dst].repeat_count();
            let t = (0..n)
                .rev()
                .find(|&t| target.fields[dst].int("ATTL", t).unwrap_or(0) == attl)
                .unwrap_or(n);
            let Some((s, len)) = src.instance_range(a) else {
                continue;
            };
            let raw = src.data[s..s + len].to_vec();
            if raw.get(2) == Some(&0x7f) {
                target.set_field_raw(dst, t, &[]);
            } else {
                target.set_field_raw(dst, t, &raw);
            }
        }
    }
    true
}

/// Cell extent: union of the feature extents, as the GDAL path built it.
pub(super) fn cell_from(meta: CellMeta, features: Vec<Feature>) -> Cell {
    let mut extent = Extent::invalid();
    for f in &features {
        extent.extend(&f.extent);
    }
    Cell {
        meta,
        features,
        extent,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ogr_int_semantics() {
        assert_eq!(ogr_int("12"), 12);
        assert_eq!(ogr_int(" 7.9"), 7);
        assert_eq!(ogr_int("x"), 0);
        assert_eq!(ogr_int("99999999999"), i32::MAX as i64);
    }

    #[test]
    fn national_strings() {
        assert_eq!(latin1(b"K\xf8ge"), "Køge");
        assert_eq!(ucs2(b"\xff\xfeA\x00\xe5\x00\x1f"), "Aå");
        assert_eq!(ucs2(b"A\x00B\x00\x1f"), "AB");
    }

    #[test]
    fn arc_stroke_endpoints() {
        let pts = stroke_arc_points((1.0, 0.0), (0.0, 0.0), (0.0, 1.0), 30);
        assert_eq!(pts.len(), 30);
        let r = |p: &Pt| (p.0 * p.0 + p.1 * p.1).sqrt();
        assert!(pts.iter().all(|p| (r(p) - 1.0).abs() < 1e-12));
    }
}
