// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! What waves do to the boat: how much they throw it about, and how much
//! speed they cost.
//!
//! A small boat follows the water it lies on. That goes up and down with an
//! acceleration of `height * w^2 / 4` (root mean square, `w` the waves' angular
//! frequency), which in g is `pi / 2` times their steepness, height by length: a
//! short 1.5 m sea is rough and a long one of the same height is not. Heading
//! into the waves the boat meets them more often (`w` grows by the Doppler
//! shift), running before them less. Waves much shorter than the boat do little.

use super::weather::{Degrees, Field};

const G: f64 = 9.81;
/// How far a boat of this size reaches over waves, metres.
const BOAT_M: f64 = 10.0;
/// Boat speed for how often it meets waves, m/s.
const SPEED: f64 = 2.8;
/// Motion in g that begins to count, and that is plainly rough. (Limits in use
/// for ships: 0.05 for passengers, 0.1 for work with the head, 0.2 for any.)
const FELT: f64 = 0.05;
pub const ROUGH: f64 = 0.10;
/// It counts no more from there on.
const WORST: f64 = 2.0;
/// The rolling of waves on the beam, beside going up and down.
const ROLL: f64 = 0.5;
/// Speed lost to waves from ahead, a metre of them: under engine all of it. The
/// polar has the waves that go with the wind in it: sails lose for higher ones only.
const ENGINE_LOSES: f64 = 0.06;
const SAIL_LOSES: f64 = 0.10;
const MOST_LOST: f64 = 0.35;
/// Height of the waves that go with a wind along some 50 km of water, metres for each
/// m/s (JONSWAP).
const USUAL: f64 = 0.114;
/// Motion a metre of steep waves makes; longer waves cost less speed.
const STEEP: f64 = 0.05;

/// Kept as whole numbers: gusts (m/s), height (m), motion on the beam (g), and
/// where the waves come from, as long as the boat's speed is to theirs.
pub struct Sea(Field<i16, 5>);
const KEPT: [f32; 5] = [100.0, 1000.0, 10_000.0, 10_000.0, 10_000.0];

/// The sea at a place.
pub struct Waves([f64; 5]);

/// What the boat has of it on its course.
#[derive(Clone, Copy, Debug)]
pub struct Felt {
    pub gust_kn: f64,
    pub wave_m: f64,
    /// g.
    pub motion: f64,
    /// The part of its speed it keeps.
    pub keeps_sail: f64,
    pub keeps_engine: f64,
}

impl Default for Felt {
    fn default() -> Felt {
        Felt {
            gust_kn: 0.0,
            wave_m: 0.0,
            motion: 0.0,
            keeps_sail: 1.0,
            keeps_engine: 1.0,
        }
    }
}

impl Felt {
    /// 0: smooth, 1: rough, and beyond.
    pub fn rough(&self) -> f64 {
        ((self.motion - FELT) / (ROUGH - FELT)).clamp(0.0, WORST)
    }
}

/// Motion on the beam but for the rolling, g, and the boat's speed by the waves'.
fn moves(height: f64, period: f64) -> (f64, f64) {
    if !(height > 0.0 && period > 0.5) {
        return (0.0, 0.0);
    }
    let w = std::f64::consts::TAU / period;
    let long = G * period * period / std::f64::consts::TAU;
    let follows = 1.0 / (1.0 + 2.0 * (BOAT_M / long).powi(2));
    // Slow heaving makes seasick more than its acceleration says.
    let high = 0.75 + height / 4.0;
    let motion = height / 4.0 * w * w / G * follows * high;
    (motion.min(1.0), (w * SPEED / G).min(1.0))
}

impl Sea {
    /// Little-endian `f32`, NaN where not known: gusts m/s, wave height m, period s,
    /// and degrees the waves come from. Empty: none.
    pub fn from_degrees(grid: Degrees, [gust, height, period, from]: [&[u8]; 4]) -> Option<Sea> {
        let n = grid.size[0]
            .checked_mul(grid.size[1])?
            .checked_mul(grid.times.len())?;
        if [gust, height, period, from]
            .iter()
            .any(|b| !b.is_empty() && b.len() != 4 * n)
        {
            return None;
        }
        let read = |b: &[u8], i: usize| {
            let v = b
                .get(4 * i..4 * i + 4)
                .map_or(0.0, |b| f32::from_le_bytes([b[0], b[1], b[2], b[3]]));
            f64::from(if v.is_nan() { 0.0 } else { v })
        };
        let field = Field::from_degrees(
            grid,
            |i| {
                let (motion, by) = moves(read(height, i), read(period, i));
                let (east, north) = read(from, i).to_radians().sin_cos();
                let all = [
                    read(gust, i),
                    read(height, i),
                    motion,
                    east * by,
                    -north * by,
                ];
                all.map(|v| v as f32)
            },
            |v| std::array::from_fn(|k| (v[k] * KEPT[k]).round() as i16),
        )?;
        Some(Sea(field))
    }

    pub fn at(&self, p: super::P, t: f64) -> Option<Waves> {
        let v = self.0.at(p, t)?;
        Some(Waves(std::array::from_fn(|k| v[k] / f64::from(KEPT[k]))))
    }
}

impl Waves {
    /// Going `on` (a unit long), in so much wind, m/s.
    pub fn on(&self, on: [f64; 2], wind: f64) -> Felt {
        let [gust, height, still, x, y] = self.0;
        let gust_kn = gust * 3600.0 / 1852.0;
        if height <= 0.0 {
            return Felt {
                gust_kn,
                ..Felt::default()
            };
        }
        let meets = x * on[0] + y * on[1];
        let ahead = (meets / super::length(x, y).max(1e-6)).clamp(-1.0, 1.0);
        let motion = still * ((1.0 + meets).powi(2) + ROLL * (1.0 - ahead * ahead));
        let steep = (still / (STEEP * height)).clamp(0.3, 1.3) * (1.0 + ahead) / 2.0;
        let keeps = |lost: f64| 1.0 - (lost * steep).clamp(0.0, MOST_LOST);
        Felt {
            gust_kn,
            wave_m: height,
            motion,
            keeps_sail: keeps(SAIL_LOSES * (height - USUAL * wind).max(0.0)),
            keeps_engine: keeps(ENGINE_LOSES * height),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Waves of a height and period from the north, and the boat going there.
    fn north(height: f64, period: f64) -> Waves {
        let (motion, by) = moves(height, period);
        Waves([0.0, height, motion, 0.0, -by])
    }
    const UP: [f64; 2] = [0.0, -1.0];
    const ACROSS: [f64; 2] = [1.0, 0.0];
    const DOWN: [f64; 2] = [0.0, 1.0];

    #[test]
    fn steep_waves_are_rough_and_long_ones_are_not() {
        let short = north(1.5, 4.5).on(UP, 10.0);
        let long = north(1.5, 9.0).on(UP, 10.0);
        assert!(short.motion > ROUGH && short.rough() > 1.0, "{short:?}");
        assert!(long.motion < FELT && long.rough() == 0.0, "{long:?}");
        // A ripple does not move the boat, however steep.
        assert!(north(0.2, 1.5).on(UP, 5.0).rough() == 0.0);
    }

    #[test]
    fn worse_ahead_than_on_the_beam_than_behind() {
        let [up, across, down] = [UP, ACROSS, DOWN].map(|c| north(1.5, 4.5).on(c, 0.0));
        assert!(up.motion > across.motion && across.motion > 2.0 * down.motion);
        assert!(up.keeps_engine < across.keeps_engine && down.keeps_engine > 0.99);
        assert!(up.keeps_sail < up.keeps_engine);
    }

    #[test]
    fn sails_lose_nothing_to_waves_the_polar_knows() {
        let usual = north(1.1, 4.0).on(UP, 10.0);
        assert_eq!(usual.keeps_sail, 1.0);
        assert!(usual.keeps_engine < 0.97 && usual.keeps_engine > 0.9);
        assert!(north(2.5, 5.0).on(UP, 10.0).keeps_sail < 0.9);
    }
}
