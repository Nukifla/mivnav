// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! Exact squared distance to the nearest blocked cell over a row-major mask:
//! the basis of the fine search's soft shallow-water preference
//! (`routing::artifact::search`) and of a portal's `min_horizontal_width`
//! (`crate::mivnav::portals`).
//!
//! Felzenszwalb–Huttenlocher two-pass parabola-envelope transform ("Distance
//! Transforms of Sampled Functions", 2012): exact and O(cols·rows), one pass
//! down every column, then one across every row of that result.
//!
//! Cells are square, so this works in cell units and [`DistanceField::dist_m`]
//! converts to metres at read time.

/// Squared distance (in cell units) from every cell to the nearest blocked
/// cell.
pub(crate) struct DistanceField {
    cols: u32,
    rows: u32,
    dist2_cells: Vec<f64>,
}

impl DistanceField {
    /// `None` when nothing is blocked at all, so the caller can skip the soft
    /// preference instead of paying for the pass.
    ///
    /// `blocked` is row-major, `cols * rows` entries. A short slice reads as
    /// free past its end, and entries past `cols * rows` are ignored.
    pub(crate) fn from_blocked(cols: u32, rows: u32, blocked: &[bool]) -> Option<DistanceField> {
        let (cols, rows) = (cols as usize, rows as usize);
        if cols == 0 || rows == 0 || !blocked.iter().take(cols * rows).any(|&b| b) {
            return None;
        }

        // A finite stand-in for "infinitely far", not `f64::INFINITY`: the
        // transform subtracts two samples, and `INFINITY - INFINITY` is NaN.
        // Any value above the largest possible squared distance on this grid
        // compares the same way.
        let sentinel = (cols * cols + rows * rows) as f64 + 1.0;

        // Column pass: transform each column (varying y) independently.
        let mut column_passed = vec![0.0f64; cols * rows];
        let mut col_buf = vec![0.0f64; rows];
        for x in 0..cols {
            for y in 0..rows {
                col_buf[y] = if blocked.get(y * cols + x).copied().unwrap_or(false) {
                    0.0
                } else {
                    sentinel
                };
            }
            let d = distance_transform_1d(&col_buf, sentinel);
            for y in 0..rows {
                column_passed[y * cols + x] = d[y];
            }
        }

        // Row pass: transform each row of the column pass's own output.
        let mut dist2_cells = vec![0.0f64; cols * rows];
        let mut row_buf = vec![0.0f64; cols];
        for y in 0..rows {
            row_buf.copy_from_slice(&column_passed[y * cols..(y + 1) * cols]);
            let d = distance_transform_1d(&row_buf, sentinel);
            dist2_cells[y * cols..(y + 1) * cols].copy_from_slice(&d);
        }

        Some(DistanceField {
            cols: cols as u32,
            rows: rows as u32,
            dist2_cells,
        })
    }

    /// Ground metres from grid cell `(x, y)` to the nearest blocked cell. Out
    /// of range reads as `0.0`: off-grid is blocked.
    pub(crate) fn dist_m(&self, x: i32, y: i32, cell_size_m: f64) -> f64 {
        if x < 0 || y < 0 || x as u32 >= self.cols || y as u32 >= self.rows {
            return 0.0;
        }
        let dist2 = self.dist2_cells[(y as u32 * self.cols + x as u32) as usize];
        dist2.sqrt() * cell_size_m
    }
}

/// One dimension of the Felzenszwalb–Huttenlocher transform: given sampled
/// values `f` (0.0 at a source, `sentinel` elsewhere, or any other sampled
/// function), returns `d[q] = min over p of (q-p)^2 + f[p]` for every `q`: the
/// lower envelope of upward parabolas, one rooted at each sample, found in one
/// left-to-right sweep plus one reconstruction pass, O(n).
fn distance_transform_1d(f: &[f64], sentinel: f64) -> Vec<f64> {
    let n = f.len();
    if n == 0 {
        return Vec::new();
    }
    if n == 1 {
        return vec![f[0]];
    }

    // v[k]: the sample index owning the k-th parabola of the lower envelope,
    // left to right. z[k]: the x-coordinate where the k-th and (k+1)-th
    // parabolas cross; z[0] = -sentinel, and the sentinel after the last
    // written entry stands in for +infinity.
    let mut v = vec![0usize; n];
    let mut z = vec![0.0f64; n + 1];
    let mut k = 0usize;
    v[0] = 0;
    z[0] = -sentinel;
    z[1] = sentinel;

    for q in 1..n {
        loop {
            let vk = v[k];
            let s = ((f[q] + (q * q) as f64) - (f[vk] + (vk * vk) as f64))
                / (2.0 * q as f64 - 2.0 * vk as f64);
            if s <= z[k] {
                // This parabola is shadowed by an earlier one: drop it and
                // retry against the one before. Never with `k == 0`: `z[0] =
                // -sentinel` and `s` is always finite.
                k -= 1;
                continue;
            }
            k += 1;
            v[k] = q;
            z[k] = s;
            z[k + 1] = sentinel;
            break;
        }
    }

    let mut d = vec![0.0f64; n];
    let mut k = 0usize;
    for (q, slot) in d.iter_mut().enumerate() {
        while z[k + 1] < q as f64 {
            k += 1;
        }
        let vk = v[k];
        let dq = q as f64 - vk as f64;
        *slot = dq * dq + f[vk];
    }
    d
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A `cols`×`rows` field with `blocked_cells` blocked.
    fn field(cols: u32, rows: u32, blocked_cells: &[(u32, u32)]) -> Option<DistanceField> {
        let mut blocked = vec![false; (cols * rows) as usize];
        for &(x, y) in blocked_cells {
            blocked[(y * cols + x) as usize] = true;
        }
        DistanceField::from_blocked(cols, rows, &blocked)
    }

    #[test]
    fn all_free_grid_has_no_field() {
        assert!(field(5, 5, &[]).is_none());
    }

    #[test]
    fn distance_from_a_single_blocked_cell_matches_known_offsets() {
        // 7x7, one blocked cell dead centre at (3,3).
        let field = field(7, 7, &[(3, 3)]).expect("one blocked cell");
        let d2 = |x: u32, y: u32| field.dist2_cells[(y * field.cols + x) as usize];

        assert_eq!(d2(3, 3), 0.0, "the blocked cell itself");
        assert_eq!(d2(4, 3), 1.0, "one cell east");
        assert_eq!(d2(3, 2), 1.0, "one cell north");
        assert_eq!(d2(4, 4), 2.0, "one cell diagonally (sqrt(2))");
        assert_eq!(d2(5, 3), 4.0, "two cells east");
        assert_eq!(d2(5, 4), 5.0, "sqrt(5): two east, one south");
        assert_eq!(d2(0, 0), 18.0, "far corner: 3 east + 3 south = sqrt(18)");
    }

    #[test]
    fn distance_from_a_blocked_row_grows_linearly_away_from_it() {
        // 5 wide, 9 tall, row y=4 (the middle) entirely blocked, like a
        // straight coastline. Distance perpendicular to it should grow
        // linearly, whatever x is.
        let blocked: Vec<(u32, u32)> = (0..5).map(|x| (x, 4)).collect();
        let field = field(5, 9, &blocked).expect("a blocked row");
        for x in 0..5 {
            for dy in 0..=4u32 {
                let north = field.dist_m(x as i32, 4 - dy as i32, 1.0);
                let south = field.dist_m(x as i32, 4 + dy as i32, 1.0);
                assert_eq!(north, dy as f64, "north side, x={x}, dy={dy}");
                assert_eq!(south, dy as f64, "south side, x={x}, dy={dy}");
            }
        }
    }

    #[test]
    fn dist_m_applies_the_cell_size_and_treats_off_grid_as_boundary() {
        let field = field(3, 3, &[(1, 1)]).unwrap();
        assert_eq!(field.dist_m(1, 1, 10.0), 0.0);
        assert_eq!(field.dist_m(0, 1, 10.0), 10.0);
        assert_eq!(
            field.dist_m(-1, 1, 10.0),
            0.0,
            "off-grid reads as at the boundary"
        );
        assert_eq!(
            field.dist_m(99, 1, 10.0),
            0.0,
            "off-grid reads as at the boundary"
        );
    }
}
