// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! A minimal disjoint-set (union-find), for `derive::aid_group` (grouping
//! multi-part aids to navigation).
//!
//! Path halving plus deterministic min-root union: the smaller index always
//! becomes a group's root, so the result depends only on the union calls.

/// Element counts must fit `u32` (`new` asserts it).
pub(crate) struct UnionFind {
    parent: Vec<u32>,
}

impl UnionFind {
    pub(crate) fn new(n: usize) -> UnionFind {
        assert!(
            n <= u32::MAX as usize,
            "UnionFind: {n} elements do not fit u32"
        );
        UnionFind {
            parent: (0..n as u32).collect(),
        }
    }

    pub(crate) fn find(&mut self, x: usize) -> usize {
        let mut x = x as u32;
        while self.parent[x as usize] != x {
            self.parent[x as usize] = self.parent[self.parent[x as usize] as usize]; // path halving
            x = self.parent[x as usize];
        }
        x as usize
    }

    pub(crate) fn union(&mut self, a: usize, b: usize) {
        let (ra, rb) = (self.find(a), self.find(b));
        if ra != rb {
            // The larger root always attaches under the smaller, so a group's
            // final root is its smallest member, independent of union order.
            self.parent[ra.max(rb)] = ra.min(rb) as u32;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn union_joins_and_find_agrees() {
        let mut uf = UnionFind::new(5);
        uf.union(0, 1);
        uf.union(1, 2);
        assert_eq!(uf.find(0), uf.find(2));
        assert_ne!(uf.find(0), uf.find(3));
    }

    #[test]
    fn min_root_wins_regardless_of_union_order() {
        let mut uf = UnionFind::new(4);
        uf.union(3, 1);
        uf.union(1, 2);
        assert_eq!(uf.find(3), 1);
        assert_eq!(uf.find(2), 1);

        let mut reordered = UnionFind::new(4);
        reordered.union(1, 2);
        reordered.union(3, 1);
        assert_eq!(reordered.find(3), 1);
        assert_eq!(reordered.find(2), 1);
    }

    #[test]
    fn singletons_are_their_own_root() {
        let mut uf = UnionFind::new(3);
        assert_eq!(uf.find(0), 0);
        assert_eq!(uf.find(1), 1);
        assert_eq!(uf.find(2), 2);
    }

    #[test]
    fn a_repeated_union_is_a_no_op() {
        let mut uf = UnionFind::new(2);
        uf.union(0, 1);
        uf.union(0, 1);
        uf.union(1, 0);
        assert_eq!(uf.find(0), uf.find(1));
    }
}
