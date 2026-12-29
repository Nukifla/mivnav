// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! A long list that is mostly the same thing over and over. The lookup grid
//! covers the box round all charts opened, and with charts of two continents
//! nearly all of that is ocean and land without any.

use rayon::prelude::*;

/// Values in a row that are kept, or left out, together. Rows of the lookup
/// grid are padded to a whole number of these.
pub(super) const RUN: usize = 128;
/// Of runs that are the same all through.
const SAME: u32 = u32::MAX;

/// Reads as a `Vec<T>` does.
pub(super) struct Sparse<T> {
    /// Per run where it starts in `kept`, in runs, or [`SAME`] and the value.
    runs: Vec<(u32, T)>,
    kept: Vec<T>,
}

impl<T: Copy + PartialEq + Send + Sync> Sparse<T> {
    /// To be filled in later.
    pub(super) fn of_nothing() -> Sparse<T> {
        Sparse {
            runs: vec![],
            kept: vec![],
        }
    }

    /// `len` values. `run` is told where a run begins and fills it in; the
    /// value it returns instead stands for all of it.
    pub(super) fn new(
        len: usize,
        blank: T,
        run: impl Fn(usize, &mut [T; RUN]) -> Option<T> + Sync,
    ) -> Sparse<T> {
        /// Runs done at a time: what they keep is put together afterwards.
        const PART: usize = 4096;
        let n = len.div_ceil(RUN);
        let parts: Vec<Sparse<T>> = (0..n.div_ceil(PART))
            .into_par_iter()
            .map(|part| {
                let mut out = Sparse {
                    runs: vec![],
                    kept: vec![],
                };
                for r in part * PART..((part + 1) * PART).min(n) {
                    let mut all = [blank; RUN];
                    let same = run(r * RUN, &mut all)
                        .or_else(|| all.iter().all(|v| *v == all[0]).then_some(all[0]));
                    out.runs.push(match same {
                        Some(v) => (SAME, v),
                        None => {
                            out.kept.extend(all);
                            ((out.kept.len() / RUN - 1) as u32, blank)
                        }
                    });
                }
                out
            })
            .collect();
        let mut out = Sparse {
            runs: Vec::with_capacity(n),
            kept: Vec::with_capacity(parts.iter().map(|p| p.kept.len()).sum()),
        };
        for p in parts {
            let first = (out.kept.len() / RUN) as u32;
            let moved = |(at, v)| (if at == SAME { SAME } else { at + first }, v);
            out.runs.extend(p.runs.into_iter().map(moved));
            out.kept.extend(p.kept);
        }
        out
    }

    pub(super) fn get(&self, i: usize) -> T {
        let (at, v) = self.runs[i / RUN];
        if at == SAME {
            v
        } else {
            self.kept[at as usize * RUN + i % RUN]
        }
    }

    /// The value all of the run with `i` has, if it has one.
    pub(super) fn same(&self, i: usize) -> Option<T> {
        let (at, v) = self.runs[i / RUN];
        (at == SAME).then_some(v)
    }
}

impl Sparse<u32> {
    /// Of a sorted list of keys below `len`: per key how many come before it,
    /// and at `len` how many there are.
    pub(super) fn starts(len: usize, keys: &[u32]) -> Sparse<u32> {
        let before = |i: usize| keys.partition_point(|k| (*k as usize) < i);
        Sparse::new(len + 1, 0, |first, out| {
            let mut n = before(first);
            if n == before(first + RUN - 1) {
                return Some(n as u32);
            }
            for (i, v) in out.iter_mut().enumerate() {
                while n < keys.len() && (keys[n] as usize) < first + i {
                    n += 1;
                }
                *v = n as u32;
            }
            None
        })
    }

    /// 0 but for these: keys in order, each with its value.
    pub(super) fn of(len: usize, some: &[(usize, u32)]) -> Sparse<u32> {
        Sparse::new(len, 0, |first, out| {
            let from = some.partition_point(|s| s.0 < first);
            let mut here = some[from..]
                .iter()
                .take_while(|s| s.0 < first + RUN)
                .peekable();
            here.peek()?;
            here.for_each(|(i, v)| out[i - first] = *v);
            None
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_as_the_whole_list_would() {
        // A crowd, a long gap, some on the edges of runs, the last of all.
        let len = 700 * RUN + 5;
        let mut keys: Vec<u32> = (0..900).map(|i| 1000 + i * i % 777).collect();
        let r = RUN as u32;
        keys.extend([
            0,
            r - 1,
            r,
            400 * r - 1,
            400 * r,
            401 * r - 1,
            len as u32 - 1,
        ]);
        keys.sort_unstable();
        let starts = Sparse::starts(len, &keys);
        for i in 0..=len {
            let before = keys.iter().filter(|k| (**k as usize) < i).count();
            assert_eq!(starts.get(i) as usize, before, "{i}");
        }
        assert!(starts.kept.len() < 20 * RUN && starts.same(300 * RUN).is_some());

        keys.dedup();
        let some: Vec<(usize, u32)> = keys.iter().map(|k| (*k as usize, k + 1)).collect();
        let of = Sparse::of(len, &some);
        for i in 0..len {
            let wanted = keys.binary_search(&(i as u32)).map_or(0, |_| i as u32 + 1);
            assert_eq!(of.get(i), wanted, "{i}");
        }
    }
}
