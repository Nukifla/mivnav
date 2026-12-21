// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only
//
// Ported from GDAL's ISO 8211 library (frmts/iso8211: ddfmodule.cpp,
// ddffielddefn.cpp, ddfsubfielddefn.cpp, ddfrecord.cpp, ddffield.cpp;
// MIT, Frank Warmerdam / Even Rouault), GDAL v3.10.3.
// GDAL's MIT copyright and permission notice: see LICENSE-GDAL in this directory.

//! ISO/IEC 8211 reader: the container format S-57 cells are written in.
//!
//! Only what the S-57 reader needs, but with GDAL's exact semantics for the
//! parts it uses — variable-length subfield scanning (including the
//! lexical-level-2 UCS-2 heuristic), repeat counts, instance addressing and
//! the raw instance splice (`set_field_raw`) the S-57 update mechanism is
//! built on. A field's `data` keeps its trailing field terminator, exactly
//! like `DDFField`, because GDAL's repeat-count and splice arithmetic
//! depends on it.

use std::fmt;
use std::sync::Arc;

/// Unit (subfield) terminator.
pub const UT: u8 = 0x1f;
/// Field terminator.
pub const FT: u8 = 0x1e;

const LEADER: usize = 24;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Iso8211Error(pub String);

impl fmt::Display for Iso8211Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "ISO 8211: {}", self.0)
    }
}

impl std::error::Error for Iso8211Error {}

fn err<T>(m: impl Into<String>) -> Result<T, Iso8211Error> {
    Err(Iso8211Error(m.into()))
}

/// C `atoi`: leading whitespace, optional sign, decimal digits; anything
/// else ends the number. Wraps like the usual 32-bit implementation.
pub fn atoi(s: &[u8]) -> i32 {
    let mut i = 0;
    while i < s.len() && matches!(s[i], b' ' | b'\t' | b'\n' | b'\r' | 0x0b | 0x0c) {
        i += 1;
    }
    let mut neg = false;
    if i < s.len() && (s[i] == b'+' || s[i] == b'-') {
        neg = s[i] == b'-';
        i += 1;
    }
    let mut v: i64 = 0;
    while i < s.len() && s[i].is_ascii_digit() {
        v = (v * 10 + (s[i] - b'0') as i64).min(i64::MAX / 100);
        i += 1;
    }
    let v = if neg { -v } else { v };
    v as i32
}

/// `DDFScanInt`: `atoi` over at most `n` characters.
fn scan_int(s: &[u8], n: usize) -> i32 {
    atoi(&s[..n.min(s.len())])
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum BinFormat {
    NotBinary,
    UInt,
    SInt,
    FpReal,
    FloatReal,
    FloatComplex,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SfType {
    Str,
    Int,
    Float,
    BinaryString,
}

/// One subfield's name and format (`DDFSubfieldDefn`).
#[derive(Debug, Clone)]
pub struct SubfieldDefn {
    pub name: String,
    pub format: String,
    first: u8,
    ty: SfType,
    /// Bytes; meaningful only when not variable.
    width: usize,
    variable: bool,
    bin: BinFormat,
}

impl SubfieldDefn {
    fn new(name: &str) -> Self {
        SubfieldDefn {
            name: name.to_string(),
            format: "A".into(),
            first: b'A',
            ty: SfType::Str,
            width: 0,
            variable: true,
            bin: BinFormat::NotBinary,
        }
    }

    /// `DDFSubfieldDefn::SetFormat`.
    fn set_format(&mut self, f: &str) -> Result<(), Iso8211Error> {
        let b = f.as_bytes();
        if b.is_empty() {
            return err("empty subfield format");
        }
        self.format = f.to_string();
        self.first = b[0];
        if b.len() >= 2 && b[1] == b'(' {
            let w = atoi(&b[2..]);
            if w < 0 {
                return err(format!("format width {f} is invalid"));
            }
            self.width = w as usize;
            self.variable = w == 0;
        } else {
            self.variable = true;
        }
        match b[0] {
            b'A' | b'C' => self.ty = SfType::Str,
            b'R' => self.ty = SfType::Float,
            b'I' | b'S' => self.ty = SfType::Int,
            b'B' | b'b' => {
                self.variable = false;
                if b.len() < 2 {
                    return err(format!("binary format {f} is invalid"));
                }
                if b[1] == b'(' {
                    let w = atoi(&b[2..]);
                    if w < 0 || w % 8 != 0 {
                        return err(format!("format width {f} is invalid"));
                    }
                    self.width = (w / 8) as usize;
                    self.bin = BinFormat::SInt;
                    self.ty = if self.width < 5 {
                        SfType::Int
                    } else {
                        SfType::BinaryString
                    };
                } else {
                    self.bin = match b[1] {
                        b'0' => BinFormat::NotBinary,
                        b'1' => BinFormat::UInt,
                        b'2' => BinFormat::SInt,
                        b'3' => BinFormat::FpReal,
                        b'4' => BinFormat::FloatReal,
                        b'5' => BinFormat::FloatComplex,
                        _ => return err(format!("binary format {f} is invalid")),
                    };
                    let w = atoi(&b[2..]);
                    if w < 0 {
                        return err(format!("format width {f} is invalid"));
                    }
                    self.width = w as usize;
                    self.ty = if matches!(self.bin, BinFormat::UInt | BinFormat::SInt) {
                        SfType::Int
                    } else {
                        SfType::Float
                    };
                }
            }
            _ => return err(format!("format type of {f} not supported")),
        }
        Ok(())
    }

    /// Fixed width in bytes, 0 for variable-length subfields.
    pub fn width(&self) -> usize {
        if self.variable {
            0
        } else {
            self.width
        }
    }

    /// `DDFSubfieldDefn::GetDataLength`: `(data bytes, consumed bytes)`.
    pub fn data_length(&self, data: &[u8]) -> (usize, usize) {
        let max = data.len();
        if !self.variable {
            let w = self.width.min(max);
            return (w, w);
        }
        // A field ending in (UT|FT, 0x00) is taken to be double-byte
        // (S-57 lexical level 2, NATF/ATVL in UCS-2) — GDAL bug #1526.
        let ascii =
            !(max > 1 && (data[max - 2] == UT || data[max - 2] == FT) && data[max - 1] == 0);
        let mut len = 0;
        let mut extra = 0;
        while len < max {
            if ascii {
                if data[len] == UT || data[len] == FT {
                    break;
                }
            } else if len > 0 && (data[len - 1] == UT || data[len - 1] == FT) && data[len] == 0 {
                if len + 1 < max && data[len + 1] == FT {
                    extra += 1;
                }
                break;
            }
            len += 1;
        }
        let consumed = if max == 0 {
            len + extra
        } else {
            len + extra + 1
        };
        (len, consumed)
    }

    /// `ExtractStringData`: the raw bytes of this subfield.
    pub fn extract_bytes<'a>(&self, data: &'a [u8]) -> &'a [u8] {
        let (len, _) = self.data_length(data);
        &data[..len]
    }

    /// `ExtractIntData` (0 when the data is short or not numeric).
    pub fn extract_int(&self, data: &[u8]) -> (i32, usize) {
        match self.first {
            b'A' | b'I' | b'R' | b'S' | b'C' => {
                let (len, consumed) = self.data_length(data);
                (atoi(c_str(&data[..len])), consumed)
            }
            b'B' | b'b' => {
                let w = self.width;
                if w > data.len() || w >= 8 {
                    return (0, data.len().min(w));
                }
                let mut buf = [0u8; 8];
                if self.first == b'B' {
                    for i in 0..w {
                        buf[w - i - 1] = data[i];
                    }
                } else {
                    buf[..w].copy_from_slice(&data[..w]);
                }
                let v = match (self.bin, w) {
                    (BinFormat::UInt, 4) => u32::from_le_bytes(buf[..4].try_into().unwrap()) as i32,
                    (BinFormat::UInt, 1) => buf[0] as i32,
                    (BinFormat::UInt, 2) => u16::from_le_bytes([buf[0], buf[1]]) as i32,
                    (BinFormat::SInt, 4) => i32::from_le_bytes(buf[..4].try_into().unwrap()),
                    (BinFormat::SInt, 1) => buf[0] as i8 as i32,
                    (BinFormat::SInt, 2) => i16::from_le_bytes([buf[0], buf[1]]) as i32,
                    (BinFormat::FloatReal, 4) => {
                        f32::from_le_bytes(buf[..4].try_into().unwrap()) as i32
                    }
                    _ => 0,
                };
                (v, w)
            }
            _ => (0, 0),
        }
    }

    /// `ExtractFloatData`.
    pub fn extract_float(&self, data: &[u8]) -> f64 {
        match self.first {
            b'A' | b'I' | b'R' | b'S' | b'C' => {
                let (len, _) = self.data_length(data);
                strtod(c_str(&data[..len])).0
            }
            b'B' | b'b' => {
                let w = self.width;
                if w > data.len() || w > 8 {
                    return 0.0;
                }
                let mut buf = [0u8; 8];
                if self.first == b'B' {
                    for i in 0..w {
                        buf[w - i - 1] = data[i];
                    }
                } else {
                    buf[..w].copy_from_slice(&data[..w]);
                }
                match (self.bin, w) {
                    (BinFormat::UInt, 1) => buf[0] as f64,
                    (BinFormat::UInt, 2) => u16::from_le_bytes([buf[0], buf[1]]) as f64,
                    (BinFormat::UInt, 4) => u32::from_le_bytes(buf[..4].try_into().unwrap()) as f64,
                    (BinFormat::SInt, 1) => buf[0] as i8 as f64,
                    (BinFormat::SInt, 2) => i16::from_le_bytes([buf[0], buf[1]]) as f64,
                    (BinFormat::SInt, 4) => i32::from_le_bytes(buf[..4].try_into().unwrap()) as f64,
                    (BinFormat::FloatReal, 4) => {
                        f32::from_le_bytes(buf[..4].try_into().unwrap()) as f64
                    }
                    (BinFormat::FloatReal, 8) => f64::from_le_bytes(buf),
                    _ => 0.0,
                }
            }
            _ => 0.0,
        }
    }

    /// `GetDefaultValue`.
    fn default_value(&self, out: &mut Vec<u8>) {
        if self.variable {
            out.push(UT);
        } else {
            let fill = if self.bin == BinFormat::NotBinary {
                if matches!(self.ty, SfType::Int | SfType::Float) {
                    b'0'
                } else {
                    b' '
                }
            } else {
                0
            };
            out.extend(std::iter::repeat_n(fill, self.width));
        }
    }
}

/// The bytes before the first NUL — what a C string view of the data sees.
pub fn c_str(b: &[u8]) -> &[u8] {
    match b.iter().position(|&c| c == 0) {
        Some(n) => &b[..n],
        None => b,
    }
}

/// C `strtod` on a byte string (decimal forms only): the parsed value and
/// whether the whole string was consumed.
pub fn strtod(s: &[u8]) -> (f64, bool) {
    let mut i = 0;
    while i < s.len() && matches!(s[i], b' ' | b'\t' | b'\n' | b'\r' | 0x0b | 0x0c) {
        i += 1;
    }
    let start = i;
    if i < s.len() && (s[i] == b'+' || s[i] == b'-') {
        i += 1;
    }
    let mut digits = 0;
    while i < s.len() && s[i].is_ascii_digit() {
        i += 1;
        digits += 1;
    }
    if i < s.len() && s[i] == b'.' {
        i += 1;
        while i < s.len() && s[i].is_ascii_digit() {
            i += 1;
            digits += 1;
        }
    }
    if digits == 0 {
        return (0.0, s.is_empty());
    }
    let mut end = i;
    if i < s.len() && (s[i] == b'e' || s[i] == b'E') {
        let mut j = i + 1;
        if j < s.len() && (s[j] == b'+' || s[j] == b'-') {
            j += 1;
        }
        let k = j;
        while j < s.len() && s[j].is_ascii_digit() {
            j += 1;
        }
        if j > k {
            end = j;
        }
    }
    let text = std::str::from_utf8(&s[start..end]).unwrap_or("0");
    (text.parse().unwrap_or(0.0), end == s.len())
}

/// One field's definition from the DDR (`DDFFieldDefn`).
#[derive(Debug, Clone)]
pub struct FieldDefn {
    pub tag: String,
    pub repeating: bool,
    pub subfields: Vec<SubfieldDefn>,
    /// Sum of subfield widths when all are fixed, else 0.
    pub fixed_width: usize,
}

impl FieldDefn {
    pub fn subfield(&self, name: &str) -> Option<usize> {
        self.subfields.iter().position(|s| s.name == name)
    }

    /// `DDFFieldDefn::GetDefaultValue`.
    pub fn default_value(&self) -> Vec<u8> {
        let mut v = Vec::new();
        for s in &self.subfields {
            s.default_value(&mut v);
        }
        v
    }

    fn parse(tag: &str, control_len: usize, area: &[u8]) -> Result<FieldDefn, Iso8211Error> {
        if area.len() < 2 {
            return err(format!("field {tag}: descriptor too short"));
        }
        let elementary = matches!(area[0], b' ' | b'0') || !matches!(area[0], b'1' | b'2' | b'3');
        let mut off = control_len.min(area.len());
        let fetch = |off: &mut usize| -> String {
            let rest = &area[*off..];
            let mut i = 0;
            while i + 1 < rest.len() && rest[i] != UT && rest[i] != FT {
                i += 1;
            }
            let mut consumed = i;
            if i < rest.len() && (rest[i] == UT || rest[i] == FT) {
                consumed += 1;
            }
            *off += consumed;
            String::from_utf8_lossy(&rest[..i]).into_owned()
        };
        let _name = fetch(&mut off);
        let array_descr = fetch(&mut off);
        let format_controls = fetch(&mut off);
        let mut defn = FieldDefn {
            tag: tag.to_string(),
            repeating: false,
            subfields: Vec::new(),
            fixed_width: 0,
        };
        if elementary {
            return Ok(defn);
        }
        // BuildSubfields: ignore anything before the last '*'.
        let mut sub = array_descr.as_str();
        if let Some(p) = sub.rfind('*') {
            sub = &sub[p..];
        }
        if let Some(rest) = sub.strip_prefix('*') {
            defn.repeating = true;
            sub = rest;
        }
        for name in sub.split('!').filter(|s| !s.is_empty()) {
            defn.subfields.push(SubfieldDefn::new(name));
        }
        // ApplyFormats.
        let fc = format_controls.as_bytes();
        if fc.len() < 2 || fc[0] != b'(' || fc[fc.len() - 1] != b')' {
            return err(format!("format controls for {tag} missing brackets"));
        }
        let list = expand_format(fc)
            .ok_or_else(|| Iso8211Error(format!("invalid format controls for {tag}")))?;
        let items: Vec<&[u8]> = list
            .split(|&c| c == b',')
            .filter(|s| !s.is_empty())
            .collect();
        let mut n = 0;
        for item in &items {
            let mut p = 0;
            while p < item.len() && item[p].is_ascii_digit() {
                p += 1;
            }
            if n >= defn.subfields.len() {
                break; // more formats than subfields: GDAL warns and ignores
            }
            defn.subfields[n].set_format(&String::from_utf8_lossy(&item[p..]))?;
            n += 1;
        }
        if n < defn.subfields.len() {
            return err(format!("fewer formats than subfields for {tag}"));
        }
        defn.fixed_width = 0;
        for s in &defn.subfields {
            if s.width() == 0 {
                defn.fixed_width = 0;
                break;
            }
            defn.fixed_width += s.width();
        }
        Ok(defn)
    }
}

/// `DDFFieldDefn::ExtractSubstring`.
fn extract_substring(src: &[u8]) -> Option<&[u8]> {
    let mut bracket = 0i32;
    let mut i = 0;
    while i < src.len() && (bracket > 0 || src[i] != b',') {
        if src[i] == b'(' {
            bracket += 1;
        } else if src[i] == b')' {
            bracket -= 1;
            if bracket < 0 {
                return None;
            }
        }
        i += 1;
    }
    if bracket > 0 {
        return None;
    }
    if !src.is_empty() && src[0] == b'(' {
        if i < 2 {
            return None;
        }
        Some(&src[1..i - 1])
    } else {
        Some(&src[..i])
    }
}

/// `DDFFieldDefn::ExpandFormat`: strip bracket levels and expand repeat
/// counts, `(A,2b24)` → `A,b24,b24`.
fn expand_format(src: &[u8]) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    let mut i = 0;
    while i < src.len() {
        let at_start = i == 0 || src[i - 1] == b',';
        if at_start && src[i] == b'(' {
            let contents = extract_substring(&src[i..])?;
            let expanded = expand_format(contents)?;
            if expanded.is_empty() {
                return None;
            }
            out.extend_from_slice(&expanded);
            i += contents.len() + 2;
        } else if at_start && src[i].is_ascii_digit() {
            let repeat = atoi(&src[i..]);
            if !(0..=100).contains(&repeat) {
                return None;
            }
            while i < src.len() && src[i].is_ascii_digit() {
                i += 1;
            }
            let next = &src[i..];
            let contents = extract_substring(next)?;
            let expanded = expand_format(contents)?;
            if expanded.is_empty() {
                return None;
            }
            for r in 0..repeat {
                out.extend_from_slice(&expanded);
                if r < repeat - 1 {
                    out.push(b',');
                }
            }
            i += contents.len() + if next.first() == Some(&b'(') { 2 } else { 0 };
        } else {
            out.push(src[i]);
            i += 1;
        }
        if out.len() > 1024 * 1024 {
            return None;
        }
    }
    Some(out)
}

/// The data descriptive record: every field definition of a file.
#[derive(Debug, Clone, Default)]
pub struct Module {
    pub defns: Vec<Arc<FieldDefn>>,
}

impl Module {
    pub fn find(&self, tag: &str) -> Option<&Arc<FieldDefn>> {
        self.defns.iter().find(|d| d.tag == tag)
    }
}

/// One field instance in a data record (`DDFField`). `data` includes the
/// trailing field terminator.
#[derive(Debug, Clone)]
pub struct Field {
    pub defn: Arc<FieldDefn>,
    pub data: Vec<u8>,
}

impl Field {
    pub fn tag(&self) -> &str {
        &self.defn.tag
    }

    /// `DDFField::GetRepeatCount`.
    pub fn repeat_count(&self) -> usize {
        if !self.defn.repeating {
            return 1;
        }
        let size = self.data.len();
        if self.defn.fixed_width > 0 {
            return size / self.defn.fixed_width;
        }
        let mut off = 0usize;
        let mut count = 1usize;
        loop {
            let before = off;
            for sf in &self.defn.subfields {
                let consumed = if sf.width() > size.saturating_sub(off) {
                    sf.width()
                } else {
                    sf.data_length(&self.data[off.min(size)..]).1
                };
                off += consumed;
                if off > size {
                    return count - 1;
                }
            }
            if off == before {
                return count - 1;
            }
            if off as isize > size as isize - 2 {
                return count;
            }
            count += 1;
        }
    }

    /// `DDFField::GetSubfieldData`: the bytes from the start of subfield
    /// `sf` of repeat `instance` to the end of the field.
    pub fn subfield_data(&self, sf: usize, instance: usize) -> Option<&[u8]> {
        let size = self.data.len();
        let mut off = 0usize;
        let mut inst = instance;
        if inst > 0 && self.defn.fixed_width > 0 {
            off = self.defn.fixed_width * inst;
            inst = 0;
        }
        loop {
            for (i, s) in self.defn.subfields.iter().enumerate() {
                if size <= off {
                    return None;
                }
                if i == sf && inst == 0 {
                    return Some(&self.data[off..]);
                }
                off += s.data_length(&self.data[off..]).1;
            }
            if inst == 0 {
                return None;
            }
            inst -= 1;
        }
    }

    /// `DDFField::GetInstanceData`: `(offset, size)` of one repeat.
    pub fn instance_range(&self, instance: usize) -> Option<(usize, usize)> {
        if instance >= self.repeat_count() {
            return None;
        }
        if self.defn.subfields.is_empty() {
            return Some((0, self.data.len()));
        }
        let first = self.subfield_data(0, instance)?;
        let start = self.data.len() - first.len();
        let last_i = self.defn.subfields.len() - 1;
        let last = self.subfield_data(last_i, instance)?;
        let (_, w) = self.defn.subfields[last_i].data_length(last);
        let rem1 = first.len();
        let rem2 = last.len();
        Some((start, rem1 - (rem2 - w)))
    }

    pub fn int(&self, name: &str, instance: usize) -> Option<i32> {
        let sf = self.defn.subfield(name)?;
        let data = self.subfield_data(sf, instance)?;
        Some(self.defn.subfields[sf].extract_int(data).0)
    }

    pub fn float(&self, name: &str, instance: usize) -> Option<f64> {
        let sf = self.defn.subfield(name)?;
        let data = self.subfield_data(sf, instance)?;
        Some(self.defn.subfields[sf].extract_float(data))
    }

    pub fn bytes(&self, name: &str, instance: usize) -> Option<&[u8]> {
        let sf = self.defn.subfield(name)?;
        let data = self.subfield_data(sf, instance)?;
        Some(self.defn.subfields[sf].extract_bytes(data))
    }
}

/// A data record: its fields in file order.
#[derive(Debug, Clone, Default)]
pub struct Record {
    pub fields: Vec<Field>,
}

impl Record {
    /// The `nth` field with this tag (`FindField(tag, nth)`).
    pub fn find(&self, tag: &str, nth: usize) -> Option<&Field> {
        self.fields.iter().filter(|f| f.tag() == tag).nth(nth)
    }

    pub fn find_index(&self, tag: &str) -> Option<usize> {
        self.fields.iter().position(|f| f.tag() == tag)
    }

    /// `GetIntSubfield(tag, 0, name, instance)`, 0 when absent.
    pub fn int(&self, tag: &str, name: &str, instance: usize) -> i32 {
        self.find(tag, 0)
            .and_then(|f| f.int(name, instance))
            .unwrap_or(0)
    }

    /// The key field (the field after `0001`): `GetField(1)`.
    pub fn key_tag(&self) -> Option<&str> {
        self.fields.get(1).map(|f| f.tag())
    }

    /// `DDFRecord::AddField`: append a field holding one default instance.
    pub fn add_field(&mut self, defn: Arc<FieldDefn>) -> usize {
        let mut data = defn.default_value();
        data.push(FT);
        self.fields.push(Field { defn, data });
        self.fields.len() - 1
    }

    /// `DDFRecord::SetFieldRaw(field, instance, raw)`: replace repeat
    /// `instance` of field `idx` with `raw` (which may hold several
    /// instances, or none to delete it); `instance == repeat count`
    /// appends.
    pub fn set_field_raw(&mut self, idx: usize, instance: usize, raw: &[u8]) -> bool {
        let field = &mut self.fields[idx];
        let repeat = field.repeat_count();
        if instance > repeat {
            return false;
        }
        let size = field.data.len();
        if (instance == repeat || !field.defn.repeating)
            && !(repeat == 0 && size > 0 && !(size == 1 && field.data[0] == FT))
        {
            if !field.defn.repeating && instance != 0 {
                return false;
            }
            let mut old = size;
            if old == 0 {
                old = 1;
                field.data.push(FT);
            }
            // insert raw before the trailing terminator
            field.data.truncate(old - 1);
            field.data.extend_from_slice(raw);
            field.data.push(FT);
            return true;
        }
        let (start, inst_size) = if size == 0 {
            (0, 0)
        } else {
            match field.instance_range(instance) {
                Some(r) => r,
                None => return false,
            }
        };
        field
            .data
            .splice(start..start + inst_size, raw.iter().copied());
        true
    }

    /// `DDFRecord::SetFieldRaw(field, raw)`: replace the whole field.
    pub fn set_field_whole(&mut self, idx: usize, raw: &[u8]) {
        let field = &mut self.fields[idx];
        field.data.clear();
        field.data.extend_from_slice(raw);
        if raw.last() != Some(&FT) {
            field.data.push(FT);
        }
    }

    /// `DDFRecord::TransferTo`: rebind every field to `module`'s
    /// definition of the same tag.
    pub fn transfer_to(&mut self, module: &Module) -> bool {
        for f in &mut self.fields {
            match module.find(f.tag()) {
                Some(d) => f.defn = d.clone(),
                None => return false,
            }
        }
        true
    }
}

/// A parsed ISO 8211 file: its DDR and every data record.
#[derive(Debug, Clone, Default)]
pub struct File {
    pub module: Module,
    pub records: Vec<Record>,
}

/// Parse a whole ISO 8211 file (`DDFModule::Open` + `ReadRecord` loop).
pub fn parse(bytes: &[u8]) -> Result<File, Iso8211Error> {
    if bytes.len() < LEADER {
        return err("leader is short");
    }
    let leader = &bytes[..LEADER];
    let mut valid = leader.iter().all(|&c| (32..=126).contains(&c));
    valid &= matches!(leader[5], b'1' | b'2' | b'3');
    valid &= leader[6] == b'L';
    valid &= matches!(leader[8], b'1' | b' ');
    let rec_len = scan_int(&leader[0..], 5);
    let control_len = scan_int(&leader[10..], 2);
    let area_start = scan_int(&leader[12..], 5);
    let size_len = scan_int(&leader[20..], 1);
    let size_pos = scan_int(&leader[21..], 1);
    let size_tag = scan_int(&leader[23..], 1);
    if !valid
        || rec_len < LEADER as i32
        || control_len <= 0
        || area_start < LEADER as i32
        || size_len <= 0
        || size_pos <= 0
        || size_tag <= 0
    {
        return err("not a valid ISO 8211 header");
    }
    let rec_len = rec_len as usize;
    if bytes.len() < rec_len {
        return err("header record is short");
    }
    let ddr = &bytes[..rec_len];
    let (size_len, size_pos, size_tag) = (size_len as usize, size_pos as usize, size_tag as usize);
    let entry_w = size_len + size_pos + size_tag;
    let area_start = area_start as usize;
    let mut module = Module::default();
    let mut i = LEADER;
    while i + entry_w <= rec_len {
        if ddr[i] == FT {
            break;
        }
        let tag = String::from_utf8_lossy(&ddr[i..i + size_tag]).into_owned();
        let flen = scan_int(&ddr[i + size_tag..], size_len);
        let fpos = scan_int(&ddr[i + size_tag + size_len..], size_pos);
        if fpos < 0
            || flen < 2
            || (rec_len as i64 - (area_start as i64 + fpos as i64)) < flen as i64
        {
            return err("header record invalid");
        }
        let start = area_start + fpos as usize;
        let area = &ddr[start..start + flen as usize];
        // A definition GDAL can't initialise is dropped; a record using it
        // then fails, as in GDAL.
        if let Ok(d) = FieldDefn::parse(&tag, control_len as usize, area) {
            module.defns.push(Arc::new(d));
        }
        i += entry_w;
    }
    // S57Reader::Open: FSPT is always treated as repeating.
    for d in module.defns.iter_mut() {
        if d.tag == "FSPT" && !d.repeating {
            Arc::make_mut(d).repeating = true;
        }
    }
    let mut records = Vec::new();
    let mut pos = rec_len;
    while let Some((rec, next)) = read_record(&module, bytes, pos)? {
        records.push(rec);
        pos = next;
    }
    Ok(File { module, records })
}

/// `DDFRecord::ReadHeader` at `pos`: `None` at a clean end of file.
fn read_record(
    module: &Module,
    bytes: &[u8],
    pos: usize,
) -> Result<Option<(Record, usize)>, Iso8211Error> {
    if pos >= bytes.len() {
        return Ok(None);
    }
    if bytes[pos] == b'^' {
        return Ok(None);
    }
    if bytes.len() - pos < LEADER {
        return err("leader is short");
    }
    let leader = &bytes[pos..pos + LEADER];
    let rec_len = scan_int(leader, 5);
    let area_start = scan_int(&leader[12..], 5);
    let size_len = leader[20].wrapping_sub(b'0') as usize;
    let size_pos = leader[21].wrapping_sub(b'0') as usize;
    let size_tag = leader[23].wrapping_sub(b'0') as usize;
    if !(1..=9).contains(&size_len) || !(1..=9).contains(&size_pos) || !(1..=9).contains(&size_tag)
    {
        return err("record leader appears to be corrupt");
    }
    if leader[6] == b'R' {
        return err("records reusing the leader (R) are not supported");
    }
    if ((rec_len <= 24 || rec_len > 100_000_000) && rec_len != 0)
        || !(24..=100_000).contains(&area_start)
    {
        return err("data record appears to be corrupt");
    }
    let entry_w = size_len + size_pos + size_tag;
    let field_offset = area_start as usize - LEADER;
    let body_start = pos + LEADER;
    let (data, next): (Vec<u8>, usize) = if rec_len != 0 {
        let mut end = pos + rec_len as usize;
        if end > bytes.len() {
            return err("data record is short");
        }
        // Read on until a field terminator ends the record.
        while end > body_start
            && bytes[end - 1] != FT
            && (end - body_start < 2 || bytes[end - 2] != FT)
        {
            if end >= bytes.len() {
                return err("data record is short");
            }
            end += 1;
        }
        (bytes[body_start..end].to_vec(), end)
    } else {
        // ISO 8211 Annex C.1.5.1: length 0, directory sizes say it all.
        let mut p = body_start;
        let mut dir = Vec::new();
        loop {
            if p + entry_w > bytes.len() {
                return err("data record is short");
            }
            let e = &bytes[p..p + entry_w];
            if e[0] == FT {
                dir.push(FT);
                p += 1;
                break;
            }
            dir.extend_from_slice(e);
            p += entry_w;
        }
        let n = (dir.len() - 1) / entry_w;
        let mut data = dir;
        for k in 0..n {
            let off = k * entry_w + size_tag;
            let flen = scan_int(&data[off..], size_len);
            if flen < 0 || p + flen as usize > bytes.len() {
                return err("data record is short");
            }
            data.extend_from_slice(&bytes[p..p + flen as usize]);
            p += flen as usize;
        }
        (data, p)
    };
    if field_offset >= data.len() {
        return err("field area beyond record");
    }
    let mut count = 0;
    let mut i = 0;
    while i + entry_w <= data.len() {
        if data[i] == FT {
            break;
        }
        count += 1;
        i += entry_w;
    }
    let mut fields = Vec::with_capacity(count);
    let (mut last_pos, mut last_len) = (0i64, 0i64);
    for k in 0..count {
        let e = k * entry_w;
        let tag = std::str::from_utf8(&data[e..e + size_tag]).unwrap_or("");
        let flen = scan_int(&data[e + size_tag..], size_len) as i64;
        let fpos = scan_int(&data[e + size_tag + size_len..], size_pos) as i64;
        let Some(defn) = module.find(tag) else {
            return err(format!("undefined field `{tag}` in data record"));
        };
        if flen < 0 || fpos < 0 {
            return err(format!("bad directory entry for `{tag}`"));
        }
        let start = field_offset as i64 + fpos;
        if start < 0 || data.len() as i64 - start < flen {
            return err(format!("not enough bytes for field `{tag}`"));
        }
        if fpos < last_pos + last_len {
            return err(format!("field `{tag}` overlaps the previous one"));
        }
        fields.push(Field {
            defn: defn.clone(),
            data: data[start as usize..(start + flen) as usize].to_vec(),
        });
        last_pos = fpos;
        last_len = flen;
    }
    Ok(Some((Record { fields }, next)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn expand_formats() {
        assert_eq!(expand_format(b"(A,2b24)").unwrap(), b"A,b24,b24");
        assert_eq!(
            expand_format(b"(b11,2(b12,A))").unwrap(),
            b"b11,b12,A,b12,A"
        );
        assert_eq!(expand_format(b"(A(3),I(5),R)").unwrap(), b"A(3),I(5),R");
    }

    #[test]
    fn c_semantics() {
        assert_eq!(atoi(b"  42xyz"), 42);
        assert_eq!(atoi(b"-7"), -7);
        assert_eq!(atoi(b""), 0);
        assert_eq!(strtod(b"12.5"), (12.5, true));
        assert_eq!(strtod(b"1,5"), (1.0, false));
        assert_eq!(strtod(b"abc"), (0.0, false));
        assert_eq!(strtod(b"3e2"), (300.0, true));
    }

    fn sf(f: &str) -> SubfieldDefn {
        let mut s = SubfieldDefn::new("X");
        s.set_format(f).unwrap();
        s
    }

    #[test]
    fn binary_ints() {
        assert_eq!(sf("b24").extract_int(&(-5i32).to_le_bytes()).0, -5);
        assert_eq!(sf("b14").extract_int(&u32::MAX.to_le_bytes()).0, -1);
        assert_eq!(sf("b12").extract_int(&[0x34, 0x12]).0, 0x1234);
        assert_eq!(sf("b11").extract_int(&[200]).0, 200);
        assert_eq!(sf("B(40)").width(), 5);
    }

    #[test]
    fn variable_and_wide_lengths() {
        let a = sf("A");
        assert_eq!(a.data_length(b"abc\x1fdef\x1e"), (3, 4));
        // whole field ends (FT, 0): double-byte scan stops at (UT, 0), and
        // a following FT is consumed too (GDAL's "suck up" hack)
        let wide = b"a\x00b\x00\x1f\x00\x1e\x00";
        assert_eq!(a.data_length(wide), (5, 7));
    }

    fn attf_defn() -> Arc<FieldDefn> {
        let mut atl = SubfieldDefn::new("ATTL");
        atl.set_format("b12").unwrap();
        let atv = SubfieldDefn::new("ATVL");
        Arc::new(FieldDefn {
            tag: "ATTF".into(),
            repeating: true,
            subfields: vec![atl, atv],
            fixed_width: 0,
        })
    }

    #[test]
    fn repeat_count_and_splice() {
        let d = attf_defn();
        let mut rec = Record::default();
        rec.fields.push(Field {
            defn: d.clone(),
            data: b"\x01\x00ab\x1f\x02\x00c\x1f\x1e".to_vec(),
        });
        let f = &rec.fields[0];
        assert_eq!(f.repeat_count(), 2);
        assert_eq!(f.int("ATTL", 1), Some(2));
        assert_eq!(f.bytes("ATVL", 1), Some(&b"c"[..]));
        assert_eq!(f.instance_range(1), Some((5, 4)));
        // replace instance 0, delete instance 1, append one
        assert!(rec.set_field_raw(0, 0, b"\x01\x00zz\x1f"));
        assert!(rec.set_field_raw(0, 1, b""));
        assert!(rec.set_field_raw(0, 1, b"\x05\x00q\x1f"));
        assert_eq!(rec.fields[0].data, b"\x01\x00zz\x1f\x05\x00q\x1f\x1e");
    }
}
