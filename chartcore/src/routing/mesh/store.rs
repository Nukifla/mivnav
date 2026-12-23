// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! The mesh on disk and in memory: a file per square ([`super::squares`]),
//! opened several at once as one mesh, and one per chart set with its charts
//! ([`super::cells`]).
//!
//! Each of them IS a `.mivnav` container ([`crate::mivnav::format`]) with
//! sections of its own and its own versions, so everything that
//! container guarantees holds here too: sealed with the same machine key
//! ([`crate::mivnav::sealed`]), no plaintext byte on disk, published by an
//! atomic rename, refused when built from other charts or by another
//! version. A mesh holds licensed depths just as a `.mivnav` does; it is
//! decrypted into memory only.
//!
//! The opened mesh and the last boats' [`Layer`]s stay cached until
//! [`clear_cache`]; the last boat's are kept on disk too ([`super::ready`]).

use std::io::{self, Write};
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering::Relaxed;
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};

use rayon::prelude::*;

use super::cells::{self, ChartCells};
use super::harbour::{self, Piece};
use super::layer::{Layer, LayerParams};
use super::passage::{self, Joined};
use super::ready::ReadyFile;
use super::{Mark, Mesh, Tri, NONE, P};
use crate::mivnav::format::{
    write_artifact_atomically_sealed, ArtifactReader, ArtifactVersions, ChartSetIdentity,
    FormatError, SectionKind,
};
use crate::mivnav::ArtifactKey;

/// What this build writes and accepts. `schema_version` starts far from the
/// `.mivnav`'s own, so neither file is ever taken for the other. Bump
/// `schema_version` for a layout change, `derivation_version` when the same
/// charts give another mesh ([`super::extract`], [`super::build`]).
pub const MESH_VERSIONS: ArtifactVersions = ArtifactVersions {
    schema_version: 10_004,
    derivation_version: 6,
    authority_version: 1,
    band_ladder_version: 0,
    resolution_policy_version: 0,
};

const VERT_BYTES: usize = 8;
const TRI_BYTES: usize = 32;
const MARK_BYTES: usize = 12;

/// Pieces round an end kept, a few MB each.
const MAX_PIECES: usize = 4;

/// Layers kept: strict and relaxed for one boat.
const MAX_LAYERS: usize = 2;

/// Publish `mesh` at `path`, sealed when `key` is given.
pub fn write_mesh(
    path: &Path,
    chart_set: ChartSetIdentity,
    key: Option<&ArtifactKey>,
    mesh: &Mesh,
) -> io::Result<()> {
    write_artifact_atomically_sealed(path, chart_set, MESH_VERSIONS, key, |w| {
        w.write_section_with(SectionKind::MeshVertices, |w| {
            chunked(w, &mesh.verts, |v, out| {
                out.extend_from_slice(&v[0].to_le_bytes());
                out.extend_from_slice(&v[1].to_le_bytes());
            })
        })?;
        w.write_section_with(SectionKind::MeshTriangles, |w| {
            chunked(w, &mesh.tris, |t, out| {
                for x in t.v.iter().chain(&t.n) {
                    out.extend_from_slice(&x.to_le_bytes());
                }
                for x in [t.lo, t.hi, t.air] {
                    out.extend_from_slice(&x.to_le_bytes());
                }
                out.extend_from_slice(&t.flags.to_le_bytes());
            })
        })?;
        w.write_section_with(SectionKind::MeshMarks, |w| {
            chunked(w, &mesh.marks, |(p, m), out| {
                for x in [p[0], p[1], *m as i32] {
                    out.extend_from_slice(&x.to_le_bytes());
                }
            })
        })?;
        w.write_section_with(SectionKind::MeshSides, |w| {
            chunked(w, &passage::sides(mesh), |(level, joined), out| {
                out.push(*level);
                out.extend_from_slice(&joined.to_le_bytes());
            })
        })
    })
}

/// Publish the charts of a set as [`ChartCells`] reads them: the name of each
/// and [`cells::encode`]'s bytes.
pub fn write_charts(
    path: &Path,
    chart_set: ChartSetIdentity,
    key: Option<&ArtifactKey>,
    charts: &[(String, Vec<u8>)],
) -> io::Result<()> {
    write_artifact_atomically_sealed(path, chart_set, MESH_VERSIONS, key, |w| {
        w.write_section(SectionKind::MeshCellIndex, &cells::index(charts))?;
        w.write_section_with(SectionKind::MeshCells, |w| {
            charts.iter().try_for_each(|(_, bytes)| w.write_all(bytes))
        })
    })
}

fn chunked<T>(w: &mut dyn Write, items: &[T], encode: impl Fn(&T, &mut Vec<u8>)) -> io::Result<()> {
    let mut buf = Vec::with_capacity(1 << 16);
    for chunk in items.chunks(1024) {
        buf.clear();
        chunk.iter().for_each(|x| encode(x, &mut buf));
        w.write_all(&buf)?;
    }
    Ok(())
}

/// Read a mesh out of an opened container. Every index is checked, so a
/// file that authenticates but is damaged fails here, not in a search.
pub fn read_mesh(r: &ArtifactReader<'_>) -> Result<Mesh, FormatError> {
    let bad = |what: &str| {
        FormatError::Io(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("mesh file: {what}"),
        ))
    };
    let section = |kind: SectionKind, size: usize| {
        let bytes = r
            .find_section(kind)?
            .ok_or_else(|| bad("missing section"))?;
        if bytes.len() % size != 0 {
            return Err(bad("section of an odd size"));
        }
        Ok(bytes)
    };
    let int = |c: &[u8], i: usize| i32::from_le_bytes([c[i], c[i + 1], c[i + 2], c[i + 3]]);
    let short = |c: &[u8], i: usize| i16::from_le_bytes([c[i], c[i + 1]]);

    let verts: Vec<[i32; 2]> = section(SectionKind::MeshVertices, VERT_BYTES)?
        .par_chunks_exact(VERT_BYTES)
        .map(|c| [int(c, 0), int(c, 4)])
        .collect();
    let tris: Vec<Tri> = section(SectionKind::MeshTriangles, TRI_BYTES)?
        .par_chunks_exact(TRI_BYTES)
        .map(|c| Tri {
            v: [0, 4, 8].map(|i| int(c, i) as u32),
            n: [12, 16, 20].map(|i| int(c, i) as u32),
            lo: short(c, 24),
            hi: short(c, 26),
            air: short(c, 28),
            flags: short(c, 30) as u16,
        })
        .collect();
    let sound = tris.par_iter().all(|t| {
        t.v.iter().all(|v| (*v as usize) < verts.len())
            && t.n.iter().all(|n| *n == NONE || (*n as usize) < tris.len())
    });
    if !sound || tris.is_empty() {
        return Err(bad("triangles point outside it"));
    }
    let marks = section(SectionKind::MeshMarks, MARK_BYTES)?
        .chunks_exact(MARK_BYTES)
        .map(|c| Some(([int(c, 0), int(c, 4)], Mark::from_code(int(c, 8))?)))
        .collect::<Option<Vec<_>>>()
        .ok_or_else(|| bad("unknown mark"))?;
    Ok(Mesh { verts, tris, marks })
}

/// So many triangles in a row share a box in [`OpenMesh::boxes`]: they lie
/// close together ([`Mesh::sort_by_place`]).
const BOXED: usize = 64;

/// An opened mesh with the layers built from it so far.
pub struct OpenMesh {
    pub mesh: Arc<Mesh>,
    /// The box round every `BOXED` triangles: low corner, high corner. Made
    /// when first asked for.
    boxes: OnceLock<Vec<[i32; 4]>>,
    layers: Mutex<Vec<(LayerParams, Arc<Layer>)>>,
    /// Cut out round the last ends that needed it ([`harbour`]), by square.
    pieces: Mutex<Vec<([i64; 2], Arc<Piece>)>>,
    /// Where to keep prepared ones; `None` for a mesh without a file.
    ready: Option<ReadyFile>,
    /// Prepared, and not on disk yet.
    unsaved: Mutex<Option<[Arc<Layer>; 2]>>,
}

impl OpenMesh {
    pub fn new(mesh: Mesh) -> OpenMesh {
        OpenMesh {
            mesh: Arc::new(mesh),
            boxes: OnceLock::new(),
            layers: Mutex::new(vec![]),
            pieces: Mutex::new(vec![]),
            ready: None,
            unsaved: Mutex::new(None),
        }
    }

    /// The triangle at `q`, whatever it is.
    pub(super) fn find(&self, q: P) -> Option<u32> {
        let n = self.mesh.tris.len();
        let boxes = self.boxes.get_or_init(|| {
            let around = |k: usize| {
                let mut b = [i32::MAX, i32::MAX, i32::MIN, i32::MIN];
                for t in &self.mesh.tris[k * BOXED..((k + 1) * BOXED).min(n)] {
                    for v in t.v {
                        let [x, y] = self.mesh.verts[v as usize];
                        b = [b[0].min(x), b[1].min(y), b[2].max(x), b[3].max(y)];
                    }
                }
                b
            };
            let all = (0..n.div_ceil(BOXED)).into_par_iter();
            all.map(around).collect()
        });
        let [x, y] = q;
        let holds = |b: &[i32; 4]| {
            let b = b.map(f64::from);
            b[0] <= x && x <= b[2] && b[1] <= y && y <= b[3]
        };
        let near = boxes.iter().enumerate().filter(|(_, b)| holds(b));
        near.flat_map(|(k, _)| k * BOXED..((k + 1) * BOXED).min(n))
            .map(|t| t as u32)
            .find(|t| self.mesh.contains(*t, q))
    }

    /// The mesh round `p`, far enough for any approach to it.
    pub(super) fn piece(&self, p: P) -> Arc<Piece> {
        let (square, around) = harbour::square(p);
        let mut pieces = lock(&self.pieces);
        let kept = pieces.iter().position(|(s, _)| *s == square);
        let piece = match kept {
            Some(i) => pieces.remove(i),
            None => (square, Arc::new(Piece::cut(&self.mesh, around))),
        };
        if pieces.len() >= MAX_PIECES {
            pieces.remove(0);
        }
        pieces.push(piece.clone());
        piece.1
    }

    /// Do now what the first route for this boat would wait for.
    pub fn prepare(&self, params: &LayerParams) {
        // Trips from or to a harbour often need the relaxed one.
        let layers = [false, true].map(|relaxed| {
            let layer = self.layer(&LayerParams { relaxed, ..*params });
            layer.net();
            layer
        });
        let on_disk = layers.iter().all(|l| l.on_disk.load(Relaxed));
        *lock(&self.unsaved) = (!on_disk).then_some(layers);
    }

    /// Keep on disk what [`Self::prepare`] had to work out. `false` when
    /// there is nothing new.
    pub(super) fn save_ready(&self) -> io::Result<bool> {
        let Some(layers) = lock(&self.unsaved).take() else {
            return Ok(false);
        };
        let Some(ready) = &self.ready else {
            return Ok(false);
        };
        ready.save(&layers)?;
        layers.iter().for_each(|l| l.on_disk.store(true, Relaxed));
        Ok(true)
    }

    #[cfg(test)]
    pub(super) fn ready(&self, params: &LayerParams) -> bool {
        let layers = lock(&self.layers);
        layers
            .iter()
            .any(|(p, l)| p == params && l.net_if_made().is_some())
    }

    /// The layer for one boat and its preferences, built on first use.
    pub fn layer(&self, params: &LayerParams) -> Arc<Layer> {
        let mut layers = lock(&self.layers);
        if let Some(i) = layers.iter().position(|(p, _)| p == params) {
            let hit = layers.remove(i);
            layers.push(hit);
        } else {
            // Make room first: two old layers and a new one is a peak nobody needs.
            if layers.len() >= MAX_LAYERS {
                layers.remove(0);
            }
            let kept = self.ready.as_ref();
            let layer = kept
                .and_then(|r| r.load(&self.mesh, params))
                .unwrap_or_else(|| Layer::new(self.mesh.clone(), *params));
            layers.push((*params, Arc::new(layer)));
        }
        layers[layers.len() - 1].1.clone()
    }
}

/// One file and the charts it must have been made from.
#[derive(Clone, Debug)]
pub struct Source {
    pub path: PathBuf,
    pub chart_set: ChartSetIdentity,
}

/// Which file, which charts, which key: a rebuild at the same path has
/// another inode and so another cache entry.
#[derive(PartialEq)]
struct CacheKey {
    path: PathBuf,
    inode: (u64, u64),
    chart_set: ChartSetIdentity,
    key: Option<ArtifactKey>,
}

impl CacheKey {
    fn new(from: &Source, key: Option<&ArtifactKey>) -> Result<CacheKey, String> {
        let meta = std::fs::metadata(&from.path).map_err(|e| format!("no routing mesh: {e}"))?;
        Ok(CacheKey {
            path: from.path.clone(),
            inode: (meta.dev(), meta.ino()),
            chart_set: from.chart_set,
            key: key.copied(),
        })
    }

    fn all(from: &[Source], key: Option<&ArtifactKey>) -> Result<Vec<CacheKey>, String> {
        from.iter().map(|s| CacheKey::new(s, key)).collect()
    }
}

/// Sets whose charts stay open.
const MAX_CHARTS: usize = 4;
static CHARTS: Mutex<Vec<(CacheKey, Arc<ChartCells>)>> = Mutex::new(vec![]);
static CACHE: Mutex<Option<(Vec<CacheKey>, Arc<OpenMesh>)>> = Mutex::new(None);

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// The mesh now open if all of these squares are in it: only one is, and
/// routes wait for it when another takes its place.
pub fn opened(
    squares: &[Source],
    key: Option<&ArtifactKey>,
) -> Result<Option<Arc<OpenMesh>>, String> {
    let wanted = CacheKey::all(squares, key)?;
    Ok(held(&lock(&CACHE), &wanted))
}

fn held(
    cache: &Option<(Vec<CacheKey>, Arc<OpenMesh>)>,
    wanted: &[CacheKey],
) -> Option<Arc<OpenMesh>> {
    let (have, mesh) = cache.as_ref()?;
    wanted
        .iter()
        .all(|w| have.contains(w))
        .then(|| mesh.clone())
}

/// Open these squares as one mesh, from the cache when the mesh last opened
/// has them all. `Err` says why one cannot be used.
pub fn open(squares: &[Source], key: Option<&ArtifactKey>) -> Result<Arc<OpenMesh>, String> {
    if squares.is_empty() {
        return Err("no routing mesh here".into());
    }
    let wanted = CacheKey::all(squares, key)?;
    let mut cache = lock(&CACHE);
    if let Some(mesh) = held(&cache, &wanted) {
        return Ok(mesh);
    }
    *cache = None;
    let ready = ReadyFile::new(squares, key);
    let read = |s: &Source| {
        let file = open_file(&s.path, s.chart_set, key)?;
        read_mesh(&file).map_err(|e| e.to_string())
    };
    let mut parts = squares
        .par_iter()
        .map(read)
        .collect::<Result<Vec<_>, String>>()?;
    let mesh = match parts.len() {
        1 => parts.remove(0),
        _ => super::squares::join(parts),
    };
    let mesh = Arc::new(OpenMesh {
        ready,
        ..OpenMesh::new(mesh)
    });
    *cache = Some((wanted, mesh.clone()));
    Ok(mesh)
}

fn open_file(
    path: &Path,
    chart_set: ChartSetIdentity,
    key: Option<&ArtifactKey>,
) -> Result<ArtifactReader<'static>, String> {
    let reader = ArtifactReader::open(path, key).map_err(|e| e.to_string())?;
    match reader.staleness(chart_set, &MESH_VERSIONS) {
        Some(stale) => Err(stale.to_string()),
        None => Ok(reader),
    }
}

/// [`passage::sides`] of a square, without the rest of it.
pub fn read_sides(square: &Source, key: Option<&ArtifactKey>) -> Result<Vec<(u8, Joined)>, String> {
    let file = open_file(&square.path, square.chart_set, key)?;
    let bytes = file
        .find_section(SectionKind::MeshSides)
        .map_err(|e| e.to_string())?
        .ok_or("mesh file: missing section")?;
    let one = |c: &[u8]| {
        let joined = c[1..].try_into().map(Joined::from_le_bytes);
        (c[0], joined.unwrap_or(0))
    };
    Ok(bytes.chunks_exact(9).map(one).collect())
}

/// The charts kept at `path` by [`write_charts`].
pub fn open_charts(
    path: &Path,
    chart_set: ChartSetIdentity,
    key: Option<&ArtifactKey>,
) -> Result<Arc<ChartCells>, String> {
    let source = Source {
        path: path.to_path_buf(),
        chart_set,
    };
    let cache_key = CacheKey::new(&source, key)?;
    let mut cache = lock(&CHARTS);
    if let Some((_, c)) = cache.iter().find(|(k, _)| *k == cache_key) {
        return Ok(c.clone());
    }
    let file = open_file(path, chart_set, key)?;
    let charts = Arc::new(ChartCells::new(file).map_err(|e| e.to_string())?);
    cache.retain(|(k, _)| k.path != cache_key.path);
    if cache.len() >= MAX_CHARTS {
        cache.remove(0);
    }
    cache.push((cache_key, charts.clone()));
    Ok(charts)
}

/// Keep on disk, beside the mesh and protected as it is, what the last
/// [`OpenMesh::prepare`] worked out. `false` when there is nothing new, or
/// that mesh is not open any more.
pub fn save_ready(squares: &[Source], key: Option<&ArtifactKey>) -> Result<bool, String> {
    opened(squares, key)?
        .map_or(Ok(false), |m| m.save_ready())
        .map_err(|e| e.to_string())
}

/// Let go of the opened mesh (its file was replaced, or nobody routes).
/// `true` when there was one.
pub fn clear_cache() -> bool {
    let charts = std::mem::take(&mut *lock(&CHARTS));
    lock(&CACHE).take().is_some() || !charts.is_empty()
}
