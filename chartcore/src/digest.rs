// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! A stable hash of what a decoded cell contributes to tiles.
//!
//! Every edition of a chart set re-encrypts or re-stamps every cell file, so
//! file bytes say nothing about whether a cell changed. This hashes the
//! decoded, derived model instead: name, scale, and each feature's class,
//! RCID, attributes and geometry, in order. (The decoded coverage is built
//! from the M_COVR features, so it is in there too.) The cell's edition and
//! update numbers, LNAM links and group are left out: no tile byte reads them.
//!
//! Two cells with equal digests must cut identical tiles, so **anything new
//! the tiler reads from the model has to be hashed here**. The safe mistake is
//! hashing too much, which only re-renders tiles that did not need it.

use chacha20poly1305::aead::{AeadInOut, KeyInit};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};

use crate::coords::WorldXy;
use crate::model::{AttrValue, Cell, Geometry};

/// 128-bit content digest, lower-case hex. Poly1305 under a fixed key (the
/// AEAD's tag over associated data), which the crate already links: this is a
/// change detector over trusted charts, not a defence against forged ones.
pub fn content_digest(cell: &Cell) -> String {
    let buf = canonical(cell);
    let aead = XChaCha20Poly1305::new(&(*b"mivnav chart cell content digest").into());
    let tag = aead
        .encrypt_inout_detached(&XNonce::from([0u8; 24]), &buf, (&mut [][..]).into())
        .expect("a cell is far below the AEAD's length limit");
    tag.iter().map(|b| format!("{b:02x}")).collect()
}

/// Unambiguous byte form: every variable-length part carries its length and
/// every enum its variant.
fn canonical(cell: &Cell) -> Vec<u8> {
    let mut w = Vec::new();
    text(&mut w, &cell.meta.name);
    w.extend(cell.meta.compilation_scale.to_le_bytes());
    len(&mut w, cell.features.len());
    for f in &cell.features {
        text(&mut w, &f.acronym);
        match f.rcid {
            None => w.push(0),
            Some(r) => {
                w.push(1);
                w.extend(r.to_le_bytes());
            }
        }
        len(&mut w, f.attributes.len());
        for (k, v) in &f.attributes {
            text(&mut w, k);
            attr(&mut w, v);
        }
        match &f.geometry {
            None => w.push(0),
            Some(g) => geometry(&mut w, g),
        }
    }
    w
}

fn len(w: &mut Vec<u8>, n: usize) {
    w.extend((n as u64).to_le_bytes());
}

fn text(w: &mut Vec<u8>, s: &str) {
    len(w, s.len());
    w.extend(s.as_bytes());
}

fn attr(w: &mut Vec<u8>, v: &AttrValue) {
    match v {
        AttrValue::Int(v) => {
            w.push(1);
            w.extend(v.to_le_bytes());
        }
        AttrValue::Float(v) => {
            w.push(2);
            w.extend(v.to_bits().to_le_bytes());
        }
        AttrValue::Str(v) => {
            w.push(3);
            text(w, v);
        }
        AttrValue::Bool(v) => w.extend([4, *v as u8]),
        AttrValue::IntList(l) => {
            w.push(5);
            len(w, l.len());
            l.iter().for_each(|v| w.extend(v.to_le_bytes()));
        }
        AttrValue::FloatList(l) => {
            w.push(6);
            len(w, l.len());
            l.iter().for_each(|v| w.extend(v.to_bits().to_le_bytes()));
        }
        AttrValue::StrList(l) => {
            w.push(7);
            len(w, l.len());
            l.iter().for_each(|v| text(w, v));
        }
    }
}

fn point(w: &mut Vec<u8>, p: &WorldXy) {
    w.extend(p.x.to_le_bytes());
    w.extend(p.y.to_le_bytes());
}

fn points(w: &mut Vec<u8>, pts: &[WorldXy]) {
    len(w, pts.len());
    pts.iter().for_each(|p| point(w, p));
}

fn geometry(w: &mut Vec<u8>, g: &Geometry) {
    match g {
        Geometry::Point(p) => {
            w.push(1);
            point(w, p);
        }
        Geometry::MultiPoint(pts) => {
            w.push(2);
            len(w, pts.len());
            for p in pts {
                point(w, &p.pos);
                w.extend(p.z.to_bits().to_le_bytes());
            }
        }
        Geometry::Lines(lines) => {
            w.push(3);
            len(w, lines.len());
            lines.iter().for_each(|l| points(w, l));
        }
        Geometry::Areas(polys) => {
            w.push(4);
            len(w, polys.len());
            for p in polys {
                points(w, &p.outer);
                len(w, p.holes.len());
                p.holes.iter().for_each(|h| points(w, h));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::coords::Extent;
    use crate::model::{CellMeta, Feature};
    use std::collections::BTreeMap;

    fn cell() -> Cell {
        let mut attrs = BTreeMap::new();
        attrs.insert("DRVAL1".to_string(), AttrValue::Float(5.0));
        let line = vec![WorldXy::new(1, 2), WorldXy::new(3, 4), WorldXy::new(5, 6)];
        let mut f = Feature::new(
            42,
            "DEPARE".into(),
            attrs,
            Some(Geometry::Lines(vec![line])),
        );
        f.rcid = Some(7);
        Cell {
            meta: CellMeta {
                name: "DK5TEST".into(),
                edition: 1,
                update: 0,
                compilation_scale: 12_000,
            },
            features: vec![f],
            extent: Extent::invalid(),
        }
    }

    #[test]
    fn an_edition_bump_alone_is_not_a_change() {
        let mut c = cell();
        let d = content_digest(&c);
        c.meta.edition = 9;
        c.meta.update = 3;
        c.features[0].lnam = Some("x".into());
        assert_eq!(content_digest(&c), d);
        assert_eq!(d.len(), 32);
    }

    #[test]
    fn everything_a_tile_shows_changes_it() {
        let d = content_digest(&cell());
        let edits: [fn(&mut Cell); 8] = [
            |c| c.meta.name.push('X'),
            |c| c.meta.compilation_scale = 8_000,
            |c| c.features[0].rcid = None,
            |c| c.features[0].acronym = "DEPCNT".into(),
            |c| {
                c.features[0]
                    .attributes
                    .insert("DRVAL1".into(), AttrValue::Float(5.1));
            },
            |c| {
                c.features[0]
                    .attributes
                    .insert("DRVAL1".into(), AttrValue::Int(5));
            },
            // same vertices, split differently
            |c| {
                c.features[0].geometry = Some(Geometry::Lines(vec![
                    vec![WorldXy::new(1, 2), WorldXy::new(3, 4)],
                    vec![WorldXy::new(5, 6)],
                ]))
            },
            |c| {
                let f = c.features[0].clone();
                c.features.push(f);
            },
        ];
        let mut seen = vec![d];
        for edit in edits {
            let mut c = cell();
            edit(&mut c);
            let e = content_digest(&c);
            assert!(!seen.contains(&e));
            seen.push(e);
        }
    }
}
