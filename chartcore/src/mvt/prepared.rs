// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! One cell's geometry simplified for one zoom, kept while a bulk render
//! walks that zoom. Simplifying was half the cost of a z12 tile, and a cell
//! is cut into many tiles at each zoom.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::OnceLock;

use super::{prepare, prepared_extent, Prepared, Simplifier};
use crate::coords::WorldXy;
use crate::model::{Feature, PointZ};

/// A feature ready to project, and its extent (xmin, xmax, ymin, ymax).
pub(super) type Ready = (Prepared, (i64, i64, i64, i64));

pub(super) fn prepare_feature(zoom: u8, feature: &Feature) -> Option<Ready> {
    let simplifier = Simplifier::for_feature(zoom, feature);
    let prepared = prepare(feature.geometry.as_ref()?, &simplifier)?;
    let extent = prepared_extent(&prepared)?;
    Some((prepared, extent))
}

/// Filled in feature by feature as tiles need them: two threads only ever
/// wait for each other over the very same feature.
pub(super) struct ZoomPrep {
    pub zoom: u8,
    features: Box<[OnceLock<Option<Box<Ready>>>]>,
    bytes: AtomicU64,
}

impl ZoomPrep {
    pub fn new(zoom: u8, features: usize) -> ZoomPrep {
        let slot = std::mem::size_of::<OnceLock<Option<Box<Ready>>>>();
        ZoomPrep {
            zoom,
            features: (0..features).map(|_| OnceLock::new()).collect(),
            bytes: AtomicU64::new((features * slot) as u64),
        }
    }

    pub fn bytes(&self) -> u64 {
        self.bytes.load(Ordering::Relaxed)
    }

    pub fn feature(&self, i: usize, make: impl FnOnce() -> Option<Ready>) -> Option<&Ready> {
        self.features[i]
            .get_or_init(|| {
                let ready = make().map(Box::new);
                if let Some(r) = &ready {
                    self.bytes.fetch_add(ready_bytes(&r.0), Ordering::Relaxed);
                }
                ready
            })
            .as_deref()
    }
}

fn ring_bytes(pts: &[WorldXy]) -> usize {
    // the points, their Vec and the allocator's share
    std::mem::size_of_val(pts) + 40
}

fn ready_bytes(p: &Prepared) -> u64 {
    let heap: usize = match p {
        Prepared::Point(_) => 0,
        Prepared::MultiPoint(pts) => pts.len() * std::mem::size_of::<PointZ>() + 16,
        Prepared::Lines(lines) => lines.iter().map(|l| ring_bytes(l)).sum(),
        Prepared::Areas(polys) => polys
            .iter()
            .map(|p| {
                ring_bytes(&p.outer) + 24 + p.holes.iter().map(|h| ring_bytes(h)).sum::<usize>()
            })
            .sum(),
    };
    (heap + std::mem::size_of::<Ready>() + 16) as u64
}
