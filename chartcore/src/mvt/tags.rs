// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! A cell's feature tags, interned: each distinct key and value once, values
//! already in their MVT wire form, and per feature a run of index pairs.

use std::collections::HashMap;

use super::encode::encode_value;
use super::TagValue;

pub(super) struct CellTags {
    pub keys: Vec<String>,
    pub values: Vec<(TagValue, Vec<u8>)>,
    /// `pairs[starts[i]..starts[i + 1]]` is feature `i`'s (key, value) run.
    pairs: Vec<(u32, u32)>,
    starts: Vec<u32>,
}

impl CellTags {
    /// `features` yields each feature's tags sorted by key, keys unique (what
    /// walking its attribute map gives).
    pub fn new(features: impl Iterator<Item = Vec<(String, TagValue)>>) -> CellTags {
        let mut t = CellTags {
            keys: Vec::new(),
            values: Vec::new(),
            pairs: Vec::new(),
            starts: vec![0],
        };
        let mut key_idx: HashMap<String, u32> = HashMap::new();
        let mut value_idx: HashMap<Vec<u8>, u32> = HashMap::new();
        for tags in features {
            debug_assert!(tags.windows(2).all(|w| w[0].0 < w[1].0));
            for (k, v) in tags {
                let ki = *key_idx.entry(k).or_insert_with_key(|k| {
                    t.keys.push(k.clone());
                    (t.keys.len() - 1) as u32
                });
                let vi = *value_idx.entry(encode_value(&v)).or_insert_with_key(|enc| {
                    t.values.push((v, enc.clone()));
                    (t.values.len() - 1) as u32
                });
                t.pairs.push((ki, vi));
            }
            t.starts.push(t.pairs.len() as u32);
        }
        t.pairs.shrink_to_fit();
        t.keys.shrink_to_fit();
        t.values.shrink_to_fit();
        t
    }

    pub fn pairs(&self, feature: usize) -> &[(u32, u32)] {
        &self.pairs[self.starts[feature] as usize..self.starts[feature + 1] as usize]
    }

    pub fn iter(&self, feature: usize) -> impl Iterator<Item = (&str, &TagValue)> {
        self.pairs(feature)
            .iter()
            .map(|&(k, v)| (self.keys[k as usize].as_str(), &self.values[v as usize].0))
    }

    pub fn get(&self, feature: usize, key: &str) -> Option<&TagValue> {
        self.iter(feature).find(|(k, _)| *k == key).map(|(_, v)| v)
    }

    pub fn int(&self, feature: usize, key: &str) -> Option<i64> {
        match self.get(feature, key) {
            Some(TagValue::Int(i)) => Some(*i),
            _ => None,
        }
    }

    pub fn owned(&self, feature: usize) -> Vec<(String, TagValue)> {
        self.iter(feature)
            .map(|(k, v)| (k.to_string(), v.clone()))
            .collect()
    }
}
