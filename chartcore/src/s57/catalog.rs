// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only
//
// Ported from GDAL's S57ClassRegistrar / S57GenerateObjectClassDefn
// (ogr/ogrsf_frmts/s57/s57classregistrar.cpp, s57featuredefns.cpp; MIT,
// Frank Warmerdam). The two CSVs next to this file are GDAL 3.10.3's
// `data/s57objectclasses.csv` and `data/s57attributes.csv` (MIT), vendored
// verbatim: they decide which attributes a class keeps and how each value
// is typed, so the reader matches the GDAL ingest path it replaced.
// GDAL's MIT copyright and permission notice: see LICENSE-GDAL in this directory.

//! The S-57 object catalogue as GDAL's class-based schema sees it.

use std::collections::HashMap;
use std::sync::OnceLock;

/// OGR field type GDAL gives an attribute (from its `Attributetype`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FieldType {
    /// `E` (enumeration) and `I` (integer); anything unrecognised too.
    Integer,
    /// `F`.
    Real,
    /// `A` (coded string) and `S` (free text).
    String,
    /// `L` — comma-separated list of codes.
    StringList,
}

pub struct ObjectClass {
    pub acronym: &'static str,
    /// The class's attributes (A, B, C sets in that order) with their
    /// field types; acronyms unknown to the attribute table are dropped.
    pub fields: Vec<(&'static str, FieldType)>,
}

impl ObjectClass {
    pub fn field(&self, acronym: &str) -> Option<FieldType> {
        self.fields
            .iter()
            .find(|(a, _)| *a == acronym)
            .map(|(_, t)| *t)
    }
}

pub struct Catalog {
    /// Attribute acronym by code.
    attrs: HashMap<i32, &'static str>,
    classes: HashMap<i32, ObjectClass>,
}

/// `CSLTokenizeStringComplex(line, ",", strip quotes, allow empty)`.
fn tokens(line: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let b = line.as_bytes();
    let mut start = 0;
    let mut quoted = false;
    for (i, &c) in b.iter().enumerate() {
        match c {
            b'"' => quoted = !quoted,
            b',' if !quoted => {
                out.push(line[start..i].trim_matches('"'));
                start = i + 1;
            }
            _ => {}
        }
    }
    out.push(line[start..].trim_matches('"'));
    out
}

fn field_type(ch: u8) -> FieldType {
    match ch {
        b'F' => FieldType::Real,
        b'A' | b'S' => FieldType::String,
        b'L' => FieldType::StringList,
        _ => FieldType::Integer,
    }
}

pub fn catalog() -> &'static Catalog {
    static CATALOG: OnceLock<Catalog> = OnceLock::new();
    CATALOG.get_or_init(|| {
        let mut attrs = HashMap::new();
        let mut by_acronym: HashMap<&'static str, FieldType> = HashMap::new();
        for line in include_str!("s57attributes.csv").lines().skip(1) {
            let line = line.trim_end_matches('\r');
            if line.contains("###") {
                continue;
            }
            let t = tokens(line);
            if t.len() < 5 {
                continue;
            }
            let code = super::iso8211::atoi(t[0].as_bytes());
            if code < 0 || attrs.contains_key(&code) {
                continue;
            }
            attrs.insert(code, t[2]);
            // FindAttrByAcronym is a binary search over an acronym-sorted
            // index; the first definition wins for the (absent in practice)
            // duplicates.
            by_acronym
                .entry(t[2])
                .or_insert_with(|| field_type(t[3].as_bytes().first().copied().unwrap_or(b'I')));
        }
        let mut classes = HashMap::new();
        for line in include_str!("s57objectclasses.csv").lines().skip(1) {
            let line = line.trim_end_matches('\r');
            if line.contains("###") {
                continue;
            }
            let t = tokens(line);
            if t.len() < 3 {
                continue;
            }
            let code = super::iso8211::atoi(t[0].as_bytes());
            let mut fields = Vec::new();
            for col in t.iter().skip(3).take(3) {
                for a in col.split(';').filter(|s| !s.is_empty()) {
                    if let Some(ty) = by_acronym.get(a) {
                        fields.push((*by_acronym.get_key_value(a).unwrap().0, *ty));
                    }
                }
            }
            // SelectClass(nOBJL) takes the first row with that code.
            classes.entry(code).or_insert(ObjectClass {
                acronym: t[2],
                fields,
            });
        }
        Catalog { attrs, classes }
    })
}

impl Catalog {
    pub fn attr_acronym(&self, code: i32) -> Option<&'static str> {
        self.attrs.get(&code).copied()
    }

    pub fn class(&self, objl: i32) -> Option<&ObjectClass> {
        self.classes.get(&objl)
    }
}

/// Attribute code of `QUAPOS` (positional quality on spatial records).
pub const QUAPOS: i32 = 402;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn known_entries() {
        let c = catalog();
        assert_eq!(c.attr_acronym(402), Some("QUAPOS"));
        let lights = c.class(75).unwrap();
        assert_eq!(lights.acronym, "LIGHTS");
        assert_eq!(lights.field("COLOUR"), Some(FieldType::StringList));
        assert_eq!(lights.field("VALNMR"), Some(FieldType::Real));
        assert_eq!(lights.field("SCAMIN"), Some(FieldType::Integer));
        assert_eq!(lights.field("OBJNAM"), Some(FieldType::String));
        // attributes outside the class's own lists are not in its schema
        assert_eq!(lights.field("DRVAL1"), None);
        assert_eq!(c.class(302).unwrap().acronym, "M_COVR");
        assert!(c.class(17028).is_none());
    }

    #[test]
    fn quoted_commas() {
        assert_eq!(
            tokens(r#"61,"Category of signal station, traffic",CATSIT,L,F"#),
            vec![
                "61",
                "Category of signal station, traffic",
                "CATSIT",
                "L",
                "F"
            ]
        );
    }
}
