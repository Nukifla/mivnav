// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! Point-in-polygon and box lookups over many polygons: an R-tree of their
//! boxes, and each polygon's edges bucketed by y (a coastline has tens of
//! thousands of edges; a point meets a handful).

use rayon::prelude::*;
use rstar::primitives::{GeomWithData, Rectangle};
use rstar::{RTree, AABB};

/// Closed rings (first point not repeated), even-odd.
pub(crate) type Rings = Vec<Vec<[i32; 2]>>;

pub(crate) struct PolyIndex {
    tree: RTree<GeomWithData<Rectangle<[f64; 2]>, u32>>,
    polys: Vec<Buckets>,
}

struct Buckets {
    y0: f64,
    height: f64,
    /// Edges `[x0, y0, x1, y1]` touching each y band; horizontal ones omitted.
    bands: Vec<Vec<[f64; 4]>>,
}

impl Buckets {
    fn new(rings: &Rings) -> (Buckets, [f64; 4]) {
        let mut bb = [f64::MAX, f64::MAX, f64::MIN, f64::MIN];
        let mut n = 0;
        for c in rings.iter().flatten() {
            n += 1;
            let (x, y) = (c[0] as f64, c[1] as f64);
            bb = [bb[0].min(x), bb[1].min(y), bb[2].max(x), bb[3].max(y)];
        }
        let k = (n / 8).clamp(1, 4096);
        let height = ((bb[3] - bb[1]) / k as f64).max(1e-9);
        let mut bands = vec![vec![]; k];
        let band = |y: f64| (((y - bb[1]) / height) as usize).min(k - 1);
        for (a, b) in edges(rings) {
            if a[1] == b[1] {
                continue;
            }
            for q in &mut bands[band(a[1].min(b[1]))..=band(a[1].max(b[1]))] {
                q.push([a[0], a[1], b[0], b[1]]);
            }
        }
        (
            Buckets {
                y0: bb[1],
                height,
                bands,
            },
            bb,
        )
    }

    fn contains(&self, x: f64, y: f64) -> bool {
        let i = ((y - self.y0) / self.height).max(0.0) as usize;
        let mut inside = false;
        for e in &self.bands[i.min(self.bands.len() - 1)] {
            if (e[1] > y) != (e[3] > y) && x < (e[2] - e[0]) * (y - e[1]) / (e[3] - e[1]) + e[0] {
                inside = !inside;
            }
        }
        inside
    }
}

/// Every edge of every ring.
pub(crate) fn edges(rings: &Rings) -> impl Iterator<Item = ([f64; 2], [f64; 2])> + '_ {
    rings.iter().flat_map(|r| {
        (0..r.len()).map(move |i| (r[i].map(f64::from), r[(i + 1) % r.len()].map(f64::from)))
    })
}

impl PolyIndex {
    pub(crate) fn new<'a>(rings: impl IndexedParallelIterator<Item = &'a Rings>) -> PolyIndex {
        let built: Vec<_> = rings.map(Buckets::new).collect();
        let boxes = built
            .iter()
            .enumerate()
            .filter(|(_, (_, b))| b[0] <= b[2])
            .map(|(i, (_, b))| {
                GeomWithData::new(
                    Rectangle::from_corners([b[0], b[1]], [b[2], b[3]]),
                    i as u32,
                )
            })
            .collect();
        PolyIndex {
            tree: RTree::bulk_load(boxes),
            polys: built.into_iter().map(|x| x.0).collect(),
        }
    }

    /// Call `f` with every polygon containing the point.
    pub(crate) fn at(&self, x: f64, y: f64, mut f: impl FnMut(usize)) {
        for g in self.tree.locate_all_at_point(&[x, y]) {
            if self.polys[g.data as usize].contains(x, y) {
                f(g.data as usize);
            }
        }
    }

    pub(crate) fn any_at(&self, p: [f64; 2]) -> bool {
        self.tree
            .locate_all_at_point(&p)
            .any(|g| self.polys[g.data as usize].contains(p[0], p[1]))
    }

    /// Polygons whose box meets the box `lo..hi`.
    pub(crate) fn in_box(&self, lo: [f64; 2], hi: [f64; 2]) -> impl Iterator<Item = usize> + '_ {
        self.tree
            .locate_in_envelope_intersecting(&AABB::from_corners(lo, hi))
            .map(|g| g.data as usize)
    }
}
