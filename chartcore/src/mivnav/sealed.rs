// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! The sealed (encrypted at rest) `.mivnav` container.
//!
//! A `.mivnav` holds the routing-relevant content of a chart set — every
//! depth, hazard and coverage cell of it — so for an o-charts set it is
//! licensed chart data in another shape, and it gets the same posture as
//! the backend's disk tile cache (`backend/mivnav/features/ocharts/
//! disk_tiles.py`, "Encrypted at rest, bound to the machine"): sealed
//! with a key derived from the machine's o-charts fingerprint, so a copy
//! of the card is unreadable anywhere else. Key derivation stays in
//! Python (`licence.py`'s HKDF over `machine_identity`, with its own
//! salt); this module only takes the 32-byte key.
//!
//! # Why blocks, not one sealed blob
//!
//! The tile cache seals each file whole. An artifact cannot be: the
//! national DK one is ~4.9 GB on a Pi with 8 GB of RAM, and a route query
//! reads a few KB of it at random offsets of ~2 GB columns
//! ([`super::OpenArtifact::depth_min_at`]). So the plaintext is cut into
//! fixed [`BLOCK_SIZE`] blocks, each sealed on its own, and the reader
//! decrypts only the blocks a query touches, into a bounded LRU
//! ([`DEFAULT_CACHE_BYTES`]) — resident memory is constant, not
//! proportional to the file. The ciphertext is read with `pread`, so the
//! file's pages stay reclaimable page cache, as they were with the mmap.
//!
//! # Layout
//!
//! ```text
//! offset              size      contents
//! 0                   64        container header, plaintext:
//!                                 0  8  magic b"MIVNAVS1"
//!                                 8  4  container version (1)
//!                                12  4  block size (65536)
//!                                16  8  plaintext length
//!                                24 16  per-file random nonce seed
//!                                40 24  reserved, zero
//! 64 + i*(B+16)       n_i + 16  block i: ciphertext (n_i = B, or less
//!                               for the last block) + Poly1305 tag
//! ```
//!
//! The plaintext is the ordinary `MIVNAV01` file byte for byte
//! ([`super::format`]), so everything above this layer — sections,
//! versions, staleness — is unchanged, and no `ArtifactVersions` field
//! moves: this is a different *container*, with its own magic.
//!
//! # Cipher, nonces, and what each block is bound to
//!
//! XChaCha20-Poly1305, nonce = `seed (16) ‖ block index (u64 LE)`. The
//! XChaCha construction derives a per-file subkey from the key and the
//! seed (HChaCha20), then runs plain ChaCha20-Poly1305 with the block
//! index as the nonce — a per-file subkey plus a counter nonce, so no
//! (key, nonce) pair repeats: the seed is fresh random per file and each
//! block of a file is sealed exactly once (block 0 is held back and
//! sealed last, see [`SealedWriter`], but still only once). ChaCha, not
//! AES, for the same reason as the tile cache: the Pi 4 has no AES
//! instructions (chacha20 has a NEON backend on aarch64).
//!
//! Each block's AAD is the header's fixed part (magic, version, block
//! size, seed), its index, and a final-block flag. So a block cannot be
//! moved to another index or another file, the header cannot be edited
//! (every block would fail), and truncation is caught: the reader checks
//! the file length against the header's plaintext length and opens the
//! last block with the final flag set at open time — a file cut at a
//! block boundary, with the length field patched to match, fails there.
//! A wrong key (another machine's fingerprint) fails block 0 at open,
//! which is reported as [`FormatError::WrongKey`] (indistinguishable
//! from a damaged block 0, and treated the same: the file is useless).
//!
//! # Block size: 64 KiB
//!
//! A random single-cell read decrypts one whole block, so smaller is
//! cheaper per miss; larger amortises the per-block tag (16 B) and the
//! `pread` call over sequential section reads. 64 KiB is 0.02 % overhead
//! on disk, ~30 µs to decrypt on the dev box, and a query's reads cluster
//! along its corridor (a 1024-cell tile row of `u16` depths is 2 KiB), so
//! a block serves many cells. The default cache holds 512 of them.

use std::collections::HashMap;
use std::fs::File;
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::os::unix::fs::FileExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use chacha20poly1305::aead::{AeadInOut, KeyInit};
use chacha20poly1305::{Tag, XChaCha20Poly1305, XNonce};

use super::format::FormatError;

/// A sealed container's magic. A different container generation from
/// [`super::format::MAGIC`] (`MIVNAV01`, the plaintext layout): an old
/// chartcore reading a sealed file reports bad magic, never misreads it.
pub const SEALED_MAGIC: &[u8; 8] = b"MIVNAVS1";

/// Bump only with a different block layout, AAD or nonce scheme.
pub const CONTAINER_VERSION: u32 = 1;

/// The plaintext container header in front of the first block.
pub const SEALED_HEADER_LEN: usize = 64;

/// Plaintext bytes per block — see the module docs for the trade.
pub const BLOCK_SIZE: usize = 64 * 1024;

/// Poly1305 tag after each block's ciphertext.
pub const TAG_LEN: usize = 16;

/// The reader's decrypted-block cache: 32 MiB, 512 blocks, whatever the
/// file size.
pub const DEFAULT_CACHE_BYTES: usize = 32 << 20;

/// A 32-byte machine key (from the backend's HKDF over the machine
/// identity).
pub type ArtifactKey = [u8; 32];

/// Does `prefix` start with a sealed container's magic?
pub fn is_sealed(prefix: &[u8]) -> bool {
    prefix.len() >= SEALED_MAGIC.len() && &prefix[..SEALED_MAGIC.len()] == SEALED_MAGIC
}

fn format_err(m: impl Into<String>) -> FormatError {
    FormatError::Format(m.into())
}

// ---------------------------------------------------------------------------
// The block cipher: key + per-file seed
// ---------------------------------------------------------------------------

#[derive(Clone)]
struct Blocks {
    aead: XChaCha20Poly1305,
    seed: [u8; 16],
    block_size: usize,
}

impl Blocks {
    fn new(key: &ArtifactKey, seed: [u8; 16], block_size: usize) -> Blocks {
        Blocks {
            aead: XChaCha20Poly1305::new(&(*key).into()),
            seed,
            block_size,
        }
    }

    fn nonce(&self, index: u64) -> XNonce {
        let mut n = [0u8; 24];
        n[..16].copy_from_slice(&self.seed);
        n[16..].copy_from_slice(&index.to_le_bytes());
        n.into()
    }

    fn aad(&self, index: u64, last: bool) -> [u8; 41] {
        let mut a = [0u8; 41];
        a[..8].copy_from_slice(SEALED_MAGIC);
        a[8..12].copy_from_slice(&CONTAINER_VERSION.to_le_bytes());
        a[12..16].copy_from_slice(&(self.block_size as u32).to_le_bytes());
        a[16..32].copy_from_slice(&self.seed);
        a[32..40].copy_from_slice(&index.to_le_bytes());
        a[40] = u8::from(last);
        a
    }

    /// Encrypt `buf` in place; the tag to append after it.
    fn seal(&self, index: u64, last: bool, buf: &mut [u8]) -> [u8; TAG_LEN] {
        let tag = self
            .aead
            .encrypt_inout_detached(&self.nonce(index), &self.aad(index, last), buf.into())
            .expect("a 64 KiB block is far below ChaCha20-Poly1305's length limit");
        tag.into()
    }

    /// Decrypt `buf` in place against `tag`.
    fn open(&self, index: u64, last: bool, buf: &mut [u8], tag: &[u8]) -> bool {
        let Ok(tag) = Tag::try_from(tag) else {
            return false;
        };
        self.aead
            .decrypt_inout_detached(&self.nonce(index), &self.aad(index, last), buf.into(), &tag)
            .is_ok()
    }
}

fn header_bytes(seed: &[u8; 16], block_size: usize, plaintext_len: u64) -> [u8; SEALED_HEADER_LEN] {
    let mut h = [0u8; SEALED_HEADER_LEN];
    h[..8].copy_from_slice(SEALED_MAGIC);
    h[8..12].copy_from_slice(&CONTAINER_VERSION.to_le_bytes());
    h[12..16].copy_from_slice(&(block_size as u32).to_le_bytes());
    h[16..24].copy_from_slice(&plaintext_len.to_le_bytes());
    h[24..40].copy_from_slice(seed);
    h
}

fn fresh_seed() -> io::Result<[u8; 16]> {
    let mut seed = [0u8; 16];
    getrandom::fill(&mut seed)
        .map_err(|e| io::Error::other(format!("no system randomness: {e}")))?;
    Ok(seed)
}

fn block_count(plaintext_len: u64, block_size: usize) -> u64 {
    plaintext_len.div_ceil(block_size as u64)
}

fn block_offset(index: u64, block_size: usize) -> u64 {
    SEALED_HEADER_LEN as u64 + index * (block_size + TAG_LEN) as u64
}

/// Plaintext length of block `index`.
fn block_len(index: u64, plaintext_len: u64, block_size: usize) -> usize {
    let start = index * block_size as u64;
    (plaintext_len - start).min(block_size as u64) as usize
}

/// The on-disk size of a sealed file holding `plaintext_len` bytes.
pub fn sealed_len(plaintext_len: u64) -> u64 {
    SEALED_HEADER_LEN as u64
        + plaintext_len
        + block_count(plaintext_len, BLOCK_SIZE) * TAG_LEN as u64
}

// ---------------------------------------------------------------------------
// Writer
// ---------------------------------------------------------------------------

/// A `Write + Seek` that seals what is written through it — the sink
/// [`super::format::ArtifactWriter`] drives for a sealed publish.
///
/// The artifact writer streams sections and, at the very end, seeks back
/// to offset 0 to patch the 64-byte header. So this holds **block 0**
/// (plaintext) in memory for the whole write and seals it last, at its
/// fixed slot; every later block is sealed as soon as the next byte
/// proves it is not the final one. Random writes are allowed inside
/// block 0 only, anything past it must append — which is all the artifact
/// writer ever does. Memory: two blocks. Nothing plaintext reaches `W`.
pub struct SealedWriter<W: Write + Seek> {
    inner: W,
    blocks: Blocks,
    /// Plaintext position and length.
    pos: u64,
    len: u64,
    block0: Vec<u8>,
    /// The current tail block (index `tail_index`, ≥ 1), plaintext.
    tail: Vec<u8>,
    tail_index: u64,
    /// Where `inner` is positioned, when known.
    inner_pos: Option<u64>,
}

impl<W: Write + Seek> SealedWriter<W> {
    pub fn new(inner: W, key: &ArtifactKey) -> io::Result<SealedWriter<W>> {
        Ok(SealedWriter {
            inner,
            blocks: Blocks::new(key, fresh_seed()?, BLOCK_SIZE),
            pos: 0,
            len: 0,
            block0: Vec::with_capacity(BLOCK_SIZE),
            tail: Vec::with_capacity(BLOCK_SIZE),
            tail_index: 1,
            inner_pos: None,
        })
    }

    fn write_inner_at(&mut self, offset: u64, bytes: &[u8]) -> io::Result<()> {
        if self.inner_pos != Some(offset) {
            self.inner.seek(SeekFrom::Start(offset))?;
        }
        self.inner.write_all(bytes)?;
        self.inner_pos = Some(offset + bytes.len() as u64);
        Ok(())
    }

    /// Seal the tail block (as final or not) and write it at its slot.
    fn emit_tail(&mut self, last: bool) -> io::Result<()> {
        let index = self.tail_index;
        let mut buf = std::mem::take(&mut self.tail);
        let tag = self.blocks.seal(index, last, &mut buf);
        let at = block_offset(index, BLOCK_SIZE);
        self.write_inner_at(at, &buf)?;
        self.write_inner_at(at + buf.len() as u64, &tag)?;
        buf.clear();
        self.tail = buf;
        self.tail_index += 1;
        Ok(())
    }

    /// Seal the last block and block 0, write the container header, and
    /// hand back the inner writer (flushed, not synced).
    pub fn finish(mut self) -> io::Result<W> {
        if self.len == 0 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "a sealed artifact cannot be empty",
            ));
        }
        let blocks = block_count(self.len, BLOCK_SIZE);
        if blocks > 1 {
            debug_assert_eq!(self.tail_index, blocks - 1);
            self.emit_tail(true)?;
        }
        let mut b0 = std::mem::take(&mut self.block0);
        let tag = self.blocks.seal(0, blocks == 1, &mut b0);
        let header = header_bytes(&self.blocks.seed, BLOCK_SIZE, self.len);
        self.write_inner_at(0, &header)?;
        self.write_inner_at(SEALED_HEADER_LEN as u64, &b0)?;
        self.write_inner_at((SEALED_HEADER_LEN + b0.len()) as u64, &tag)?;
        self.inner.flush()?;
        Ok(self.inner)
    }
}

impl<W: Write + Seek> Write for SealedWriter<W> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        if buf.is_empty() {
            return Ok(0);
        }
        let b = BLOCK_SIZE as u64;
        if self.pos < b {
            let start = self.pos as usize;
            let n = buf.len().min(BLOCK_SIZE - start);
            if self.block0.len() < start + n {
                self.block0.resize(start + n, 0);
            }
            self.block0[start..start + n].copy_from_slice(&buf[..n]);
            self.pos += n as u64;
            self.len = self.len.max(self.pos);
            return Ok(n);
        }
        if self.pos != self.len {
            return Err(io::Error::new(
                io::ErrorKind::Unsupported,
                "a sealed artifact can only be rewritten inside its first block",
            ));
        }
        if self.tail.len() == BLOCK_SIZE {
            // More data: the full tail block is not the last one.
            self.emit_tail(false)?;
        }
        let n = buf.len().min(BLOCK_SIZE - self.tail.len());
        self.tail.extend_from_slice(&buf[..n]);
        self.pos += n as u64;
        self.len = self.pos;
        Ok(n)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.inner.flush()
    }
}

impl<W: Write + Seek> Seek for SealedWriter<W> {
    fn seek(&mut self, to: SeekFrom) -> io::Result<u64> {
        let target = match to {
            SeekFrom::Start(p) => Some(p),
            SeekFrom::Current(d) => self.pos.checked_add_signed(d),
            SeekFrom::End(d) => self.len.checked_add_signed(d),
        }
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "seek out of range"))?;
        self.pos = target;
        Ok(target)
    }
}

// ---------------------------------------------------------------------------
// Reader
// ---------------------------------------------------------------------------

/// Blocks read at a time by each thread while reading a long range.
const PARALLEL_BLOCKS: usize = 16;

/// A bounded LRU of decrypted blocks. Eviction scans for the oldest tick:
/// O(capacity) = 512 compares, noise next to the 64 KiB decrypt a miss
/// costs anyway.
struct BlockCache {
    capacity: usize,
    tick: u64,
    map: HashMap<u64, (Arc<[u8]>, u64)>,
}

impl BlockCache {
    fn get(&mut self, index: u64) -> Option<Arc<[u8]>> {
        self.tick += 1;
        let tick = self.tick;
        self.map.get_mut(&index).map(|(b, t)| {
            *t = tick;
            Arc::clone(b)
        })
    }

    fn insert(&mut self, index: u64, block: Arc<[u8]>) {
        self.tick += 1;
        if !self.map.contains_key(&index) && self.map.len() >= self.capacity {
            if let Some(oldest) = self
                .map
                .iter()
                .min_by_key(|(_, (_, t))| *t)
                .map(|(k, _)| *k)
            {
                self.map.remove(&oldest);
            }
        }
        self.map.insert(index, (block, self.tick));
    }
}

/// An open sealed artifact: random-access plaintext reads through a
/// bounded cache of decrypted blocks. Thread-safe; the cache lock is held
/// only for lookups and inserts, never across a decrypt or a read.
pub struct SealedFile {
    file: File,
    blocks: Blocks,
    plaintext_len: u64,
    block_count: u64,
    cache: Mutex<BlockCache>,
    hits: AtomicU64,
    misses: AtomicU64,
}

impl std::fmt::Debug for SealedFile {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SealedFile")
            .field("plaintext_len", &self.plaintext_len)
            .field("block_count", &self.block_count)
            .finish_non_exhaustive()
    }
}

impl SealedFile {
    /// Open a sealed file under `key`, checking its length and opening
    /// its first and last blocks now — so a wrong key, a damaged header or
    /// a truncation is an error here rather than in the middle of a query.
    pub fn open(
        file: File,
        key: &ArtifactKey,
        cache_bytes: usize,
    ) -> Result<SealedFile, FormatError> {
        let mut h = [0u8; SEALED_HEADER_LEN];
        file.read_exact_at(&mut h, 0)
            .map_err(|_| format_err("sealed artifact: truncated container header"))?;
        if !is_sealed(&h) {
            return Err(format_err("not a sealed .mivnav (bad magic)"));
        }
        let version = u32::from_le_bytes(h[8..12].try_into().unwrap());
        if version != CONTAINER_VERSION {
            return Err(format_err(format!(
                "sealed artifact container version {version}, this build reads {CONTAINER_VERSION}"
            )));
        }
        let block_size = u32::from_le_bytes(h[12..16].try_into().unwrap()) as usize;
        if !(4096..=16 << 20).contains(&block_size) || !block_size.is_power_of_two() {
            return Err(format_err(format!(
                "sealed artifact: bad block size {block_size}"
            )));
        }
        let plaintext_len = u64::from_le_bytes(h[16..24].try_into().unwrap());
        let seed: [u8; 16] = h[24..40].try_into().unwrap();
        if plaintext_len == 0 {
            return Err(format_err("sealed artifact: empty"));
        }
        let block_count = block_count(plaintext_len, block_size);
        let expect = plaintext_len
            .checked_add(SEALED_HEADER_LEN as u64)
            .and_then(|n| n.checked_add(block_count.checked_mul(TAG_LEN as u64)?))
            .ok_or_else(|| format_err("sealed artifact: length overflows"))?;
        let actual = file.metadata()?.len();
        if actual != expect {
            return Err(format_err(format!(
                "sealed artifact is {actual} bytes, its header says {expect} (truncated or damaged)"
            )));
        }
        let sealed = SealedFile {
            file,
            blocks: Blocks::new(key, seed, block_size),
            plaintext_len,
            block_count,
            cache: Mutex::new(BlockCache {
                capacity: (cache_bytes / block_size).max(2),
                tick: 0,
                map: HashMap::new(),
            }),
            hits: AtomicU64::new(0),
            misses: AtomicU64::new(0),
        };
        match sealed.decrypt_block(0) {
            Ok(b) => {
                sealed.cache_insert(0, b);
            }
            Err(FormatError::Format(_)) => return Err(FormatError::WrongKey),
            Err(e) => return Err(e),
        }
        if block_count > 1 {
            let last = sealed.decrypt_block(block_count - 1)?;
            sealed.cache_insert(block_count - 1, last);
        }
        Ok(sealed)
    }

    /// Plaintext length.
    pub fn len(&self) -> u64 {
        self.plaintext_len
    }

    pub fn is_empty(&self) -> bool {
        self.plaintext_len == 0
    }

    /// `(hits, misses, resident blocks)` of the block cache.
    pub fn cache_stats(&self) -> (u64, u64, usize) {
        let resident = self.cache.lock().map(|c| c.map.len()).unwrap_or(0);
        (
            self.hits.load(Ordering::Relaxed),
            self.misses.load(Ordering::Relaxed),
            resident,
        )
    }

    /// The most decrypted bytes the cache will ever hold.
    pub fn cache_capacity_bytes(&self) -> usize {
        self.cache.lock().map(|c| c.capacity).unwrap_or(0) * self.blocks.block_size
    }

    fn cache_insert(&self, index: u64, block: Vec<u8>) -> Arc<[u8]> {
        let block: Arc<[u8]> = block.into();
        if let Ok(mut c) = self.cache.lock() {
            c.insert(index, Arc::clone(&block));
        }
        block
    }

    /// `pread` and decrypt block `index` (no cache). A failed tag is a
    /// `Format` error naming the block.
    fn decrypt_block(&self, index: u64) -> Result<Vec<u8>, FormatError> {
        let n = block_len(index, self.plaintext_len, self.blocks.block_size);
        let mut buf = vec![0u8; n + TAG_LEN];
        self.file
            .read_exact_at(&mut buf, block_offset(index, self.blocks.block_size))?;
        let (data, tag) = buf.split_at_mut(n);
        if !self
            .blocks
            .open(index, index + 1 == self.block_count, data, tag)
        {
            return Err(format_err(format!(
                "sealed artifact block {index} failed authentication (damaged or tampered)"
            )));
        }
        buf.truncate(n);
        Ok(buf)
    }

    fn block(&self, index: u64) -> Result<Arc<[u8]>, FormatError> {
        if let Some(b) = self.cache.lock().ok().and_then(|mut c| c.get(index)) {
            self.hits.fetch_add(1, Ordering::Relaxed);
            return Ok(b);
        }
        self.misses.fetch_add(1, Ordering::Relaxed);
        let b = self.decrypt_block(index)?;
        Ok(self.cache_insert(index, b))
    }

    fn check_range(&self, offset: u64, len: usize) -> Result<(), FormatError> {
        match offset.checked_add(len as u64) {
            Some(end) if end <= self.plaintext_len => Ok(()),
            _ => Err(format_err(format!(
                "read [{offset}, +{len}) past the end of a {}-byte artifact",
                self.plaintext_len
            ))),
        }
    }

    /// Fill `buf` from plaintext offset `offset`, through the block cache.
    /// The random-access path: a few bytes of a big column.
    pub fn read_at(&self, offset: u64, buf: &mut [u8]) -> Result<(), FormatError> {
        self.check_range(offset, buf.len())?;
        let bs = self.blocks.block_size as u64;
        let mut done = 0usize;
        while done < buf.len() {
            let at = offset + done as u64;
            let block = self.block(at / bs)?;
            let within = (at % bs) as usize;
            let n = (buf.len() - done).min(block.len() - within);
            buf[done..done + n].copy_from_slice(&block[within..within + n]);
            done += n;
        }
        Ok(())
    }

    /// An owned copy of `[offset, offset + len)`: the whole-section path.
    /// Blocks already cached are reused, the rest are decrypted straight
    /// into the result WITHOUT entering the cache, so reading a big
    /// section once never evicts what the queries keep hot.
    pub fn read_range(&self, offset: u64, len: usize) -> Result<Vec<u8>, FormatError> {
        use rayon::prelude::*;

        self.check_range(offset, len)?;
        let bs = self.blocks.block_size as u64;
        // A long one in pieces that begin where a block does, side by side.
        let piece = self.blocks.block_size * PARALLEL_BLOCKS;
        if len > piece {
            let mut out = vec![0u8; len];
            let head = (offset.next_multiple_of(bs) - offset) as usize;
            let (first, rest) = out.split_at_mut(head);
            first.copy_from_slice(&self.read_range(offset, head)?);
            rest.par_chunks_mut(piece)
                .enumerate()
                .try_for_each(|(i, to)| {
                    let at = offset + (head + i * piece) as u64;
                    to.copy_from_slice(&self.read_range(at, to.len())?);
                    Ok::<(), FormatError>(())
                })?;
            return Ok(out);
        }
        let mut out = Vec::with_capacity(len);
        while out.len() < len {
            let at = offset + out.len() as u64;
            let index = at / bs;
            let within = (at % bs) as usize;
            let cached = self.cache.lock().ok().and_then(|mut c| c.get(index));
            let block: std::borrow::Cow<'_, [u8]> = match cached {
                Some(b) => std::borrow::Cow::Owned(b.to_vec()),
                None => std::borrow::Cow::Owned(self.decrypt_block(index)?),
            };
            let n = (len - out.len()).min(block.len() - within);
            out.extend_from_slice(&block[within..within + n]);
        }
        Ok(out)
    }
}

// ---------------------------------------------------------------------------
// Sealing an existing plaintext file
// ---------------------------------------------------------------------------

/// Blocks sealed per parallel batch while sealing a file: 4 MiB in, 4 MiB
/// out — the whole memory cost of sealing a file of any size.
const SEAL_BATCH_BLOCKS: usize = 64;

/// Seal the plaintext file `src` into a new file `dst` under `key`,
/// streaming: bounded memory ([`SEAL_BATCH_BLOCKS`] blocks, encrypted
/// across rayon's pool), `sync_all`ed. `dst` is created (never
/// overwritten); on error it is removed. Returns `dst`'s length.
///
/// Knows nothing about artifacts — [`seal_artifact_in_place`] is the
/// caller that checks `src` is one and publishes the result.
pub fn seal_file(src: &Path, dst: &Path, key: &ArtifactKey) -> io::Result<u64> {
    use rayon::prelude::*;

    let mut input = File::open(src)?;
    let plaintext_len = input.metadata()?.len();
    if plaintext_len == 0 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "nothing to seal",
        ));
    }
    // Created here, so removed on failure below — but never one that
    // already existed.
    let created = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(dst)?;
    let result = (|| {
        let blocks = Blocks::new(key, fresh_seed()?, BLOCK_SIZE);
        let count = block_count(plaintext_len, BLOCK_SIZE);
        let mut out = io::BufWriter::with_capacity(1 << 20, created);
        out.write_all(&header_bytes(&blocks.seed, BLOCK_SIZE, plaintext_len))?;
        let mut batch = vec![0u8; SEAL_BATCH_BLOCKS * BLOCK_SIZE];
        let mut index = 0u64;
        while index < count {
            let n_blocks = ((count - index) as usize).min(SEAL_BATCH_BLOCKS);
            let bytes = (0..n_blocks as u64)
                .map(|k| block_len(index + k, plaintext_len, BLOCK_SIZE))
                .sum::<usize>();
            input.read_exact(&mut batch[..bytes])?;
            let tags: Vec<[u8; TAG_LEN]> = batch[..bytes]
                .par_chunks_mut(BLOCK_SIZE)
                .enumerate()
                .map(|(k, chunk)| {
                    let i = index + k as u64;
                    blocks.seal(i, i + 1 == count, chunk)
                })
                .collect();
            for (k, chunk) in batch[..bytes].chunks(BLOCK_SIZE).enumerate() {
                out.write_all(chunk)?;
                out.write_all(&tags[k])?;
            }
            index += n_blocks as u64;
        }
        // The source must not have grown under us.
        let mut probe = [0u8; 1];
        if input.read(&mut probe)? != 0 {
            return Err(io::Error::other("the file grew while it was being sealed"));
        }
        let file = out.into_inner().map_err(io::IntoInnerError::into_error)?;
        file.sync_all()?;
        Ok(file.metadata()?.len())
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(dst);
    }
    result
}

/// What [`seal_artifact_in_place`] did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SealOutcome {
    pub plaintext_bytes: u64,
    pub sealed_bytes: u64,
}

/// Seal a plaintext `.mivnav` where it lies: check it is a structurally
/// sound artifact, seal it to a temp file in the same directory, check
/// the result opens under `key`, check the source was not replaced
/// meanwhile, and rename the sealed file over it. The plaintext inode is
/// unlinked by the rename — a reader still holding it (an mmap) keeps it
/// until it lets go, as with any republish, and never sees a torn file.
///
/// `Err(FormatError::Format)` when `path` is not a plaintext artifact
/// (already sealed, foreign, damaged), `Io` for I/O. On any error the
/// source is left as it was and the temp file is removed.
pub fn seal_artifact_in_place(path: &Path, key: &ArtifactKey) -> Result<SealOutcome, FormatError> {
    use std::os::unix::fs::MetadataExt;

    // Structurally a whole plaintext artifact (header + section table in
    // bounds) — the reader's own checks, over an mmap, so free.
    let before = std::fs::metadata(path)?;
    super::format::ArtifactReader::open(path, None)?;

    let file_name = path
        .file_name()
        .ok_or_else(|| format_err("artifact path has no file name"))?;
    let mut tmp = PathBuf::from(path);
    tmp.set_file_name(format!(
        ".{}.seal.tmp.{}",
        file_name.to_string_lossy(),
        std::process::id()
    ));
    let _ = std::fs::remove_file(&tmp); // a leftover of a killed run
    let sealed_bytes = seal_file(path, &tmp, key)?;

    let verify = (|| -> Result<(), FormatError> {
        SealedFile::open(File::open(&tmp)?, key, 2 * BLOCK_SIZE)?;
        let after = std::fs::metadata(path)?;
        if after.ino() != before.ino()
            || after.len() != before.len()
            || after.mtime_nsec() != before.mtime_nsec()
            || after.mtime() != before.mtime()
        {
            return Err(format_err(
                "the artifact was replaced while it was being sealed; left as it is",
            ));
        }
        std::fs::rename(&tmp, path)?;
        Ok(())
    })();
    if let Err(e) = verify {
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    Ok(SealOutcome {
        plaintext_bytes: before.len(),
        sealed_bytes,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TestDir(PathBuf);
    impl TestDir {
        fn new(tag: &str) -> TestDir {
            let d = std::env::temp_dir().join(format!(
                "chartcore-sealed-{tag}-{}-{:?}",
                std::process::id(),
                std::thread::current().id()
            ));
            let _ = std::fs::remove_dir_all(&d);
            std::fs::create_dir_all(&d).unwrap();
            TestDir(d)
        }
    }
    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    const KEY: ArtifactKey = [7u8; 32];
    const OTHER: ArtifactKey = [8u8; 32];

    /// Deterministic, position-dependent bytes, so a misplaced block
    /// would show.
    fn pattern(n: usize) -> Vec<u8> {
        (0..n)
            .map(|i| (i as u32).wrapping_mul(2_654_435_761).to_le_bytes()[i % 4] ^ (i >> 16) as u8)
            .collect()
    }

    /// Seal `plain` through the streaming writer, patching the first 8
    /// bytes at the end the way the artifact writer patches its header.
    fn write_sealed(path: &Path, plain: &[u8], key: &ArtifactKey) {
        let mut w =
            SealedWriter::new(io::BufWriter::new(File::create(path).unwrap()), key).unwrap();
        w.write_all(&[0u8; 8]).unwrap();
        // odd-sized writes, straddling block boundaries
        for chunk in plain[8..].chunks(10_007) {
            w.write_all(chunk).unwrap();
        }
        w.seek(SeekFrom::Start(0)).unwrap();
        w.write_all(&plain[..8]).unwrap();
        w.flush().unwrap();
        let inner = w.finish().unwrap();
        inner.into_inner().unwrap().sync_all().unwrap();
    }

    fn open(path: &Path, key: &ArtifactKey) -> Result<SealedFile, FormatError> {
        SealedFile::open(File::open(path).unwrap(), key, DEFAULT_CACHE_BYTES)
    }

    #[test]
    fn round_trips_at_every_size_class() {
        let dir = TestDir::new("roundtrip");
        for n in [
            1,
            64,
            BLOCK_SIZE - 1,
            BLOCK_SIZE,
            BLOCK_SIZE + 1,
            3 * BLOCK_SIZE,
            3 * BLOCK_SIZE + 12_345,
        ] {
            let plain = pattern(n.max(8));
            let path = dir.0.join(format!("f{n}"));
            write_sealed(&path, &plain, &KEY);
            let bytes = std::fs::read(&path).unwrap();
            assert_eq!(
                bytes.len() as u64,
                sealed_len(plain.len() as u64),
                "size {n}"
            );
            assert!(is_sealed(&bytes));
            let f = open(&path, &KEY).unwrap();
            assert_eq!(f.len(), plain.len() as u64);
            assert_eq!(f.read_range(0, plain.len()).unwrap(), plain, "size {n}");
        }
    }

    #[test]
    fn no_plaintext_reaches_the_disk() {
        let dir = TestDir::new("noplain");
        let mut plain = b"MIVNAV01".to_vec();
        plain.extend(std::iter::repeat_n(b"secret-depth-".as_slice(), 20_000).flatten());
        let path = dir.0.join("f");
        write_sealed(&path, &plain, &KEY);
        let bytes = std::fs::read(&path).unwrap();
        assert!(!bytes.windows(8).any(|w| w == b"MIVNAV01"));
        assert!(!bytes.windows(13).any(|w| w == b"secret-depth-"));
    }

    #[test]
    fn reads_across_block_boundaries_match_the_plaintext() {
        let dir = TestDir::new("boundary");
        let plain = pattern(5 * BLOCK_SIZE + 777);
        let path = dir.0.join("f");
        write_sealed(&path, &plain, &KEY);
        let f = open(&path, &KEY).unwrap();
        for (off, len) in [
            (0usize, 1usize),
            (BLOCK_SIZE - 1, 2),
            (BLOCK_SIZE - 3, BLOCK_SIZE + 6),
            (2 * BLOCK_SIZE, BLOCK_SIZE),
            (plain.len() - 1, 1),
            (plain.len() - 800, 800),
            (17, 3 * BLOCK_SIZE),
        ] {
            let mut buf = vec![0u8; len];
            f.read_at(off as u64, &mut buf).unwrap();
            assert_eq!(buf, plain[off..off + len], "read_at {off}+{len}");
            assert_eq!(
                f.read_range(off as u64, len).unwrap(),
                plain[off..off + len]
            );
        }
        let mut buf = [0u8; 2];
        assert!(
            f.read_at(plain.len() as u64 - 1, &mut buf).is_err(),
            "past the end"
        );
    }

    #[test]
    fn the_wrong_key_is_reported_as_such() {
        let dir = TestDir::new("wrongkey");
        let path = dir.0.join("f");
        write_sealed(&path, &pattern(3 * BLOCK_SIZE), &KEY);
        assert!(matches!(open(&path, &OTHER), Err(FormatError::WrongKey)));
    }

    #[test]
    fn a_flipped_bit_anywhere_is_caught_when_its_block_is_read() {
        let dir = TestDir::new("tamper");
        let plain = pattern(4 * BLOCK_SIZE);
        let path = dir.0.join("f");
        write_sealed(&path, &plain, &KEY);
        let good = std::fs::read(&path).unwrap();
        // a middle block's ciphertext, its tag, and a header field in the AAD
        for at in [
            block_offset(2, BLOCK_SIZE) as usize + 100,
            block_offset(2, BLOCK_SIZE) as usize + BLOCK_SIZE + 3,
            30, // the seed
        ] {
            let mut bad = good.clone();
            bad[at] ^= 1;
            std::fs::write(&path, &bad).unwrap();
            match open(&path, &KEY) {
                Err(_) => {}
                Ok(f) => {
                    let mut buf = [0u8; 4];
                    assert!(
                        f.read_at(2 * BLOCK_SIZE as u64 + 10, &mut buf).is_err(),
                        "flip at {at} went unnoticed"
                    );
                }
            }
        }
    }

    #[test]
    fn swapped_blocks_are_caught() {
        let dir = TestDir::new("swap");
        let path = dir.0.join("f");
        write_sealed(&path, &pattern(4 * BLOCK_SIZE), &KEY);
        let mut bytes = std::fs::read(&path).unwrap();
        let (a, b) = (
            block_offset(1, BLOCK_SIZE) as usize,
            block_offset(2, BLOCK_SIZE) as usize,
        );
        let span = BLOCK_SIZE + TAG_LEN;
        let one = bytes[a..a + span].to_vec();
        let two = bytes[b..b + span].to_vec();
        bytes[a..a + span].copy_from_slice(&two);
        bytes[b..b + span].copy_from_slice(&one);
        std::fs::write(&path, &bytes).unwrap();
        let f = open(&path, &KEY).unwrap(); // blocks 0 and 3 are intact
        let mut buf = [0u8; 1];
        assert!(f.read_at(BLOCK_SIZE as u64, &mut buf).is_err());
        assert!(f.read_at(2 * BLOCK_SIZE as u64, &mut buf).is_err());
    }

    #[test]
    fn truncation_is_caught_even_with_the_length_field_patched() {
        let dir = TestDir::new("trunc");
        let path = dir.0.join("f");
        write_sealed(&path, &pattern(4 * BLOCK_SIZE), &KEY);
        let bytes = std::fs::read(&path).unwrap();
        // a byte short
        std::fs::write(&path, &bytes[..bytes.len() - 1]).unwrap();
        assert!(open(&path, &KEY).is_err());
        // one whole block dropped and the header's length rewritten to match
        let cut = block_offset(3, BLOCK_SIZE) as usize;
        let mut short = bytes[..cut].to_vec();
        short[16..24].copy_from_slice(&(3 * BLOCK_SIZE as u64).to_le_bytes());
        std::fs::write(&path, &short).unwrap();
        assert!(
            open(&path, &KEY).is_err(),
            "the new last block was not sealed as final"
        );
        // block from another file of the same key (different seed) spliced in
        let other = dir.0.join("g");
        write_sealed(&other, &pattern(4 * BLOCK_SIZE), &KEY);
        let theirs = std::fs::read(&other).unwrap();
        let mut mixed = bytes.clone();
        let at = block_offset(1, BLOCK_SIZE) as usize;
        mixed[at..at + BLOCK_SIZE + TAG_LEN]
            .copy_from_slice(&theirs[at..at + BLOCK_SIZE + TAG_LEN]);
        std::fs::write(&path, &mixed).unwrap();
        let f = open(&path, &KEY).unwrap();
        let mut buf = [0u8; 1];
        assert!(f.read_at(BLOCK_SIZE as u64 + 5, &mut buf).is_err());
    }

    #[test]
    fn two_files_never_share_a_nonce_seed() {
        let dir = TestDir::new("seed");
        let (a, b) = (dir.0.join("a"), dir.0.join("b"));
        write_sealed(&a, &pattern(100), &KEY);
        write_sealed(&b, &pattern(100), &KEY);
        let (a, b) = (std::fs::read(a).unwrap(), std::fs::read(b).unwrap());
        assert_ne!(a[24..40], b[24..40]);
        assert_ne!(
            a[64..],
            b[64..],
            "same plaintext, same key, different ciphertext"
        );
    }

    #[test]
    fn the_block_cache_stays_bounded_however_much_is_read() {
        let dir = TestDir::new("bound");
        let path = dir.0.join("f");
        let plain = pattern(40 * BLOCK_SIZE);
        write_sealed(&path, &plain, &KEY);
        let f = SealedFile::open(File::open(&path).unwrap(), &KEY, 4 * BLOCK_SIZE).unwrap();
        assert_eq!(f.cache_capacity_bytes(), 4 * BLOCK_SIZE);
        let mut buf = [0u8; 3];
        for i in 0..40u64 {
            f.read_at(i * BLOCK_SIZE as u64 + 9, &mut buf).unwrap();
            assert!(f.cache_stats().2 <= 4);
        }
        // a whole-range read does not fill the cache either
        assert_eq!(f.read_range(0, plain.len()).unwrap(), plain);
        assert!(f.cache_stats().2 <= 4);
        // and a hot block stays hot
        let (h0, _, _) = f.cache_stats();
        for _ in 0..10 {
            f.read_at(39 * BLOCK_SIZE as u64, &mut buf).unwrap();
        }
        assert_eq!(f.cache_stats().0, h0 + 10);
    }

    #[test]
    fn sealing_a_file_matches_the_streaming_writer() {
        let dir = TestDir::new("sealfile");
        for n in [8usize, BLOCK_SIZE, 70 * BLOCK_SIZE + 5] {
            let plain = pattern(n);
            let src = dir.0.join(format!("p{n}"));
            let dst = dir.0.join(format!("s{n}"));
            std::fs::write(&src, &plain).unwrap();
            let len = seal_file(&src, &dst, &KEY).unwrap();
            assert_eq!(len, sealed_len(n as u64));
            let f = open(&dst, &KEY).unwrap();
            assert_eq!(f.read_range(0, n).unwrap(), plain);
            let part = n / 7..n - n / 9;
            let read = f.read_range(part.start as u64, part.len()).unwrap();
            assert_eq!(read, plain[part]);
            // never overwrites
            assert!(seal_file(&src, &dst, &KEY).is_err());
            assert!(
                dst.exists(),
                "a refused seal must not delete the existing file"
            );
        }
    }

    #[test]
    fn a_writer_refuses_random_writes_past_block_zero() {
        let dir = TestDir::new("seekrule");
        let mut w = SealedWriter::new(File::create(dir.0.join("f")).unwrap(), &KEY).unwrap();
        w.write_all(&pattern(2 * BLOCK_SIZE + 10)).unwrap();
        w.seek(SeekFrom::Start(BLOCK_SIZE as u64 + 1)).unwrap();
        assert!(w.write_all(b"x").is_err());
    }
}
