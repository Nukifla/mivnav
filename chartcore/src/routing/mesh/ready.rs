// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! What a boat's first route would wait for, kept on disk square by square:
//! the marks, the patches and the network ([`Layer`], [`Net`]) of one boat,
//! strict and relaxed. A trip puts those of its squares together again.
//!
//! That works because patches never reach over a line between squares, and
//! because what a square's part of the network looks like depends on nothing
//! farther off than the squares round it. So a square is only kept when all of
//! those were open as well, and a file tells which they were. Its triangles
//! have the same numbers in every trip: [`super::squares::fit`].
//!
//! It tells where this boat can go, so it is chart data in yet another
//! shape and gets the mesh's own protection: the same container, sealed
//! with the same key ([`crate::mivnav::sealed`]), decrypted into memory
//! only.
//!
//! It is a cache. It says what it was made from (which mesh files, which
//! boat and settings, which code); unless all of that is the same now, or
//! when anything in it does not add up, it is worked out again.

use std::collections::HashMap;
use std::fmt::Write as _;
use std::io::{self, Write};
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock};

use rayon::prelude::*;

use super::layer::{Fence, Layer, LayerParams, Zone};
use super::net::{Links, Net, Pair};
use super::squares::{corners, square_of, Square};
use super::{Mesh, NONE, P};
use crate::mivnav::format::{
    write_artifact_atomically_sealed, ArtifactReader, ArtifactVersions, ChartSetIdentity,
    SectionKind,
};
use crate::mivnav::ArtifactKey;

/// Unlike a mesh's own, so neither file is ever taken for the other.
const VERSIONS: ArtifactVersions = ArtifactVersions {
    schema_version: 10_102,
    derivation_version: 0,
    authority_version: 0,
    band_ladder_version: 0,
    resolution_policy_version: 0,
};

/// Changes whenever the code does that makes a layer or its network, so
/// nobody has to remember to bump a version.
static CODE: LazyLock<u64> = LazyLock::new(|| {
    let sources = [
        include_str!("mod.rs"),
        include_str!("layer.rs"),
        include_str!("net.rs"),
        include_str!("ready.rs"),
        include_str!("search.rs"),
        include_str!("sparse.rs"),
        include_str!("squares.rs"),
    ];
    digest(&sources.concat())
});

/// FNV-1a.
fn digest(text: &str) -> u64 {
    text.bytes().fold(0xcbf2_9ce4_8422_2325, |h, b| {
        (h ^ u64::from(b)).wrapping_mul(0x0100_0000_01b3)
    })
}

/// The squares round one, itself in the middle.
const ROUND: [Square; 9] = [
    [-1, -1],
    [0, -1],
    [1, -1],
    [-1, 0],
    [0, 0],
    [1, 0],
    [-1, 1],
    [0, 1],
    [1, 1],
];

fn beside(s: Square, by: Square) -> Square {
    [s[0] + by[0], s[1] + by[1]]
}

/// The file of another square, in the directory of this one's.
pub(super) fn square_file(near: &Path, s: Square) -> PathBuf {
    near.with_file_name(format!("map-{}_{}.square.mivnav", s[0], s[1]))
}

/// A square as it is on disk now, and where its boat's water is kept.
#[derive(Clone)]
pub(super) struct Place {
    pub(super) square: Square,
    /// Its own file.
    path: PathBuf,
    /// Tells these very files, its own and those round it, from any others.
    told: String,
    /// The squares round it that are there.
    pub(super) round: Vec<Square>,
}

impl Place {
    pub(super) fn new(path: &Path, square: Square) -> Option<Place> {
        let mut told = format!("{:016x}", *CODE);
        let mut round = vec![];
        for by in ROUND {
            let s = beside(square, by);
            let own = by == [0, 0];
            let file = if own {
                path.to_path_buf()
            } else {
                square_file(path, s)
            };
            match std::fs::metadata(&file) {
                Ok(m) => {
                    let (len, at, nsec) = (m.len(), m.mtime(), m.mtime_nsec());
                    let _ = write!(told, " {}_{} {len} {at}.{nsec:09}", s[0], s[1]);
                    if !own {
                        round.push(s);
                    }
                }
                Err(_) if own => return None,
                Err(_) => told.push_str(" -"),
            }
        }
        Some(Place {
            square,
            path: path.to_path_buf(),
            told,
            round,
        })
    }

    /// In a directory of its own: it comes and goes while the map stays.
    fn file(&self) -> PathBuf {
        let [x, y] = self.square;
        self.path
            .with_file_name("ready")
            .join(format!("map-{x}_{y}.ready.mivnav"))
    }

    fn chart_set(&self) -> ChartSetIdentity {
        let [x, y] = self.square;
        ChartSetIdentity::new(&format!("ready {x} {y}"), 0)
    }

    /// Its file, if that was made with the squares there now.
    fn open(&self, key: Option<&ArtifactKey>) -> Option<ArtifactReader<'static>> {
        let file = ArtifactReader::open(&self.file(), key).ok()?;
        if file.staleness(self.chart_set(), &VERSIONS).is_some() {
            return None;
        }
        let told = file.find_section(SectionKind::ReadyPlace).ok()??;
        (*told == *self.told.as_bytes()).then_some(file)
    }

    /// The vertices the squares beside it have on its outline, if kept.
    pub(super) fn edge(&self, key: Option<&ArtifactKey>) -> Option<Vec<[i32; 2]>> {
        let file = self.open(key)?;
        let bytes = file.find_section(SectionKind::ReadyEdge).ok()??;
        let mut b = &bytes[..];
        let edge = take_all(&mut b)?;
        b.is_empty().then_some(edge)
    }

    /// Is this boat's water on it kept?
    pub(super) fn is_ready(&self, params: &LayerParams, key: Option<&ArtifactKey>) -> bool {
        self.open(key).is_some_and(|f| is_for(&f, params))
    }
}

/// `{:?}` of a float is exact.
fn boat(params: &LayerParams) -> String {
    let params = LayerParams {
        relaxed: false,
        ..*params
    };
    format!("{params:?}")
}

fn is_for(file: &ArtifactReader<'_>, params: &LayerParams) -> bool {
    let from = file.find_section(SectionKind::ReadyFrom);
    from.is_ok_and(|f| f.is_some_and(|f| *f == *boat(params).as_bytes()))
}

/// The squares of an opened mesh.
pub(super) struct Places {
    pub(super) key: Option<ArtifactKey>,
    /// In the order their triangles come in,
    pub(super) all: Vec<Place>,
    /// `starts[i]..starts[i + 1]` being those of `all[i]`.
    pub(super) starts: Vec<u32>,
    /// What [`Place::edge`] says of each.
    pub(super) edges: Vec<Vec<[i32; 2]>>,
}

impl Places {
    fn by_square(&self) -> HashMap<Square, usize> {
        self.all.iter().map(|p| p.square).zip(0..).collect()
    }

    fn key(&self) -> Option<&ArtifactKey> {
        self.key.as_ref()
    }

    /// The layer, network and all, if every square's part of it is there and
    /// still right.
    pub(super) fn load(&self, mesh: &Arc<Mesh>, params: &LayerParams) -> Option<Layer> {
        let read = |(i, place): (usize, &Place)| {
            let file = place.open(self.key())?;
            if !is_for(&file, params) {
                return None;
            }
            let entry = file
                .sections()
                .filter(|s| s.kind == SectionKind::ReadyLayer)
                .nth(usize::from(params.relaxed))?;
            let tris = self.starts[i + 1] - self.starts[i];
            Part::decode(&file.section_bytes(entry).ok()?, tris)
        };
        let all = self.all.par_iter().enumerate();
        let parts = all.map(read).collect::<Option<_>>()?;
        self.put_together(parts, mesh, params)
    }

    fn put_together(
        &self,
        parts: Vec<Part>,
        mesh: &Arc<Mesh>,
        params: &LayerParams,
    ) -> Option<Layer> {
        let by_square = self.by_square();
        let mut patches = vec![0u32];
        for p in &parts {
            patches.push(patches[patches.len() - 1] + p.anchors.len() as u32);
        }
        let n = patches[parts.len()] as usize;
        let mut patch_of = vec![NONE; mesh.tris.len()];
        let mut rest = &mut patch_of[..];
        let mut slots = vec![];
        for (part, w) in parts.iter().zip(self.starts.windows(2)) {
            let (slot, after) = rest.split_at_mut((w[1] - w[0]) as usize);
            slots.push((slot, part));
            rest = after;
        }
        slots.into_par_iter().zip(&patches).for_each(|(s, base)| {
            let (slot, part) = s;
            for (p, w) in (*base..).zip(part.first.windows(2)) {
                for t in &part.tris[w[0] as usize..w[1] as usize] {
                    slot[*t as usize] = p;
                }
            }
        });
        let (mut first, mut tris) = (Vec::with_capacity(n + 1), vec![]);
        let (mut anchors, mut pairs) = (Vec::with_capacity(n), vec![]);
        let (mut zones, mut fences) = (vec![], vec![]);
        first.push(0);
        for (i, part) in parts.into_iter().enumerate() {
            let (start, base, len) = (self.starts[i], patches[i], tris.len() as u32);
            let square = self.all[i].square;
            first.extend(part.first[1..].iter().map(|f| f + len));
            tris.extend(part.tris.iter().map(|t| t + start));
            pairs.extend(part.own.iter().map(|(p, q, c)| (p + base, q + base, *c)));
            for (p, way, tri, cost) in part.over {
                let Some(&j) = by_square.get(&beside(square, ROUND[way as usize])) else {
                    continue;
                };
                let there = self.starts[j] + tri;
                if there >= self.starts[j + 1] || patch_of[there as usize] == NONE {
                    return None;
                }
                let (a, b) = (part.anchors[p as usize].0, middle(mesh, there));
                let past = passed(square, ROUND[way as usize], a, b);
                if past.is_none_or(|s| by_square.contains_key(&s)) {
                    pairs.push((p + base, patch_of[there as usize], cost));
                }
            }
            anchors.extend(part.anchors.iter().map(|(at, t)| (*at, t + start)));
            zones.extend(part.zones);
            fences.extend(part.fences);
        }
        let layer = Layer::kept(mesh.clone(), *params, &patch_of, zones, fences)?;
        let links = Links::new(n, pairs);

        let net = Net::kept(&layer, patch_of, first, tris, anchors, links);
        layer.with_net(net)
    }

    /// Keep these, strict and relaxed for one boat: those of the squares
    /// `wanted` that have all squares round them open too. How many that were.
    pub(super) fn save(
        &self,
        layers: &[Arc<Layer>; 2],
        wanted: impl Fn(Square) -> bool + Sync,
    ) -> io::Result<usize> {
        let by_square = self.by_square();
        let whole = |p: &Place| p.round.iter().all(|s| by_square.contains_key(s));
        let all = self.all.par_iter().enumerate();
        all.filter(|(_, p)| wanted(p.square) && whole(p))
            .map(|(i, place)| {
                let cut = |l: &Arc<Layer>| Part::cut(l, self, i);
                let [Some(a), Some(b)] = [&layers[0], &layers[1]].map(cut) else {
                    return Ok(0);
                };
                self.write(place, &self.edges[i], &boat(&layers[0].params), [&a, &b])?;
                Ok(1)
            })
            .sum()
    }

    fn write(
        &self,
        place: &Place,
        edge: &[[i32; 2]],
        boat: &str,
        parts: [&Part; 2],
    ) -> io::Result<()> {
        let (path, id) = (place.file(), place.chart_set());
        path.parent().map_or(Ok(()), std::fs::create_dir_all)?;
        write_artifact_atomically_sealed(&path, id, VERSIONS, self.key(), |w| {
            w.write_section(SectionKind::ReadyPlace, place.told.as_bytes())?;
            w.write_section_with(SectionKind::ReadyEdge, |mut w| {
                put_all(&mut w, edge.iter().copied())
            })?;
            w.write_section(SectionKind::ReadyFrom, boat.as_bytes())?;
            parts.iter().try_for_each(|p| {
                w.write_section_with(SectionKind::ReadyLayer, |mut w| p.encode(&mut w))
            })
        })
    }
}

fn middle(mesh: &Mesh, t: u32) -> P {
    let v = mesh.corners(t);
    [0, 1].map(|k| (v[0][k] + v[1][k] + v[2][k]) / 3.0)
}

/// The square a straight leg to the one across a corner passes on its way.
fn passed(square: Square, by: Square, a: P, b: P) -> Option<Square> {
    if by[0] == 0 || by[1] == 0 {
        return None;
    }
    let [lo, hi] = corners(square);
    let corner = [0, 1].map(|k| f64::from(if by[k] > 0 { hi[k] } else { lo[k] }));
    let y = a[1] + (b[1] - a[1]) * (corner[0] - a[0]) / (b[0] - a[0]);
    let still_beside = (y < corner[1]) == (by[1] > 0);
    Some(if still_beside {
        beside(square, [by[0], 0])
    } else {
        beside(square, [0, by[1]])
    })
}

/// One square's part of a layer and its network. Patches and triangles are
/// numbered within the square.
struct Part {
    zones: Vec<Zone>,
    fences: Vec<Fence>,
    first: Vec<u32>,
    tris: Vec<u32>,
    anchors: Vec<(P, u32)>,
    /// Links that stay in it, each once.
    own: Vec<Pair>,
    /// Links into squares round it that come after it, so that every link is
    /// in one file only: from which patch, which of [`ROUND`], to the patch of
    /// which triangle there, the price.
    over: Vec<(u32, u32, u32, f32)>,
}

impl Part {
    /// `None` when a patch reaches out of the square.
    fn cut(layer: &Layer, places: &Places, i: usize) -> Option<Part> {
        let net = layer.net();
        let (start, end) = (places.starts[i], places.starts[i + 1]);
        let square = places.all[i].square;
        let here = &net.patch_of[start as usize..end as usize];
        let open = || here.iter().copied().filter(|p| *p != NONE);
        // An empty square has no patches.
        let low = open().min().unwrap_or(0);
        let high = open().max().map_or(0, |p| p + 1).max(low);
        let (from, to) = (net.first[low as usize], net.first[high as usize]);
        let tris = &net.tris[from as usize..to as usize];
        if tris.len() != open().count() || !tris.iter().all(|t| (start..end).contains(t)) {
            return None;
        }
        let (mut own, mut over) = (vec![], vec![]);
        for p in low..high {
            for l in net.links_of(p) {
                if (low..high).contains(&l.to) {
                    if l.to > p {
                        own.push((p - low, l.to - low, l.cost));
                    }
                    continue;
                }
                let tri = net.anchors[l.to as usize].1;
                let j = places.starts.partition_point(|s| *s <= tri) - 1;
                let there = places.all[j].square;
                let way = ROUND.iter().position(|by| beside(square, *by) == there);
                if let Some(way) = way.filter(|_| there > square) {
                    over.push((p - low, way as u32, tri - places.starts[j], l.cost));
                }
            }
        }
        let mine = |p: P| square_of(p.map(|v| v as i32)) == square;
        Some(Part {
            zones: layer.zones.iter().filter(|z| mine(z.at)).cloned().collect(),
            fences: layer.fences.iter().filter(|f| mine(f.a)).cloned().collect(),
            first: net.first[low as usize..=high as usize]
                .iter()
                .map(|f| f - from)
                .collect(),
            tris: tris.iter().map(|t| t - start).collect(),
            anchors: net.anchors[low as usize..high as usize]
                .iter()
                .map(|(at, t)| (*at, t - start))
                .collect(),
            own,
            over,
        })
    }

    fn encode(&self, w: &mut dyn Write) -> io::Result<()> {
        put_all(w, self.zones.iter().map(Zone::numbers))?;
        put_all(w, self.fences.iter().map(Fence::numbers))?;
        put_all(w, self.first.iter().copied())?;
        put_all(w, self.tris.iter().copied())?;
        put_all(w, self.anchors.iter().copied())?;
        put_all(w, self.own.iter().map(|(p, q, c)| ([*p, *q], *c)))?;
        put_all(w, self.over.iter().map(|(p, s, t, c)| ([*p, *s, *t], *c)))
    }

    /// `None` when it does not fit a square of `size` triangles and itself.
    fn decode(mut b: &[u8], size: u32) -> Option<Part> {
        let b = &mut b;
        let zones = take_all(b)?.into_iter().map(Zone::from_numbers).collect();
        let fences = take_all(b)?.into_iter().map(Fence::from_numbers).collect();
        let first: Vec<u32> = take_all(b)?;
        let tris: Vec<u32> = take_all(b)?;
        let anchors: Vec<(P, u32)> = take_all(b)?;
        let own: Vec<([u32; 2], f32)> = take_all(b)?;
        let over: Vec<([u32; 3], f32)> = take_all(b)?;
        let n = anchors.len() as u32;
        let sound = b.is_empty()
            && first.len() == anchors.len() + 1
            && first[0] == 0
            && first[anchors.len()] as usize == tris.len()
            && first.windows(2).all(|w| w[0] <= w[1])
            && tris.iter().all(|t| *t < size)
            && anchors.iter().all(|a| a.1 < size)
            && own.iter().all(|(l, _)| l[0] < n && l[1] < n)
            && over
                .iter()
                .all(|(l, _)| l[0] < n && (l[1] as usize) < ROUND.len());
        sound.then(|| Part {
            zones,
            fences,
            first,
            tris,
            anchors,
            own: own.into_iter().map(|([p, q], c)| (p, q, c)).collect(),
            over: over
                .into_iter()
                .map(|([p, s, t], c)| (p, s, t, c))
                .collect(),
        })
    }
}

/// A fixed number of bytes, little-endian.
trait Item: Copy {
    const SIZE: usize;
    fn put(self, out: &mut Vec<u8>);
    fn get(b: &[u8]) -> Self;
}

macro_rules! number {
    ($($t:ty)*) => {$(
        impl Item for $t {
            const SIZE: usize = size_of::<$t>();
            fn put(self, out: &mut Vec<u8>) {
                out.extend_from_slice(&self.to_le_bytes());
            }
            fn get(b: &[u8]) -> Self {
                let mut a = [0; size_of::<$t>()];
                a.copy_from_slice(b);
                <$t>::from_le_bytes(a)
            }
        }
    )*};
}
number!(u32 i32 f32 f64);

impl<T: Item, const N: usize> Item for [T; N] {
    const SIZE: usize = N * T::SIZE;
    fn put(self, out: &mut Vec<u8>) {
        self.into_iter().for_each(|x| x.put(out));
    }
    fn get(b: &[u8]) -> Self {
        std::array::from_fn(|i| T::get(&b[i * T::SIZE..(i + 1) * T::SIZE]))
    }
}

impl<A: Item, B: Item> Item for (A, B) {
    const SIZE: usize = A::SIZE + B::SIZE;
    fn put(self, out: &mut Vec<u8>) {
        self.0.put(out);
        self.1.put(out);
    }
    fn get(b: &[u8]) -> Self {
        (A::get(&b[..A::SIZE]), B::get(&b[A::SIZE..]))
    }
}

/// How many, then each.
fn put_all<T: Item>(w: &mut dyn Write, items: impl ExactSizeIterator<Item = T>) -> io::Result<()> {
    const PIECE: usize = 1 << 16;
    let mut buf = Vec::with_capacity(PIECE + T::SIZE);
    w.write_all(&(items.len() as u64).to_le_bytes())?;
    for x in items {
        x.put(&mut buf);
        if buf.len() >= PIECE {
            w.write_all(&buf)?;
            buf.clear();
        }
    }
    w.write_all(&buf)
}

/// Takes what [`put_all`] wrote off the front.
fn take_all<T: Item>(b: &mut &[u8]) -> Option<Vec<T>> {
    let (n, rest) = b.split_first_chunk::<8>()?;
    let len = usize::try_from(u64::from_le_bytes(*n)).ok()?;
    let (items, rest) = rest.split_at_checked(len.checked_mul(T::SIZE)?)?;
    *b = rest;
    Some(items.chunks_exact(T::SIZE).map(T::get).collect())
}
