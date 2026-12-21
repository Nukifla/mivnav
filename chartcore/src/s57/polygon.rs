// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only
//
// Ported from GDAL v3.10.3 (MIT): OGRBuildPolygonFromEdges
// (ogr/ograssemblepolygon.cpp, Frank Warmerdam) and the fast path of
// OGRGeometryFactory::organizePolygons (ogr/ogrgeometryfactory.cpp) with
// OGRLinearRing::isPointInRing / isPointOnRingBoundary (ogrlinearring.cpp).
// GDAL's MIT copyright and permission notice: see LICENSE-GDAL in this directory.

//! S-57 area assembly: chain the edges of an area feature into rings, then
//! decide which rings are holes of which — exactly as GDAL's S-57 driver
//! does, so ring order, start vertex and orientation match the GDAL path.

use std::collections::{BTreeSet, HashMap};

pub type Pt = (f64, f64);

/// A polygon as rings: `rings[0]` exterior, the rest holes.
pub type Poly = Vec<Vec<Pt>>;

fn key(p: Pt) -> (u64, u64) {
    // coordinates are int / COMF, never -0.0, so bit equality == float equality
    (p.0.to_bits(), p.1.to_bits())
}

/// `OGRBuildPolygonFromEdges(lines, bBestEffort=TRUE, bAutoClose=FALSE,
/// tolerance=0)` followed by `organizePolygons`. Returns the polygons of the
/// resulting Polygon / MultiPolygon; an empty input gives GDAL's
/// `POLYGON EMPTY`, i.e. one polygon with no rings.
pub fn build_polygon_from_edges(edges: Vec<Vec<Pt>>) -> Vec<Poly> {
    let edges: Vec<Vec<Pt>> = edges.into_iter().filter(|e| e.len() >= 2).collect();
    // Endpoint index so "first unused edge (in list order) whose start or end
    // equals the ring's loose end" is a set lookup instead of a list scan.
    let mut by_point: HashMap<(u64, u64), BTreeSet<usize>> = HashMap::new();
    for (i, e) in edges.iter().enumerate() {
        by_point.entry(key(e[0])).or_default().insert(i);
        by_point
            .entry(key(*e.last().unwrap()))
            .or_default()
            .insert(i);
    }
    let mut remaining: BTreeSet<usize> = (0..edges.len()).collect();
    let remove = |i: usize,
                  by_point: &mut HashMap<(u64, u64), BTreeSet<usize>>,
                  remaining: &mut BTreeSet<usize>| {
        remaining.remove(&i);
        for p in [edges[i][0], *edges[i].last().unwrap()] {
            if let Some(s) = by_point.get_mut(&key(p)) {
                s.remove(&i);
            }
        }
    };
    let mut rings: Vec<Vec<Pt>> = Vec::new();
    while let Some(&first) = remaining.iter().next() {
        remove(first, &mut by_point, &mut remaining);
        let mut ring: Vec<Pt> = Vec::new();
        add_edge(&mut ring, &edges[first], false);
        loop {
            let end = *ring.last().unwrap();
            if ring[0] == end || remaining.is_empty() {
                break;
            }
            let best = by_point
                .get(&key(end))
                .and_then(|s| s.iter().next().copied());
            let Some(i) = best else { break };
            // GDAL checks the edge's start, then its end; a match on the end
            // (also when both match) reverses it.
            let reverse = *edges[i].last().unwrap() == end;
            add_edge(&mut ring, &edges[i], reverse);
            remove(i, &mut by_point, &mut remaining);
        }
        rings.push(ring);
    }
    organize(rings)
}

/// `AddEdgeToRing` with tolerance 0.
fn add_edge(ring: &mut Vec<Pt>, line: &[Pt], reverse: bool) {
    let n = line.len();
    let mut pts: Box<dyn Iterator<Item = &Pt>> = if reverse {
        Box::new(line.iter().rev())
    } else {
        Box::new(line.iter())
    };
    if let Some(last) = ring.last().copied() {
        let first = if reverse { line[n - 1] } else { line[0] };
        if first == last {
            pts.next();
        }
    }
    ring.extend(pts);
}

/// `OGRSimpleCurve::get_LinearArea` for a linear ring (no closure check).
fn area(r: &[Pt]) -> f64 {
    let n = r.len();
    if n < 2 {
        return 0.0;
    }
    let mut sum = r[0].0 * (r[1].1 - r[n - 1].1);
    for i in 1..n - 1 {
        sum += r[i].0 * (r[i + 1].1 - r[i - 1].1);
    }
    sum += r[n - 1].0 * (r[0].1 - r[n - 2].1);
    0.5 * sum.abs()
}

#[derive(Clone, Copy)]
struct Env {
    minx: f64,
    miny: f64,
    maxx: f64,
    maxy: f64,
}

impl Env {
    fn of(r: &[Pt]) -> Env {
        let mut e = Env {
            minx: f64::INFINITY,
            miny: f64::INFINITY,
            maxx: f64::NEG_INFINITY,
            maxy: f64::NEG_INFINITY,
        };
        for p in r {
            e.minx = e.minx.min(p.0);
            e.miny = e.miny.min(p.1);
            e.maxx = e.maxx.max(p.0);
            e.maxy = e.maxy.max(p.1);
        }
        e
    }

    fn contains(&self, o: &Env) -> bool {
        self.minx <= o.minx && self.miny <= o.miny && self.maxx >= o.maxx && self.maxy >= o.maxy
    }
}

/// `OGRLinearRing::isPointInRing(p, bTestEnvelope=FALSE)`.
fn point_in_ring(r: &[Pt], p: Pt) -> bool {
    if r.len() < 4 {
        return false;
    }
    let mut crossings = 0;
    let (mut px, mut py) = (r[0].0 - p.0, r[0].1 - p.1);
    for q in &r[1..] {
        let x1 = q.0 - p.0;
        let y1 = q.1 - p.1;
        let (x2, y2) = (px, py);
        if (y1 > 0.0 && y2 <= 0.0) || (y2 > 0.0 && y1 <= 0.0) {
            let ix = (x1 * y2 - x2 * y1) / (y2 - y1);
            if 0.0 < ix {
                crossings += 1;
            }
        }
        px = x1;
        py = y1;
    }
    crossings % 2 == 1
}

/// `OGRLinearRing::isPointOnRingBoundary(p, bTestEnvelope=FALSE)`.
fn point_on_boundary(r: &[Pt], p: Pt) -> bool {
    if r.len() < 4 {
        return false;
    }
    let (mut px, mut py) = (p.0 - r[0].0, p.1 - r[0].1);
    for i in 1..r.len() {
        let dx1 = p.0 - r[i].0;
        let dy1 = p.1 - r[i].1;
        let (dx2, dy2) = (px, py);
        if dx1 * dy2 - dx2 * dy1 == 0.0 && !(dx1 == dx2 && dy1 == dy2) {
            let sx = r[i].0 - r[i - 1].0;
            let sy = r[i].1 - r[i - 1].1;
            let cross = dx2 * sx + dy2 * sy;
            if cross >= 0.0 && cross <= sx * sx + sy * sy {
                return true;
            }
        }
        px = dx1;
        py = dy1;
    }
    false
}

/// Is ring `i` inside ring `j` (fast-path test of organizePolygons)?
fn inside(ri: &[Pt], rj: &[Pt]) -> bool {
    let start = ri[0];
    if !point_on_boundary(rj, start) {
        return point_in_ring(rj, start);
    }
    let n = ri.len();
    let mut prev = start;
    let mut k = 1;
    while k < n {
        let p = ri[k];
        if p == prev {
            k += 1;
            continue;
        }
        if point_on_boundary(rj, p) {
        } else if point_in_ring(rj, p) {
            return true;
        } else {
            return false;
        }
        prev = p;
        k += 1;
    }
    if n > 2 {
        // every vertex on j's boundary: probe segment midpoints
        let mut prev = ri[0];
        for &p in &ri[1..] {
            if p == prev {
                continue;
            }
            let mid = ((p.0 + prev.0) / 2.0, (p.1 + prev.1) / 2.0);
            if point_on_boundary(rj, mid) {
            } else {
                return point_in_ring(rj, mid);
            }
            prev = p;
        }
    }
    false
}

/// `OGRGeometryFactory::organizePolygons`, METHOD_NORMAL fast path.
fn organize(rings: Vec<Vec<Pt>>) -> Vec<Poly> {
    match rings.len() {
        0 => return vec![Vec::new()],
        1 => return vec![rings],
        _ => {}
    }
    struct Ex {
        idx: usize,
        env: Env,
        area: f64,
        top: bool,
        enclosing: Option<usize>,
    }
    let mixed_up = rings.iter().any(|r| r.len() < 4);
    let mut ex: Vec<Ex> = rings
        .iter()
        .enumerate()
        .map(|(i, r)| Ex {
            idx: i,
            env: Env::of(r),
            area: if r.len() >= 4 { area(r) } else { 0.0 },
            top: false,
            enclosing: None,
        })
        .collect();
    if !mixed_up {
        // std::sort by descending area; stable here (ties are rare and GDAL's
        // order among them is unspecified anyway)
        ex.sort_by(|a, b| {
            b.area
                .partial_cmp(&a.area)
                .unwrap_or(std::cmp::Ordering::Equal)
        });
    }
    ex[0].top = true;
    if mixed_up {
        for e in ex.iter_mut() {
            e.top = true;
        }
    } else {
        for i in 1..ex.len() {
            let mut placed = false;
            for j in (0..i).rev() {
                if !ex[j].env.contains(&ex[i].env) {
                    continue;
                }
                if inside(&rings[ex[i].idx], &rings[ex[j].idx]) {
                    if ex[j].top {
                        ex[i].top = false;
                        ex[i].enclosing = Some(ex[j].idx);
                    } else {
                        ex[i].top = true;
                    }
                    placed = true;
                    break;
                }
            }
            if !placed {
                ex[i].top = true;
            }
        }
    }
    ex.sort_by_key(|e| e.idx);
    let mut rings: Vec<Option<Vec<Pt>>> = rings.into_iter().map(Some).collect();
    let mut polys: HashMap<usize, Poly> = HashMap::new();
    let mut order = Vec::new();
    for e in &ex {
        if e.top {
            order.push(e.idx);
            polys.insert(e.idx, vec![rings[e.idx].take().unwrap()]);
        }
    }
    for e in &ex {
        if !e.top {
            let hole = rings[e.idx].take().unwrap();
            polys.get_mut(&e.enclosing.unwrap()).unwrap().push(hole);
        }
    }
    order
        .into_iter()
        .map(|i| polys.remove(&i).unwrap())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sq(x0: f64, y0: f64, s: f64) -> Vec<Pt> {
        vec![
            (x0, y0),
            (x0 + s, y0),
            (x0 + s, y0 + s),
            (x0, y0 + s),
            (x0, y0),
        ]
    }

    #[test]
    fn chains_edges_reversing_as_needed() {
        let edges = vec![
            vec![(0.0, 0.0), (1.0, 0.0)],
            vec![(1.0, 1.0), (1.0, 0.0)], // reversed
            vec![(1.0, 1.0), (0.0, 1.0), (0.0, 0.0)],
        ];
        let p = build_polygon_from_edges(edges);
        assert_eq!(p.len(), 1);
        assert_eq!(
            p[0],
            vec![sq(0.0, 0.0, 1.0)[..4]
                .iter()
                .copied()
                .chain([(0.0, 0.0)])
                .collect::<Vec<_>>()]
        );
    }

    #[test]
    fn hole_and_island() {
        let edges = vec![sq(2.0, 2.0, 1.0), sq(0.0, 0.0, 10.0), sq(20.0, 20.0, 1.0)];
        let p = build_polygon_from_edges(edges);
        // initial order of top-level rings: the big square (index 1), then
        // the far island (index 2); the small square became a hole
        assert_eq!(p.len(), 2);
        assert_eq!(p[0], vec![sq(0.0, 0.0, 10.0), sq(2.0, 2.0, 1.0)]);
        assert_eq!(p[1], vec![sq(20.0, 20.0, 1.0)]);
    }

    #[test]
    fn empty_is_polygon_empty() {
        assert_eq!(
            build_polygon_from_edges(vec![]),
            vec![Vec::<Vec<Pt>>::new()]
        );
    }
}
