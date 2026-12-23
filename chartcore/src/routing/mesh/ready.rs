// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! What a boat's first route would wait for, kept on disk: the marks, the
//! patches and the network ([`Layer`], [`Net`]) of the last boat a mesh was
//! made ready for, strict and relaxed.
//!
//! It tells where this boat can go, so it is chart data in yet another
//! shape and gets the mesh's own protection: the same container, sealed
//! with the same key ([`crate::mivnav::sealed`]), decrypted into memory
//! only.
//!
//! It is a cache. It says what it was made from (which mesh file, which
//! boat and settings, which code); unless all of that is the same now, or
//! when anything in it does not add up, it is worked out again.

use std::fmt::Write as _;
use std::io::{self, Write};
use std::os::unix::fs::MetadataExt;
use std::path::PathBuf;
use std::sync::{Arc, LazyLock};

use super::layer::{Fence, Layer, LayerParams, Zone};
use super::net::{Link, Links, Net};
use super::store::Source;
use super::{Mesh, NONE, P};
use crate::mivnav::format::{
    write_artifact_atomically_sealed, ArtifactReader, ArtifactVersions, ChartSetIdentity,
    SectionKind,
};
use crate::mivnav::ArtifactKey;

/// Unlike a mesh's own, so neither file is ever taken for the other.
const VERSIONS: ArtifactVersions = ArtifactVersions {
    schema_version: 10_101,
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
    ];
    digest(&sources.concat())
});

/// FNV-1a.
fn digest(text: &str) -> u64 {
    text.bytes().fold(0xcbf2_9ce4_8422_2325, |h, b| {
        (h ^ u64::from(b)).wrapping_mul(0x0100_0000_01b3)
    })
}

/// Where one opened mesh keeps its prepared layers.
pub(super) struct ReadyFile {
    path: PathBuf,
    chart_set: ChartSetIdentity,
    key: Option<ArtifactKey>,
    /// Tells these very files from any others at the same places.
    mesh: String,
}

impl ReadyFile {
    /// Beside the squares, named after which they are.
    pub(super) fn new(squares: &[Source], key: Option<&ArtifactKey>) -> Option<ReadyFile> {
        let (mut names, mut mesh) = (String::new(), String::new());
        for s in squares {
            let meta = std::fs::metadata(&s.path).ok()?;
            let name = s.path.file_name()?.to_str()?;
            let _ = write!(names, "{name} ");
            let (len, at, nsec) = (meta.len(), meta.mtime(), meta.mtime_nsec());
            let _ = write!(mesh, "{name} {len} {at}.{nsec:09} ");
        }
        let id = format!("{:016x}", digest(&names));
        Some(ReadyFile {
            path: squares
                .first()?
                .path
                .with_file_name(format!("map-{id}.ready.mivnav")),
            chart_set: ChartSetIdentity::new(&id, 0),
            key: key.copied(),
            mesh,
        })
    }

    /// Everything a kept layer depends on. `{:?}` of a float is exact.
    fn made_from(&self, params: &LayerParams) -> String {
        let params = LayerParams {
            relaxed: false,
            ..*params
        };
        let mut s = String::new();
        let _ = write!(s, "{} {:016x} {params:?}", self.mesh, *CODE);
        s
    }

    /// The layer, network and all, if it is there and still right.
    pub(super) fn load(&self, mesh: &Arc<Mesh>, params: &LayerParams) -> Option<Layer> {
        let file = ArtifactReader::open(&self.path, self.key.as_ref()).ok()?;
        if file.staleness(self.chart_set, &VERSIONS).is_some() {
            return None;
        }
        let from = file.find_section(SectionKind::ReadyFrom).ok()??;
        if *from != *self.made_from(params).as_bytes() {
            return None;
        }
        let entry = file
            .sections()
            .filter(|s| s.kind == SectionKind::ReadyLayer)
            .nth(usize::from(params.relaxed))?;
        decode(&file.section_bytes(entry).ok()?, mesh, params)
    }

    /// Replace what is kept by these, strict and relaxed for one boat.
    pub(super) fn save(&self, layers: &[Arc<Layer>; 2]) -> io::Result<()> {
        let from = self.made_from(&layers[0].params);
        let key = self.key.as_ref();
        write_artifact_atomically_sealed(&self.path, self.chart_set, VERSIONS, key, |w| {
            w.write_section(SectionKind::ReadyFrom, from.as_bytes())?;
            layers.iter().try_for_each(|l| {
                w.write_section_with(SectionKind::ReadyLayer, |mut w| encode(l, &mut w))
            })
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
number!(u32 f32 f64);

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

fn encode(layer: &Layer, w: &mut dyn Write) -> io::Result<()> {
    let net = layer.net();
    put_all(w, layer.zones.iter().map(Zone::numbers))?;
    put_all(w, layer.fences.iter().map(Fence::numbers))?;
    put_all(w, net.first.iter().copied())?;
    put_all(w, net.tris.iter().copied())?;
    put_all(w, net.anchors.iter().copied())?;
    put_all(w, net.links.from.iter().copied())?;
    put_all(w, net.links.all.iter().map(|l| (l.to, l.cost)))
}

/// `None` when it does not fit the mesh and itself in every way.
fn decode(mut b: &[u8], mesh: &Arc<Mesh>, params: &LayerParams) -> Option<Layer> {
    let b = &mut b;
    let zones = take_all(b)?.into_iter().map(Zone::from_numbers).collect();
    let fences = take_all(b)?.into_iter().map(Fence::from_numbers).collect();
    let first: Vec<u32> = take_all(b)?;
    let tris: Vec<u32> = take_all(b)?;
    let anchors: Vec<(P, u32)> = take_all(b)?;
    let from: Vec<u32> = take_all(b)?;
    let all: Vec<(u32, f32)> = take_all(b)?;
    let (n, size) = (anchors.len(), mesh.tris.len());

    /// Does `at` cut `len` things into `n` lists?
    fn cuts(at: &[u32], n: usize, len: usize) -> bool {
        at.len() == n + 1
            && at[0] == 0
            && at[n] as usize == len
            && at.windows(2).all(|w| w[0] <= w[1])
    }
    let sound = b.is_empty()
        && cuts(&first, n, tris.len())
        && cuts(&from, n, all.len())
        && tris.iter().all(|t| (*t as usize) < size)
        && anchors.iter().all(|a| (a.1 as usize) < size)
        && all.iter().all(|l| (l.0 as usize) < n);
    if !sound {
        return None;
    }

    let mut patch_of = vec![NONE; size];
    for (p, w) in first.windows(2).enumerate() {
        for &t in &tris[w[0] as usize..w[1] as usize] {
            patch_of[t as usize] = p as u32;
        }
    }
    let layer = Layer::kept(mesh.clone(), *params, &patch_of, zones, fences)?;
    let all = all
        .into_iter()
        .map(|(to, cost)| Link { to, cost })
        .collect();
    let net = Net::kept(&layer, patch_of, first, tris, anchors, Links { from, all });
    layer.with_net(net)
}
