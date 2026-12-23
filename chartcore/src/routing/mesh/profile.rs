// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! What the chart says about the depth along a line, for people to read. The
//! line may be anybody's: it may cross land and leave the mesh. No route is
//! judged by this ([`super::check`] does).

use super::store::OpenMesh;
use super::{dist, lerp, Exit, DEPTH_ANY, DEPTH_NEVER, FLAG_CHARTED, NONE, P};

/// A stretch shorter than this only touches what it lies in, metres: a route
/// round a shoal runs along its very edge.
const TOUCH_M: f64 = 1.0;

/// Charted depths of a spot, metres: the shallow and the deep end.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Ground {
    /// No chart in this mesh, or one that gives no depth.
    Unknown,
    /// Land, a structure, a danger of unknown depth, or no entry.
    Never,
    Depth(f64, f64),
}

#[derive(Debug, Default)]
pub struct Profile {
    /// The least charted depth on the way, where the water has one.
    pub least: Option<(f64, P)>,
    /// The first spot that is [`Ground::Never`].
    pub blocked: Option<P>,
    /// Part of the way is [`Ground::Unknown`].
    pub unknown: bool,
}

impl OpenMesh {
    fn ground(&self, t: u32) -> Ground {
        let t = &self.mesh.tris[t as usize];
        let is = |v: i16, m: f32| f32::from(v) == m * 10.0;
        if is(t.lo, DEPTH_NEVER) {
            Ground::Never
        } else if t.flags & FLAG_CHARTED == 0 || is(t.lo, DEPTH_ANY) {
            Ground::Unknown
        } else {
            let hi = t.hi.max(t.lo);
            Ground::Depth(f64::from(t.lo) / 10.0, f64::from(hi) / 10.0)
        }
    }

    pub fn ground_at(&self, p: P) -> Ground {
        self.find(p).map_or(Ground::Unknown, |t| self.ground(t))
    }

    /// Along `line` but for the first and last `skip_m` metres of it.
    pub fn profile(&self, line: &[P], skip_m: f64) -> Profile {
        let mut out = Profile::default();
        let long: f64 = line.windows(2).map(|l| dist(l[0], l[1])).sum();
        let (from, to) = (skip_m, long - skip_m);
        let mut before = 0.0;
        let mut tri = None;
        for l in line.windows(2) {
            let (a, b, len) = (l[0], l[1], dist(l[0], l[1]));
            let mut look = |t: Option<u32>, s0: f64, s1: f64| {
                let (m0, m1) = ((before + s0 * len).max(from), (before + s1 * len).min(to));
                if m1 - m0 < TOUCH_M {
                    return;
                }
                let at = lerp(a, b, ((m0 + m1) / 2.0 - before) / len);
                match t.map_or(Ground::Unknown, |t| self.ground(t)) {
                    Ground::Unknown => out.unknown = true,
                    Ground::Never => out.blocked = out.blocked.or(Some(at)),
                    Ground::Depth(m, _) => {
                        if out.least.is_none_or(|(least, _)| m < least) {
                            out.least = Some((m, at));
                        }
                    }
                }
            };
            if len > 0.0 {
                tri = self.along(a, b, tri.or_else(|| self.find(a)), &mut look);
            }
            before += len;
        }
        out
    }

    /// Every triangle on `a b` from `t` on, and the stretch in it (0..1).
    /// Gives the one it ends in.
    fn along(
        &self,
        a: P,
        b: P,
        mut t: Option<u32>,
        look: &mut impl FnMut(Option<u32>, f64, f64),
    ) -> Option<u32> {
        let len = dist(a, b);
        let (mut done, mut from) = (0.0, NONE);
        // The bound only stops a walk that rounding sends in circles.
        for _ in 0..200_000 {
            let Some(here) = t else {
                // Off the mesh. What is not walked is not known.
                look(None, done, 1.0);
                return self.find(b);
            };
            match self.mesh.exit(here, from, a, b) {
                Exit::Ends => {
                    look(t, done, 1.0);
                    return t;
                }
                Exit::Through(side, s) => {
                    let s = s.clamp(done, 1.0);
                    look(t, done, s);
                    done = s;
                    from = here;
                    t = Some(self.mesh.tris[here as usize].n[side]).filter(|n| *n != NONE);
                }
                Exit::Lost => {
                    // Through a corner: go on just behind it.
                    let next = done + 0.1 / len;
                    if next >= 1.0 {
                        return t;
                    }
                    done = next;
                    from = NONE;
                    t = self.find(lerp(a, b, next));
                }
            }
        }
        look(None, done, 1.0);
        self.find(b)
    }
}
