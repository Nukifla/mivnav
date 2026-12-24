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
//! [`clear_cache`]. One boat's are kept on disk too, square by square, made
//! ahead by [`make_ready`] ([`super::ready`]).

use std::collections::HashMap;
use std::io::{self, Write};
use std::os::unix::fs::MetadataExt;
use std::panic::resume_unwind;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};

use rayon::prelude::*;

use super::cells::{self, ChartCells};
use super::harbour::{self, Piece};
use super::layer::{Layer, LayerParams};
use super::passage::{self, Joined};
use super::ready::{square_file, Place, Places};
use super::squares::{self, Square};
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

/// A layer, once somebody has asked for it.
type Made = Arc<OnceLock<Arc<Layer>>>;
/// Vertices on lines between squares.
type Edge = Vec<[i32; 2]>;

/// An opened mesh with the layers built from it so far.
pub struct OpenMesh {
    pub mesh: Arc<Mesh>,
    /// The box round every `BOXED` triangles: low corner, high corner. Made
    /// when first asked for.
    boxes: OnceLock<Vec<[i32; 4]>>,
    layers: Mutex<Vec<(LayerParams, Made)>>,
    /// Cut out round the last ends that needed it ([`harbour`]), by square.
    pieces: Mutex<Vec<([i64; 2], Arc<Piece>)>>,
    /// The squares it is made of, for their prepared layers; `None` for a
    /// mesh without files.
    places: Option<Places>,
}

impl OpenMesh {
    pub fn new(mesh: Mesh) -> OpenMesh {
        OpenMesh {
            mesh: Arc::new(mesh),
            boxes: OnceLock::new(),
            layers: Mutex::new(vec![]),
            pieces: Mutex::new(vec![]),
            places: None,
        }
    }

    fn boxes(&self) -> &[[i32; 4]] {
        let n = self.mesh.tris.len();
        self.boxes.get_or_init(|| {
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
        })
    }

    /// The triangle at `q`, whatever it is.
    pub(super) fn find(&self, q: P) -> Option<u32> {
        let n = self.mesh.tris.len();
        let boxes = self.boxes();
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

    /// Do now what the first route for this boat would wait for: strict and
    /// relaxed, for trips from or to a harbour often need the relaxed one.
    pub fn prepare(&self, params: &LayerParams) -> [Arc<Layer>; 2] {
        let make = |relaxed| {
            let layer = self.layer(&LayerParams { relaxed, ..*params });
            layer.net();
            layer
        };
        // Threads, not tasks: one that waits for a layer another makes must
        // not hold up the pool that makes it.
        std::thread::scope(|s| {
            let relaxed = s.spawn(|| make(true));
            let strict = make(false);
            let relaxed = relaxed.join().unwrap_or_else(|p| resume_unwind(p));
            [strict, relaxed]
        })
    }

    /// Is this boat's water on it known already, strict and relaxed?
    pub fn ready(&self, params: &LayerParams) -> bool {
        let layers = lock(&self.layers);
        [false, true].iter().all(|relaxed| {
            let params = LayerParams {
                relaxed: *relaxed,
                ..*params
            };
            layers
                .iter()
                .any(|(p, l)| *p == params && l.get().is_some_and(|l| l.net_if_made().is_some()))
        })
    }

    /// The layer for one boat and its preferences, built on first use.
    pub fn layer(&self, params: &LayerParams) -> Arc<Layer> {
        let layer = {
            let mut layers = lock(&self.layers);
            if let Some(i) = layers.iter().position(|(p, _)| p == params) {
                let hit = layers.remove(i);
                layers.push(hit);
            } else {
                // Make room first: two old layers and a new one is a peak nobody needs.
                if layers.len() >= MAX_LAYERS {
                    layers.remove(0);
                }
                layers.push((*params, Arc::default()));
            }
            layers[layers.len() - 1].1.clone()
        };
        let make = || {
            let kept = self.places.as_ref();
            let layer = kept
                .and_then(|p| p.load(&self.mesh, params))
                .unwrap_or_else(|| Layer::new(self.mesh.clone(), *params));
            Arc::new(layer)
        };
        layer.get_or_init(make).clone()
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

/// Sets whose charts stay open: a file and the last few charts of each.
const MAX_CHARTS: usize = 12;
static CHARTS: Mutex<Vec<(CacheKey, Arc<ChartCells>)>> = Mutex::new(vec![]);
type Held = Option<(Vec<CacheKey>, Arc<OpenMesh>)>;
/// The squares of the last trip.
static CACHE: Mutex<Held> = Mutex::new(None);
/// Those round where the boat is, with its water on them ([`open_home`]):
/// trips within them wait for nothing.
static HOME: Mutex<Held> = Mutex::new(None);

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// The mesh now open that has all of these squares, if one does: routes wait
/// for it when another takes its place.
pub fn opened(
    squares: &[Source],
    key: Option<&ArtifactKey>,
) -> Result<Option<Arc<OpenMesh>>, String> {
    let wanted = CacheKey::all(squares, key)?;
    let home = held(&lock(&HOME), &wanted);
    Ok(home.or_else(|| held(&lock(&CACHE), &wanted)))
}

fn held(cache: &Held, wanted: &[CacheKey]) -> Option<Arc<OpenMesh>> {
    let (have, mesh) = cache.as_ref()?;
    // Hundreds of each: by name first.
    let names: HashMap<&Path, &CacheKey> = have.iter().map(|k| (&*k.path, k)).collect();
    wanted
        .iter()
        .all(|w| names.get(&*w.path) == Some(&w))
        .then(|| mesh.clone())
}

/// Open these squares as one mesh, or take the one that has them all already:
/// the last one, or the one round the boat if it is ready for the boat with
/// these `params`. `Err` says why one cannot be used.
pub fn open(
    squares: &[Source],
    params: Option<&LayerParams>,
    key: Option<&ArtifactKey>,
) -> Result<Arc<OpenMesh>, String> {
    if squares.is_empty() {
        return Err("no routing mesh here".into());
    }
    let wanted = CacheKey::all(squares, key)?;
    if let Some(home) = held(&lock(&HOME), &wanted) {
        if params.is_none_or(|p| home.ready(p)) {
            return Ok(home);
        }
    }
    let mut cache = lock(&CACHE);
    if let Some(mesh) = held(&cache, &wanted) {
        return Ok(mesh);
    }
    *cache = None;
    let mesh = Arc::new(read_squares(squares, key)?);
    *cache = Some((wanted, mesh.clone()));
    Ok(mesh)
}

/// Keep these squares open, with this boat's water on them, until told
/// otherwise. Takes its time: `threads` is all it uses. Routes do not wait for
/// it.
pub fn open_home(
    squares: &[Source],
    params: &LayerParams,
    threads: usize,
    key: Option<&ArtifactKey>,
) -> Result<(), String> {
    let wanted = CacheKey::all(squares, key)?;
    // Never two of them at once.
    close_home();
    let pool = rayon::ThreadPoolBuilder::new()
        .num_threads(threads.max(1))
        .build()
        .map_err(|e| e.to_string())?;
    let mesh = pool.install(|| {
        let mesh = read_squares(squares, key)?;
        for relaxed in [false, true] {
            mesh.layer(&LayerParams { relaxed, ..*params }).net();
        }
        mesh.boxes();
        Ok::<_, String>(mesh)
    })?;
    *lock(&HOME) = Some((wanted, Arc::new(mesh)));
    Ok(())
}

/// `true` when there was one.
pub fn close_home() -> bool {
    lock(&HOME).take().is_some()
}

/// As [`open`], but always from disk.
fn read_squares(squares: &[Source], key: Option<&ArtifactKey>) -> Result<OpenMesh, String> {
    let read = |s: &Source| {
        let file = open_file(&s.path, s.chart_set, key)?;
        let mesh = read_mesh(&file).map_err(|e| e.to_string())?;
        let square = squares::square_in(&mesh).ok_or("mesh file: empty")?;
        let place = Place::new(&s.path, square).ok_or("no routing mesh")?;
        let edge = place.edge(key);
        Ok((mesh, place, edge))
    };
    let parts = squares
        .par_iter()
        .map(read)
        .collect::<Result<Vec<_>, String>>()?;
    let lines: HashMap<Square, Vec<[i32; 2]>> = parts
        .par_iter()
        .map(|(mesh, place, _)| (place.square, squares::on_lines(mesh)))
        .collect();
    let dir = &squares[0].path;
    // Squares beside these that are not open, only for their edges.
    let mut closed: Vec<Square> = parts
        .iter()
        .filter(|(_, _, edge)| edge.is_none())
        .flat_map(|(_, place, _)| place.round.iter().copied())
        .filter(|s| !lines.contains_key(s))
        .collect();
    closed.sort_unstable();
    closed.dedup();
    let closed: HashMap<Square, Vec<[i32; 2]>> = closed
        .into_par_iter()
        .filter_map(|s| Some((s, read_lines(&square_file(dir, s), key)?)))
        .collect();
    let fitted = parts.into_par_iter().map(|(mesh, place, edge)| {
        let edge = edge.unwrap_or_else(|| {
            let round = place.round.iter();
            let all = round.filter_map(|s| lines.get(s).or_else(|| closed.get(s)));
            let mut edge: Vec<[i32; 2]> = all
                .flatten()
                .copied()
                .filter(|p| squares::on_outline(place.square, *p))
                .collect();
            edge.sort_unstable();
            edge.dedup();
            edge
        });
        (squares::fit(mesh, &edge), (place, edge))
    });
    let (fitted, about): (Vec<Mesh>, Vec<(Place, Edge)>) = fitted.unzip();
    let (mesh, starts) = squares::join_fitted(fitted);
    let (all, edges) = about.into_iter().unzip();
    Ok(OpenMesh {
        places: Some(Places {
            key: key.copied(),
            all,
            starts,
            edges,
        }),
        ..OpenMesh::new(mesh)
    })
}

/// The vertices of a square that lie on lines between squares. `None` when
/// this build cannot use the file.
fn read_lines(path: &Path, key: Option<&ArtifactKey>) -> Option<Vec<[i32; 2]>> {
    let file = ArtifactReader::open(path, key).ok()?;
    if !file.header().versions.mismatches(&MESH_VERSIONS).is_empty() {
        return None;
    }
    let bytes = file.find_section(SectionKind::MeshVertices).ok()??;
    let int = |c: &[u8]| c.try_into().map_or(0, i32::from_le_bytes);
    let all = bytes.chunks_exact(VERT_BYTES);
    let all = all.map(|c| [int(&c[..4]), int(&c[4..])]);
    Some(all.filter(|p| squares::on_line(*p)).collect())
}

/// Which of these squares a boat's water is not kept for (any more): their
/// places in the list.
pub fn not_ready(
    squares: &[(Source, Square)],
    params: &LayerParams,
    key: Option<&ArtifactKey>,
) -> Vec<usize> {
    let kept = |(s, square): &(Source, Square)| {
        Place::new(&s.path, *square).is_some_and(|p| p.is_ready(params, key))
    };
    let all = squares.par_iter().enumerate();
    all.filter(|(_, s)| !kept(s)).map(|(i, _)| i).collect()
}

/// Work out a boat's water on the squares `wanted` and keep it on disk, beside
/// them and protected as they are. `squares`: those, and all round them.
/// Leaves the mesh routes use alone. How many are kept now.
pub fn make_ready(
    squares: &[Source],
    wanted: &[Square],
    params: &LayerParams,
    key: Option<&ArtifactKey>,
) -> Result<usize, String> {
    if squares.is_empty() {
        return Ok(0);
    }
    let mesh = read_squares(squares, key)?;
    let layers = mesh.prepare(params);
    let Some(places) = &mesh.places else {
        return Ok(0);
    };
    places
        .save(&layers, |s| wanted.contains(&s))
        .map_err(|e| e.to_string())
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

/// Let go of the last trip's squares, and of the charts unless `charts` are to
/// stay. `true` when there were any.
pub fn clear_cache(charts: bool) -> bool {
    let had = charts && !std::mem::take(&mut *lock(&CHARTS)).is_empty();
    lock(&CACHE).take().is_some() || had
}

/// Is a mesh kept open round the boat?
pub fn has_home() -> bool {
    lock(&HOME).is_some()
}
