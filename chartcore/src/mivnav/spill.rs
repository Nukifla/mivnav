// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! Sealed, self-deleting scratch files for the bounded-memory build
//! ([`super::bounded`]).
//!
//! The bounded build keeps per-cell columns on disk instead of in RAM.
//! Those columns are chart-derived data, and the o-charts licence forbids
//! chart-derived data unencrypted on any medium
//! (`docs/ocharts-licence-compliance-plan.md` R9) — so a spill is written
//! through the same [`super::sealed`] container the published artifact
//! uses, under a **per-spill random key** that only ever lives in this
//! process's memory. Nothing else could open it even if the file
//! survived; it does not survive anyway:
//!
//! - the file is unlinked right after it is created, so it has no name
//!   for its whole life and the kernel frees it when the descriptor
//!   closes — on success, on error, on panic, and on `SIGKILL`/OOM alike;
//! - if the unlink fails (an odd filesystem), [`SpillWriter`] /
//!   [`SpillReader`] remove the path on drop instead.
//!
//! Append-only while writing ([`SpillWriter::append`] hands back the
//! plaintext offset), random reads afterwards ([`SpillReader`], via
//! [`SealedFile`]'s pread + decrypt). Reads use
//! [`SealedFile::read_range`], which decrypts straight into the result
//! without filling the block cache, so the reader's own resident memory is
//! just its (small) cache.

use std::fs::{File, OpenOptions};
use std::io::{self, BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use super::format::FormatError;
use super::sealed::{ArtifactKey, SealedFile, SealedWriter};

/// Decrypted blocks a [`SpillReader`] caches — reads go through
/// [`SealedFile::read_range`], which bypasses the cache for blocks it does
/// not already hold, so only the open-time first/last blocks ever land.
const SPILL_CACHE_BYTES: usize = 2 * super::sealed::BLOCK_SIZE;

static SPILL_SEQ: AtomicU64 = AtomicU64::new(0);

fn fresh_key() -> io::Result<ArtifactKey> {
    let mut key = [0u8; 32];
    getrandom::fill(&mut key)
        .map_err(|e| io::Error::other(format!("no system randomness: {e}")))?;
    Ok(key)
}

/// Removes the path on drop when the early unlink did not happen.
struct PathGuard(Option<PathBuf>);

impl Drop for PathGuard {
    fn drop(&mut self) {
        if let Some(p) = self.0.take() {
            let _ = std::fs::remove_file(p);
        }
    }
}

/// An append-only sealed scratch file under construction.
pub(crate) struct SpillWriter {
    w: SealedWriter<BufWriter<File>>,
    key: ArtifactKey,
    len: u64,
    guard: PathGuard,
}

impl SpillWriter {
    /// A new spill in `dir` (the published artifact's own directory, so it
    /// lands on the same disk the artifact does — never `/tmp`, which may
    /// be RAM-backed).
    pub(crate) fn create(dir: &Path, tag: &str) -> io::Result<SpillWriter> {
        let path = dir.join(format!(
            ".mivnav-spill-{tag}-{}-{}",
            std::process::id(),
            SPILL_SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create_new(true)
            .open(&path)?;
        let guard = PathGuard(if std::fs::remove_file(&path).is_ok() {
            None
        } else {
            Some(path)
        });
        let key = fresh_key()?;
        let w = SealedWriter::new(BufWriter::with_capacity(1 << 20, file), &key)?;
        Ok(SpillWriter {
            w,
            key,
            len: 0,
            guard,
        })
    }

    /// Append `bytes`; their plaintext offset.
    pub(crate) fn append(&mut self, bytes: &[u8]) -> io::Result<u64> {
        let at = self.len;
        self.w.write_all(bytes)?;
        self.len += bytes.len() as u64;
        Ok(at)
    }

    /// Seal the tail and reopen the spill for reading.
    pub(crate) fn finish(mut self) -> io::Result<SpillReader> {
        if self.len == 0 {
            // A sealed container cannot be empty; one padding byte keeps
            // an empty region's spill openable (nothing ever reads it).
            self.w.write_all(&[0])?;
        }
        let file = self
            .w
            .finish()?
            .into_inner()
            .map_err(io::IntoInnerError::into_error)?;
        let sealed = SealedFile::open(file, &self.key, SPILL_CACHE_BYTES)
            .map_err(|e| io::Error::other(format!("reopening a build spill: {e}")))?;
        Ok(SpillReader {
            sealed,
            _guard: self.guard,
        })
    }
}

/// A finished spill, read back at random offsets. `Sync`: the build reads
/// it from rayon workers.
pub(crate) struct SpillReader {
    sealed: SealedFile,
    _guard: PathGuard,
}

impl SpillReader {
    /// `len` plaintext bytes at `offset`.
    pub(crate) fn read(&self, offset: u64, len: usize) -> io::Result<Vec<u8>> {
        self.sealed.read_range(offset, len).map_err(|e| match e {
            FormatError::Io(e) => e,
            other => io::Error::other(other.to_string()),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dir(tag: &str) -> PathBuf {
        let d =
            std::env::temp_dir().join(format!("mivnav-spill-test-{tag}-{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn a_spill_round_trips_and_leaves_nothing_behind() {
        let d = dir("rt");
        let mut w = SpillWriter::create(&d, "t").unwrap();
        let a: Vec<u8> = (0..200_000u32).map(|i| (i % 251) as u8).collect();
        let b = vec![7u8; 70_000];
        let oa = w.append(&a).unwrap();
        let ob = w.append(&b).unwrap();
        assert_eq!((oa, ob), (0, a.len() as u64));
        // Unlinked at creation: the directory holds no spill file while
        // it is being written, let alone after.
        let names: Vec<_> = std::fs::read_dir(&d).unwrap().collect();
        assert!(names.is_empty(), "spill left a name behind: {names:?}");
        let r = w.finish().unwrap();
        assert_eq!(r.read(oa, a.len()).unwrap(), a);
        assert_eq!(r.read(ob, b.len()).unwrap(), b);
        assert_eq!(r.read(oa + 65_530, 20).unwrap(), a[65_530..65_550]);
        drop(r);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn an_empty_spill_still_finishes() {
        let d = dir("empty");
        let w = SpillWriter::create(&d, "empty").unwrap();
        assert!(w.finish().is_ok());
        let _ = std::fs::remove_dir_all(&d);
    }
}
