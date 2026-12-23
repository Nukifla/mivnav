// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! The rough way by sea from one square to another, to know which squares a
//! trip needs before any is opened. A straight line will not do: from Aarhus
//! to Bergen it crosses Jutland, and the way round is far from it.
//!
//! Each square notes which places on its edge are joined by water inside it
//! ([`sides`]); [`way`] searches over those.

use std::cmp::Reverse;
use std::collections::{BinaryHeap, HashMap};

use super::squares::{corners, square_of, Square, SIDE};
use super::{Mesh, FLAG_CHARTED, NONE, P};
use crate::coords::worldy_to_lat;

/// Water at least so deep, decimetres: any yacht's, and that of the open sea,
/// where no bridge or bar is in the way that this does not know about.
pub const LEVELS: [i16; 2] = [20, 100];

/// Places a side is told apart in.
const PLACES: i32 = 16;
const PLACE: i32 = SIDE / PLACES;

/// Places on a square's edge joined by water: a bit each, `PLACES` for the
/// west, east, north and south side, from the north or west end.
pub type Joined = u64;

/// For each of [`LEVELS`], the waters of a square that reach its edge.
pub fn sides(mesh: &Mesh) -> Vec<(u8, Joined)> {
    let mut out = vec![];
    for (level, least) in (0u8..).zip(LEVELS) {
        let wet = |t: u32| {
            let t = &mesh.tris[t as usize];
            t.lo >= least && t.flags & FLAG_CHARTED != 0
        };
        let mut seen = vec![false; mesh.tris.len()];
        for first in 0..mesh.tris.len() as u32 {
            if seen[first as usize] || !wet(first) {
                continue;
            }
            seen[first as usize] = true;
            let (mut todo, mut joined) = (vec![first], 0);
            while let Some(t) = todo.pop() {
                for (i, n) in mesh.tris[t as usize].n.into_iter().enumerate() {
                    if n == NONE {
                        joined |= places(mesh, t, i);
                    } else if !seen[n as usize] && wet(n) {
                        seen[n as usize] = true;
                        todo.push(n);
                    }
                }
            }
            if joined != 0 && !out.contains(&(level, joined)) {
                out.push((level, joined));
            }
        }
    }
    out
}

/// The places side `i` of a triangle lies at, if it is on the square's edge.
fn places(mesh: &Mesh, t: u32, i: usize) -> Joined {
    let v = mesh.tris[t as usize].v;
    let [a, b, c] = [0, 1, 2].map(|k| mesh.verts[v[(i + k) % 3] as usize]);
    let Some(k) = (0..2).find(|k| a[*k] == b[*k] && a[*k].rem_euclid(SIDE) == 0) else {
        return 0;
    };
    let side = 2 * k as i32 + i32::from(c[k] < a[k]);
    let (lo, hi) = (a[1 - k].min(b[1 - k]), a[1 - k].max(b[1 - k]));
    let from = lo.rem_euclid(SIDE);
    let last = (from + (hi - lo) - 1).min(SIDE - 1) / PLACE;
    (from / PLACE..=last).fold(0, |m, p| m | 1 << (side * PLACES + p))
}

/// The middle of a place.
fn spot(s: Square, bit: i32) -> P {
    let [lo, hi] = corners(s);
    let (side, along) = (bit / PLACES, (bit % PLACES) * PLACE + PLACE / 2);
    let p = match side {
        0 => [lo[0], lo[1] + along],
        1 => [hi[0], lo[1] + along],
        2 => [lo[0] + along, lo[1]],
        _ => [lo[0] + along, hi[1]],
    };
    p.map(f64::from)
}

fn bits(joined: Joined) -> impl Iterator<Item = i32> {
    (0..64).filter(move |b| joined >> b & 1 == 1)
}

/// The squares the shortest way by water of a level passes, ends included;
/// `weight` says how many times longer than it is a square is to count.
/// Which water in its square an end lies at is not looked at, nor how deep it
/// is there: a harbour may be shallower.
pub fn way(
    map: &HashMap<Square, Vec<(u8, Joined)>>,
    level: u8,
    weight: impl Fn(Square) -> f64,
    from: P,
    to: P,
) -> Option<Vec<Square>> {
    let [first, last] = [from, to].map(|p| square_of(p.map(|v| v as i32)));
    if !map.contains_key(&first) || !map.contains_key(&last) {
        return None;
    }
    if first == last {
        return Some(vec![first]);
    }
    let waters = |s: Square| {
        let any = s == first || s == last;
        let all = map.get(&s).into_iter().flatten();
        all.filter(move |w| w.0 == level || any).map(|w| w.1)
    };
    // World units stretch towards the poles.
    let far = |s: Square, a: P, b: P| {
        let lat = worldy_to_lat(corners(s)[0][1] + SIDE / 2);
        ((a[0] - b[0]).hypot(a[1] - b[1]) * lat.to_radians().cos() * weight(s)) as u64
    };
    // Leaving a square at a place; how far it was, and from where.
    type At = (Square, i32);
    let mut best: HashMap<At, (u64, Option<At>)> = HashMap::new();
    let mut heap = BinaryHeap::new();
    for bit in bits(waters(first).fold(0, |m, w| m | w)) {
        let d = far(first, from, spot(first, bit));
        best.insert((first, bit), (d, None));
        heap.push(Reverse((d, first, bit)));
    }
    let mut end: Option<(u64, At)> = None;
    while let Some(Reverse((d, s, bit))) = heap.pop() {
        if end.is_some_and(|e| e.0 <= d) {
            break;
        }
        if best[&(s, bit)].0 < d {
            continue;
        }
        let side = bit / PLACES;
        let mut next = s;
        next[(side / 2) as usize] += if side % 2 == 0 { -1 } else { 1 };
        let (enter, here) = ((side ^ 1) * PLACES + bit % PLACES, spot(s, bit));
        let on = waters(next)
            .filter(|w| w >> enter & 1 == 1)
            .fold(0, |m, w| m | w);
        if on != 0 && next == last {
            let d = d + far(next, here, to);
            if end.is_none_or(|e| d < e.0) {
                end = Some((d, (s, bit)));
            }
            continue;
        }
        for out in bits(on).filter(|b| *b != enter) {
            let d = d + far(next, here, spot(next, out));
            let known = best.entry((next, out)).or_insert((u64::MAX, None));
            if d < known.0 {
                *known = (d, Some((s, bit)));
                heap.push(Reverse((d, next, out)));
            }
        }
    }
    let mut squares = vec![last];
    let mut at = end.map(|e| e.1);
    at?;
    while let Some(a) = at {
        squares.push(a.0);
        at = best[&a].1;
    }
    squares.reverse();
    Some(squares)
}
