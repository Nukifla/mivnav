// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! How fast the boat sails where, when and which way: a forecast of the wind
//! and the boat's polar. Water costs what it costs in still air times
//! [`Weather::slowness`], which is never below 1, so all that holds because
//! no metre costs less than a metre still does.

use std::sync::Arc;

use rayon::prelude::*;

use super::sea::{self, Felt, Sea};
use super::{dist, length, lerp, P};
use crate::coords::{lat_lon_to_world, worldy_to_lat};

const KN: f64 = 1852.0 / 3600.0;
/// Rows of the speed table: wind up to so many knots, one row each.
const WINDS: usize = 60;
/// Columns: the cosine of the wind's angle to the bow, from -1 to 1.
const ANGLES: usize = 96;
/// The wind is looked at this often along a leg, metres.
const LOOK_M: f64 = 6000.0;
/// The same for a leg under sail as it lies, where a few degrees matter.
const LOOK_SAIL_M: f64 = 2000.0;
/// A tack is work besides the time it takes: it counts so many times more for
/// each step of comfort wanted ([`Around::comfort`]).
const TACK_WORK: f64 = 2.0;
/// A boat headed by the wind on a leg bears off and tacks. That takes this much
/// longer than boards laid well.
const HEADED: f64 = 1.2;
const HOUR: f64 = 3600.0;

/// Something over a box, `[time][row][column]`, rows evenly apart in world units.
pub struct Field<T, const N: usize> {
    /// World position of the first column and row, and units between them.
    origin: P,
    step: P,
    size: [usize; 2],
    /// Seconds, ascending.
    times: Vec<f64>,
    /// Per hour since the first time, the last step not after it.
    hours: Vec<u32>,
    values: Vec<[T; N]>,
}

/// m/s towards east and south, as the world's axes run. NaN: not known.
pub type Wind = Field<f32, 2>;
/// How the water itself moves, as [`Wind`].
pub type Current = Field<f32, 2>;

/// A grid in degrees: `at` its south-west corner, the first row in the south.
#[derive(Clone)]
pub struct Degrees {
    pub at: P,
    pub by: P,
    /// Columns, rows.
    pub size: [usize; 2],
    pub times: Vec<f64>,
}

impl Degrees {
    fn len(&self) -> Option<usize> {
        self.size[0]
            .checked_mul(self.size[1])?
            .checked_mul(self.times.len())
    }
}

/// The `i`th of little-endian `f32`s.
fn value(b: &[u8], i: usize) -> f32 {
    f32::from_le_bytes([b[4 * i], b[4 * i + 1], b[4 * i + 2], b[4 * i + 3]])
}

impl<T: Copy + Into<f64>, const N: usize> Field<T, N> {
    /// `size`: columns, rows. `None` when the parts do not fit together.
    pub fn new(
        origin: P,
        step: P,
        size: [usize; 2],
        times: Vec<f64>,
        values: Vec<[T; N]>,
    ) -> Option<Self> {
        let fits = size[0] > 1
            && size[1] > 1
            && times.len() > 1
            && times.windows(2).all(|t| t[0] < t[1])
            && values.len() == size[0] * size[1] * times.len()
            && step.iter().all(|s| *s > 0.0);
        if !fits {
            return None;
        }
        let long = times[times.len() - 1] - times[0];
        let hours = (0..=(long / HOUR) as usize)
            .map(|h| {
                let t = times[0] + h as f64 * HOUR;
                (times.partition_point(|x| *x <= t) - 1) as u32
            })
            .collect();
        Some(Field {
            origin,
            step,
            size,
            times,
            hours,
            values,
        })
    }

    /// `at_point`: the values at a point of the grid; `kept`: how they are kept.
    pub(super) fn from_degrees(
        grid: Degrees,
        at_point: impl Fn(usize) -> [f32; N],
        kept: impl Fn([f32; N]) -> [T; N],
    ) -> Option<Self> {
        let Degrees {
            at,
            by,
            size: [nx, ny],
            times,
        } = grid;
        if !(nx > 1 && ny > 1 && by[0] > 0.0 && by[1] > 0.0) {
            return None;
        }
        let world = |lon: f64, lat: f64| {
            let w = lat_lon_to_world(lat, lon);
            [w.x as f64, w.y as f64]
        };
        let north = at[1] + by[1] * (ny - 1) as f64;
        let nw = world(at[0], north);
        let y0 = world(at[0], at[1])[1];
        // Every column is as wide as the first: this may run past the date line.
        let wide = world(at[0] + by[0], north)[0] - nw[0];
        let step = [wide, (y0 - nw[1]) / (ny - 1) as f64];
        // Rows evenly apart in the world lie between those of the forecast.
        let rows: Vec<(usize, f32)> = (0..ny)
            .map(|y| {
                let lat = worldy_to_lat((nw[1] + step[1] * y as f64).round() as i32);
                let r = ((lat - at[1]) / by[1]).clamp(0.0, (ny - 1) as f64);
                let i = (r as usize).min(ny - 2);
                (i, (r - i as f64) as f32)
            })
            .collect();
        let mut values = Vec::with_capacity(nx * ny * times.len());
        for t in 0..times.len() {
            for &(r, f) in &rows {
                for x in 0..nx {
                    let i = (t * ny + r) * nx + x;
                    let (lo, hi) = (at_point(i), at_point(i + nx));
                    values.push(kept(std::array::from_fn(|k| lo[k] * (1.0 - f) + hi[k] * f)));
                }
            }
        }
        Field::new(nw, step, [nx, ny], times, values)
    }

    /// What it is at `p` at time `t`, `None` where or when it is not known.
    pub fn at(&self, p: P, t: f64) -> Option<[f64; N]> {
        let since = t - self.times[0];
        if since < 0.0 || t >= self.times[self.times.len() - 1] {
            return None;
        }
        let mut i = self.hours[((since / HOUR) as usize).min(self.hours.len() - 1)] as usize;
        while self.times[i + 1] <= t {
            i += 1;
        }
        let later = (t - self.times[i]) / (self.times[i + 1] - self.times[i]);
        let g = [0, 1].map(|k| (p[k] - self.origin[k]) / self.step[k]);
        let [nx, ny] = self.size;
        if !(g[0] >= 0.0 && g[1] >= 0.0 && g[0] < (nx - 1) as f64 && g[1] < (ny - 1) as f64) {
            return None;
        }
        let (x, y) = (g[0] as usize, g[1] as usize);
        let (fx, fy) = (g[0] - x as f64, g[1] - y as f64);
        let mut out = [0.0; N];
        for (step, wt) in [(i, 1.0 - later), (i + 1, later)] {
            let row = (step * ny + y) * nx + x;
            for (at, w) in [
                (row, (1.0 - fx) * (1.0 - fy)),
                (row + 1, fx * (1.0 - fy)),
                (row + nx, (1.0 - fx) * fy),
                (row + nx + 1, fx * fy),
            ] {
                for (sum, v) in out.iter_mut().zip(self.values[at]) {
                    *sum += w * wt * v.into();
                }
            }
        }
        (!out[0].is_nan()).then_some(out)
    }
}

impl Field<f32, 2> {
    /// `u` towards east and `v` north, little-endian `f32`.
    pub fn flowing(grid: Degrees, u: &[u8], v: &[u8]) -> Option<Self> {
        let n = grid.len()?;
        if u.len() != 4 * n || v.len() != 4 * n {
            return None;
        }
        Field::from_degrees(grid, |i| [value(u, i), -value(v, i)], |v| v)
    }

    fn strongest_kn(&self) -> f64 {
        let speed = |v: &[f32; 2]| length(f64::from(v[0]), f64::from(v[1]));
        let known = self.values.iter().map(speed).filter(|v| !v.is_nan());
        known.fold(0.0, f64::max) / KN
    }
}

/// Boat speed by true wind speed and angle, knots.
pub struct Polar {
    pub winds_kn: Vec<f64>,
    /// Degrees off the bow, ascending, up to 180.
    pub angles: Vec<f64>,
    /// `[wind][angle]`.
    pub speeds_kn: Vec<Vec<f64>>,
}

impl Polar {
    /// `None` when it is not one: angles up to 180, both ascending from above
    /// zero (angles from zero), a speed for every pair.
    pub fn new(winds_kn: Vec<f64>, angles: Vec<f64>, speeds_kn: Vec<Vec<f64>>) -> Option<Polar> {
        let up = |v: &[f64]| v.len() > 1 && v.windows(2).all(|w| w[0] < w[1]);
        let good = up(&winds_kn)
            && winds_kn[0] > 0.0
            && up(&angles)
            && angles[0] >= 0.0
            && angles.last().is_some_and(|a| *a == 180.0)
            && speeds_kn.len() == winds_kn.len()
            && speeds_kn.iter().all(|r| r.len() == angles.len())
            && speeds_kn
                .iter()
                .flatten()
                .all(|v| v.is_finite() && *v >= 0.0);
        good.then_some(Polar {
            winds_kn,
            angles,
            speeds_kn,
        })
    }

    /// Under sail at `angle` degrees off the wind: straight there.
    pub fn speed_kn(&self, wind_kn: f64, angle: f64) -> f64 {
        let row = |i: usize| between(&self.angles, &self.speeds_kn[i], angle);
        let (first, last) = (self.winds_kn[0], self.winds_kn.len() - 1);
        if wind_kn <= first {
            return row(0) * wind_kn / first;
        }
        let i = self.winds_kn.partition_point(|w| *w <= wind_kn);
        if i > last {
            return row(last);
        }
        let (lo, hi) = (self.winds_kn[i - 1], self.winds_kn[i]);
        let f = (wind_kn - lo) / (hi - lo);
        row(i - 1) * (1.0 - f) + row(i) * f
    }

    /// Cosines of the angles that gain most to windward and to leeward.
    fn boards(&self, wind_kn: f64) -> [f64; 2] {
        let gains = |way: f64| {
            let gain = |a: &f64| self.speed_kn(wind_kn, *a) * a.to_radians().cos() * way;
            let all = (0..=360).map(|i| f64::from(i) / 2.0);
            let best = all.max_by(|a, b| gain(a).total_cmp(&gain(b)));
            best.unwrap_or(90.0).to_radians().cos()
        };
        [gains(1.0), gains(-1.0)]
    }

    /// Made good towards `angle`, by tacks or gybes where that is faster than
    /// straight there.
    fn made_good_kn(&self, wind_kn: f64) -> impl Fn(f64) -> f64 {
        let tips: Vec<P> = (0..=180)
            .map(|a| {
                let (s, c) = f64::from(a).to_radians().sin_cos();
                let v = self.speed_kn(wind_kn, f64::from(a));
                [v * s, v * c]
            })
            .collect();
        // Some of the boat's courses, on either side of the wind.
        let some: Vec<P> = tips.into_iter().step_by(3).collect();
        let both: Vec<P> = some.iter().flat_map(|t| [*t, [-t[0], t[1]]]).collect();
        move |angle: f64| {
            let (s, c) = angle.to_radians().sin_cos();
            // Some time on one, the rest on another: how far along `angle` does
            // an hour get at most?
            let mut best = 0.0f64;
            let off = |v: P| v[0] * c - v[1] * s;
            let on = |v: P| v[0] * s + v[1] * c;
            for &a in both.iter().filter(|a| off(**a) >= 0.0) {
                for &b in &both {
                    let (x, y) = (off(a), off(b));
                    if y <= 0.0 && x - y > 1e-9 {
                        let f = x / (x - y);
                        best = best.max(on(a) * (1.0 - f) + on(b) * f);
                    }
                }
            }
            best
        }
    }
}

/// `ys` at `x`, between the `xs`; from 0 at 0 before the first.
fn between(xs: &[f64], ys: &[f64], x: f64) -> f64 {
    let i = xs.partition_point(|v| *v <= x);
    if i == 0 {
        return ys[0] * x / xs[0].max(1e-9);
    }
    if i == xs.len() {
        return ys[i - 1];
    }
    let f = (x - xs[i - 1]) / (xs[i] - xs[i - 1]);
    ys[i - 1] * (1.0 - f) + ys[i] * f
}

/// Under engine, and what turning costs.
#[derive(Clone, Copy, Debug)]
pub struct Handling {
    pub motor_kn: f64,
    /// The engine is used when the sails make less than this towards where
    /// the boat goes.
    pub motor_below_kn: f64,
    /// What a tack or a gybe costs, seconds.
    pub tack_s: f64,
    /// What starting the engine counts, seconds. No time is lost by it, but
    /// short runs wear a diesel: one long run is better than two.
    pub start_s: f64,
    /// An hour under engine counts as so many: 1 when it is as good as one
    /// under sail.
    pub engine_hour: f64,
    /// Knots of wind to stay out of, on any course and against it. Water with
    /// more is not closed, only dear: there may be no other way.
    pub most_kn: f64,
    pub most_beating_kn: f64,
}

/// Water with too much wind counts so many times more, all of it from
/// [`WORSE_KN`] over the limit on.
const TOO_MUCH: f64 = 5.0;
const WORSE_KN: f64 = 2.0;
/// The same for waves, metres.
const WORSE_M: f64 = 0.5;
/// Closer to the wind than this, the boat beats: cosine of 60 degrees.
const BEATING: f64 = 0.5;

/// Straight there by engine where tacking would do is this many times worse.
/// (It may be faster. But it is a sailing boat.)
const RELUCTANT: f64 = 1.5;
/// So much of the strongest current, knots, a boat may be carried by without
/// it counting less.
const CARRIED_KN: f64 = 1.0;
/// A current across the boat this weak, m/s, does not turn it.
const NO_DRIFT: f64 = 0.02;
/// Slower than this, knots, no boat is reckoned to be.
const DRIFT_KN: f64 = 0.2;
/// Tacking is worth a thought when it is this much faster than straight on.
const TACKS_PAY: f64 = 1.02;

/// How a leg is sailed.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum By {
    /// Not decided: as if tacking, or by engine, whichever it would be there.
    Either,
    Sail,
    Engine,
}

/// Which side the wind comes in over.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Side {
    Port,
    Starboard,
    /// Under sail, for all one knows: there is no forecast.
    Unknown,
    Engine,
}

pub type Row = [f32; ANGLES + 1];

/// One wind speed, by angle.
#[derive(Clone)]
struct Speeds {
    /// How many times longer than at the best speed a metre takes, tacking
    /// where that is faster …
    good: Row,
    /// … the same under sail alone, and straight on under sail.
    made: Row,
    sail: Row,
    /// Cosines of the best angles for tacking and for gybing.
    boards: [f64; 2],
}

/// What the forecast knows of the sea, and what of it is wanted.
#[derive(Clone)]
pub struct Around {
    pub sea: Option<Arc<Sea>>,
    pub current: Option<Arc<Current>>,
    /// How much longer an hour in rough water counts: 0 not at all.
    pub comfort: f64,
    /// Gusts, knots, and wave height, metres, to stay out of: as [`Handling::most_kn`].
    pub most_gust_kn: f64,
    pub most_wave_m: f64,
}

impl Default for Around {
    fn default() -> Around {
        Around {
            sea: None,
            current: None,
            comfort: 0.0,
            most_gust_kn: f64::INFINITY,
            most_wave_m: f64::INFINITY,
        }
    }
}

/// The boat somewhere on a leg.
struct Spot {
    course: Course,
    felt: Felt,
    /// Where the leg goes, a unit long.
    on: P,
    /// m/s: the wind over the water, and the current along the leg and across it.
    wind: [f64; 2],
    drift: [f64; 2],
}

/// A leg, as it is gone.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
struct Gone {
    /// [`Weather::slowness`].
    counts: f64,
    /// Seconds.
    takes: f64,
    /// Seconds, longer for rough water and too much of anything.
    worth: f64,
}

/// All that decides how fast the boat is. Cheap to copy.
#[derive(Clone)]
pub struct Weather {
    wind: Arc<Wind>,
    speeds: Arc<Vec<Speeds>>,
    unknown: f64,
    /// Metres a second no metre is sailed faster than.
    best: f64,
    /// When the boat leaves, in the wind's time.
    depart: f64,
    tack_s: f64,
    start_s: f64,
    /// Slowness under engine, and that of sails that make so little that the
    /// engine is used.
    motor: f64,
    engine_hour: f64,
    limit: f64,
    /// Most wind in knots: on any course, and beating.
    most: [f64; 2],
    around: Around,
}

/// The wind on a course.
#[derive(Clone, Copy)]
struct Course {
    /// Where in [`Weather::speeds`]: row and column.
    at: [f64; 2],
    side: Side,
}

/// One leg of a finished line.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Sailed {
    /// Seconds after leaving when the boat is at its end.
    pub until: f64,
    /// Wind half way: knots, and degrees off the bow, starboard above zero.
    pub wind: Option<(f64, f64)>,
    /// `None`: no forecast.
    pub most: Option<Most>,
}

/// The most of everything on a leg, or on a way.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Most {
    /// Knots; gusts only if they are known, 0 if not.
    pub wind_kn: f64,
    pub gust_kn: f64,
    /// More than wanted, of either.
    pub too_windy: bool,
    /// Metres, and more than wanted. 0: none known.
    pub wave_m: f64,
    pub too_high: bool,
    /// Seconds in [`sea::ROUGH`] water.
    pub rough_s: f64,
}

impl Most {
    /// Of both, one after the other.
    pub fn and(self, b: Most) -> Most {
        Most {
            wind_kn: self.wind_kn.max(b.wind_kn),
            gust_kn: self.gust_kn.max(b.gust_kn),
            too_windy: self.too_windy || b.too_windy,
            wave_m: self.wave_m.max(b.wave_m),
            too_high: self.too_high || b.too_high,
            rough_s: self.rough_s + b.rough_s,
        }
    }
}

impl Weather {
    /// `plan_kn`: the speed where there is no forecast. `depart`: seconds, as
    /// the wind's times.
    pub fn new(wind: Wind, polar: &Polar, by: Handling, plan_kn: f64, depart: f64) -> Weather {
        Weather::with(wind, Around::default(), polar, by, plan_kn, depart)
    }

    /// [`Self::new`], in more than wind.
    pub fn with(
        wind: Wind,
        around: Around,
        polar: &Polar,
        by: Handling,
        plan_kn: f64,
        depart: f64,
    ) -> Weather {
        // The wind the sails feel is that over the water, which may run against it.
        let runs = around.current.as_ref().map_or(0.0, |c| c.strongest_kn());
        let rows = ((wind.strongest_kn() + runs).ceil() as usize + 1).min(WINDS);
        let angle = |i: usize| (i as f64 / ANGLES as f64 * 2.0 - 1.0).acos().to_degrees();
        let table: Vec<(Vec<f64>, Vec<f64>)> = (0..=rows)
            .into_par_iter()
            .map(|kn| {
                let good = polar.made_good_kn(kn as f64);
                (0..=ANGLES)
                    .map(|i| (good(angle(i)), polar.speed_kn(kn as f64, angle(i))))
                    .unzip()
            })
            .collect();
        let fastest = table.iter().flat_map(|t| &t.0).copied();
        // A strong current in one narrow place must not make the search think the
        // whole way might be so fast: that makes it slow.
        let best = fastest.fold(plan_kn.max(by.motor_kn), f64::max) + runs.min(CARRIED_KN);
        let speeds = table.iter().enumerate().map(|(kn, (good, sails))| {
            let mut s = Speeds {
                good: [0.0; ANGLES + 1],
                made: [0.0; ANGLES + 1],
                sail: [0.0; ANGLES + 1],
                boards: polar.boards(kn as f64),
            };
            for i in 0..=ANGLES {
                let slow = |v: f64| (best / v.max(DRIFT_KN)) as f32;
                (s.made[i], s.sail[i]) = (slow(good[i]), slow(sails[i]));
                let engine = good[i] < by.motor_below_kn;
                s.good[i] = slow(if engine {
                    by.motor_kn / by.engine_hour
                } else {
                    good[i]
                });
            }
            s
        });
        Weather {
            speeds: Arc::new(speeds.collect()),
            wind: Arc::new(wind),
            unknown: best / plan_kn,
            best: best * KN,
            depart,
            tack_s: by.tack_s,
            start_s: by.start_s,
            motor: best / by.motor_kn,
            engine_hour: by.engine_hour,
            limit: best / by.motor_below_kn.max(DRIFT_KN),
            most: [by.most_kn, by.most_beating_kn.min(by.most_kn)],
            around,
        }
    }

    /// The same for a boat that leaves at another time.
    pub fn leaving(&self, depart: f64) -> Weather {
        Weather {
            depart,
            ..self.clone()
        }
    }

    #[cfg(test)]
    pub(super) fn set_engine(&mut self, below_kn: f64, start_s: f64) {
        self.limit = self.best / KN / below_kn;
        self.start_s = start_s;
    }

    /// Seconds `metres` take at the best speed.
    pub fn seconds(&self, metres: f64) -> f64 {
        metres / self.best
    }

    /// What going from one to the other costs, seconds.
    pub fn tack_s(&self, a: Side, b: Side) -> f64 {
        let on_a_side = |s| matches!(s, Side::Port | Side::Starboard);
        if a != b && on_a_side(a) && on_a_side(b) {
            self.tack_s
        } else {
            0.0
        }
    }

    /// What it counts, metres at the best speed: starting the engine too.
    pub fn change_m(&self, a: Side, b: Side) -> f64 {
        let start = if b == Side::Engine && a != b {
            self.start_s
        } else {
            0.0
        };
        (self.tack_s(a, b) * self.work() + start) * self.best
    }

    /// The most [`Self::change_m`] says.
    pub fn dearest_change_m(&self) -> f64 {
        (self.tack_s * self.work()).max(self.start_s) * self.best
    }

    fn work(&self) -> f64 {
        1.0 + TACK_WORK * self.around.comfort
    }

    fn course(&self, a: P, b: P, w: [f64; 2]) -> Course {
        let (dx, dy) = (b[0] - a[0], b[1] - a[1]);
        let speed = length(w[0], w[1]);
        // The bow against where the wind blows to.
        let cos = -(dx * w[0] + dy * w[1]) / (length(dx, dy) * speed).max(1e-9);
        // The world's y runs south: this is above zero when it comes from the right.
        let right = dy * w[0] - dx * w[1];
        Course {
            at: [
                (speed / KN).min((self.speeds.len() - 1) as f64),
                (cos.clamp(-1.0, 1.0) + 1.0) / 2.0 * ANGLES as f64,
            ],
            side: if right > 0.0 {
                Side::Starboard
            } else {
                Side::Port
            },
        }
    }

    fn read(&self, c: &Course, of: impl Fn(&Speeds) -> &Row) -> f64 {
        let [y, x] = c.at;
        let (i, j) = (
            (x as usize).min(ANGLES - 1),
            (y as usize).min(self.speeds.len() - 2),
        );
        let (fx, fy) = (x - i as f64, y - j as f64);
        let row = |s: &Speeds| {
            let r = of(s);
            f64::from(r[i]) * (1.0 - fx) + f64::from(r[i + 1]) * fx
        };
        row(&self.speeds[j]) * (1.0 - fy) + row(&self.speeds[j + 1]) * fy
    }

    /// Knots of wind above what is wanted on this course; below zero: none.
    fn over_kn(&self, c: &Course) -> f64 {
        let beating = c.at[1] / ANGLES as f64 * 2.0 - 1.0 > BEATING;
        c.at[0] - self.most[usize::from(beating)]
    }

    /// The wind over the water, and the current.
    fn over_water(&self, p: P, t: f64) -> Option<([f64; 2], [f64; 2])> {
        let w = self.wind.at(p, t)?;
        let c = self
            .around
            .current
            .as_ref()
            .and_then(|c| c.at(p, t))
            .unwrap_or_default();
        Some(([w[0] - c[0], w[1] - c[1]], c))
    }

    /// On the way from `a` to `b`, being at `p` at time `t`.
    fn spot(&self, a: P, b: P, p: P, t: f64) -> Option<Spot> {
        let (w, c) = self.over_water(p, t)?;
        let long = length(b[0] - a[0], b[1] - a[1]).max(1e-9);
        let on = [(b[0] - a[0]) / long, (b[1] - a[1]) / long];
        let sea = self.around.sea.as_ref().and_then(|s| s.at(p, t));
        Some(Spot {
            course: self.course(a, b, w),
            felt: sea.map_or(Felt::default(), |s| s.on(on, length(w[0], w[1]))),
            on,
            wind: w,
            drift: [c[0] * on[0] + c[1] * on[1], c[0] * on[1] - c[1] * on[0]],
        })
    }

    /// How far beyond what is wanted it is: 0 not, 1 as bad as it gets.
    fn over(&self, s: &Spot) -> f64 {
        let wind = self
            .over_kn(&s.course)
            .max(s.felt.gust_kn - self.around.most_gust_kn);
        let wave = (s.felt.wave_m - self.around.most_wave_m) / WORSE_M;
        (wind / WORSE_KN).max(wave).clamp(0.0, 1.0)
    }

    /// The most on a leg begun at `t` that takes `took`.
    fn most(&self, a: P, b: P, t: f64, took: f64) -> Option<Most> {
        let n = (dist(a, b) / LOOK_SAIL_M).ceil().max(1.0);
        let looks = (0..=n as usize).filter_map(|i| {
            let f = i as f64 / n;
            let (p, t) = (lerp(a, b, f), self.depart + t + took * f);
            let w = self.wind.at(p, t)?;
            let s = self.spot(a, b, p, t)?;
            let ends = if i == 0 || i == n as usize { 0.5 } else { 1.0 };
            Some(Most {
                wind_kn: length(w[0], w[1]) / KN,
                gust_kn: s.felt.gust_kn,
                too_windy: self.over_kn(&s.course) > 0.0
                    || s.felt.gust_kn > self.around.most_gust_kn,
                wave_m: s.felt.wave_m,
                too_high: s.felt.wave_m > self.around.most_wave_m,
                rough_s: if s.felt.motion > sea::ROUGH {
                    took / n * ends
                } else {
                    0.0
                },
            })
        });
        looks.reduce(Most::and)
    }

    /// Where the bow points for the boat to go along the leg: up against the
    /// current across it.
    fn heading(&self, s: &Spot, by: By) -> Course {
        let mut c = s.course;
        for _ in 0..2 {
            let fast = match by {
                By::Engine => self.best / self.motor,
                _ => self.best / self.read(&c, |s| &s.made),
            };
            let up = (s.drift[1] / fast).clamp(-0.9, 0.9);
            let on = (1.0 - up * up).sqrt();
            let bow = [s.on[0] * on - s.on[1] * up, s.on[1] * on + s.on[0] * up];
            c = self.course([0.0; 2], bow, s.wind);
        }
        c
    }

    /// `(counts, takes)` a metre on this course.
    fn slow(&self, s: &Spot, by: By) -> (f64, f64) {
        let across = s.drift[1];
        let headed;
        let c = if across.abs() < NO_DRIFT {
            &s.course
        } else {
            headed = self.heading(s, by);
            &headed
        };
        let motor = self.motor / s.felt.keeps_engine;
        let sails = |of: fn(&Speeds) -> &Row| self.read(c, of) / s.felt.keeps_sail;
        let (counts, takes) = match by {
            By::Either => {
                let mut good = self.read(c, |s| &s.good);
                if s.felt.keeps_engine < 1.0 {
                    let made = sails(|s| &s.made);
                    let engine = motor * self.engine_hour;
                    good = if made > self.limit { engine } else { made };
                }
                (good, good)
            }
            By::Sail => {
                let sail = sails(|s| &s.sail);
                (sail, sail.min(sails(|s| &s.made) * HEADED))
            }
            By::Engine => {
                let made = sails(|s| &s.made);
                let least = motor * self.engine_hour;
                let counts = if made > self.limit {
                    least
                } else {
                    least.max(made * RELUCTANT)
                };
                (counts, motor)
            }
        };
        if s.drift == [0.0; 2] {
            return (counts, takes);
        }
        // Over ground: steered up against what runs across.
        let water = self.best / takes;
        let on = (water * water - across * across).max(0.0).sqrt() + s.drift[0];
        let ground = self.best / on.max(DRIFT_KN * KN);
        // Dearer than any water with a way round it, but not beyond reason.
        (counts * ground / takes, ground)
    }

    fn gone(&self, a: P, b: P, t: f64, by: By) -> Gone {
        if length(b[0] - a[0], b[1] - a[1]) < 1e-6 {
            return Gone {
                counts: 1.0,
                ..Gone::default()
            };
        }
        let metres = dist(a, b);
        let look = if by == By::Sail { LOOK_SAIL_M } else { LOOK_M };
        let n = (metres / look).ceil().max(1.0);
        let piece = self.seconds(metres / n);
        let mut out = Gone::default();
        for i in 0..n as usize {
            let p = lerp(a, b, (i as f64 + 0.5) / n);
            let (counts, takes, dear) = match self.spot(a, b, p, self.depart + t + out.takes) {
                None => (self.unknown, self.unknown, 1.0),
                Some(s) => {
                    let (counts, takes) = self.slow(&s, by);
                    let rough = 1.0 + self.around.comfort * s.felt.rough();
                    let dear = rough.max(1.0 + (TOO_MUCH - 1.0) * self.over(&s));
                    (counts, takes, dear)
                }
            };
            // The search counts on no metre being cheaper than at the best speed.
            out.counts += (counts * dear).max(1.0) / n;
            out.takes += takes * piece;
            out.worth += takes * piece * dear;
        }
        out
    }

    /// How many times longer than at the best speed the leg `a b` counts, begun
    /// `t` seconds after leaving; and how long it takes, seconds.
    pub fn slowness(&self, a: P, b: P, t: f64, by: By) -> (f64, f64) {
        let gone = self.gone(a, b, t, by);
        (gone.counts, gone.takes)
    }

    /// Seconds the leg counts when whole ways are compared: longer under engine,
    /// in rough water and where there is too much wind.
    pub fn worth(&self, a: P, b: P, t: f64, by: By) -> f64 {
        self.gone(a, b, t, by).worth * self.hour(by)
    }

    /// How much more than an hour one sailed like this counts when whole ways
    /// are compared.
    fn hour(&self, by: By) -> f64 {
        if by == By::Engine {
            self.engine_hour
        } else {
            1.0
        }
    }

    /// Which side the wind is on, half way along `a b`.
    pub fn side(&self, a: P, b: P, t: f64, by: By) -> Side {
        if by == By::Engine {
            return Side::Engine;
        }
        let wind = self.over_water(lerp(a, b, 0.5), self.depart + t);
        wind.map_or(Side::Unknown, |(w, _)| self.course(a, b, w).side)
    }

    /// Where it pays to tack or gybe from `a` to `b`: the corner of the way
    /// by two boards, with either of them first.
    pub fn corners(&self, a: P, b: P, t: f64) -> Option<[P; 2]> {
        let (w, runs) = self.over_water(lerp(a, b, 0.5), self.depart + t)?;
        let c = self.course(a, b, w);
        let (made, straight) = (self.read(&c, |s| &s.made), self.read(&c, |s| &s.sail));
        if straight < made * TACKS_PAY {
            return None;
        }
        let up = usize::from(c.at[1] < ANGLES as f64 / 2.0);
        let cos = self.speeds[c.at[0].round() as usize].boards[up];
        let sin = (1.0 - cos * cos).sqrt();
        let speed = length(w[0], w[1]);
        // Into the wind, and across it.
        let n = [-w[0] / speed, -w[1] / speed];
        let sails = Course {
            at: [c.at[0], (cos + 1.0) / 2.0 * ANGLES as f64],
            ..c
        };
        let fast = self.best / self.read(&sails, |s| &s.sail);
        // Over ground, the current carrying it.
        let [u, v] = [sin, -sin].map(|s| {
            [
                (n[0] * cos - n[1] * s) * fast + runs[0],
                (n[1] * cos + n[0] * s) * fast + runs[1],
            ]
        });
        let d = [b[0] - a[0], b[1] - a[1]];
        let det = u[0] * v[1] - u[1] * v[0];
        if det.abs() < 1e-6 {
            return None;
        }
        let x = (d[0] * v[1] - d[1] * v[0]) / det;
        let y = (u[0] * d[1] - u[1] * d[0]) / det;
        (x > 0.0 && y > 0.0).then_some([
            [a[0] + u[0] * x, a[1] + u[1] * x],
            [a[0] + v[0] * y, a[1] + v[1] * y],
        ])
    }

    /// Seconds a line takes, tacking where it has to but no tack counted: what
    /// a line that was not made for this wind can be compared by.
    pub fn at_least(&self, line: &[P]) -> f64 {
        let leg = |t: f64, l: &[P]| t + self.slowness(l[0], l[1], t, By::Either).1;
        line.windows(2).fold(0.0, leg)
    }

    /// When the boat is where on a finished line. `engine`: on which legs it
    /// runs.
    pub fn along(&self, line: &[P], engine: &[bool]) -> Vec<Sailed> {
        let (mut t, mut before) = (0.0, Side::Unknown);
        line.windows(2)
            .enumerate()
            .map(|(i, l)| {
                let by = match engine.get(i) {
                    Some(true) => By::Engine,
                    _ => By::Sail,
                };
                let side = self.side(l[0], l[1], t, by);
                t += self.tack_s(before, side);
                before = side;
                let took = self.slowness(l[0], l[1], t, by).1;
                let (mid, half) = (lerp(l[0], l[1], 0.5), self.depart + t + took / 2.0);
                let blows = self.wind.at(mid, half).zip(self.over_water(mid, half));
                let most = self.most(l[0], l[1], t, took);
                t += took;
                let wind = blows.map(|(w, (felt, _))| {
                    let c = self.course(l[0], l[1], felt);
                    let off = (c.at[1] / ANGLES as f64 * 2.0 - 1.0).acos().to_degrees();
                    let sign = if c.side == Side::Port { -1.0 } else { 1.0 };
                    (length(w[0], w[1]) / KN, off * sign)
                });
                Sailed {
                    until: t,
                    wind,
                    most,
                }
            })
            .collect()
    }
}

/// A boat under way: when it is where. That is the time a line has it there,
/// for a line that is known, else the soonest it can be there, by the patch of
/// water ([`super::net`]).
#[derive(Clone, Copy)]
pub(super) struct UnderWay<'a> {
    pub(super) weather: &'a Weather,
    /// Below zero: it does not get there.
    pub(super) when: &'a [f32],
    pub(super) start: P,
    pub(super) line: Option<&'a Clock>,
}

/// When the boat is where on a line: its points and their times, seconds.
pub(super) struct Clock {
    line: Vec<(P, f64)>,
    /// The box round every [`Clock::LEGS`] legs: low corner, high corner.
    boxes: Vec<[P; 2]>,
}

impl Clock {
    const LEGS: usize = 8;

    pub(super) fn new(line: Vec<(P, f64)>) -> Clock {
        let round = |first: usize| {
            let legs = &line[first..line.len().min(first + Clock::LEGS + 1)];
            legs.iter()
                .fold([[f64::MAX; 2], [f64::MIN; 2]], |[lo, hi], (p, _)| {
                    [
                        [0, 1].map(|k| lo[k].min(p[k])),
                        [0, 1].map(|k| hi[k].max(p[k])),
                    ]
                })
        };
        let legs = line.len().saturating_sub(1);
        let boxes = (0..legs).step_by(Clock::LEGS).map(round).collect();
        Clock { line, boxes }
    }

    /// At the point of the line nearest to `p`.
    fn at(&self, p: P) -> Option<f64> {
        let mut near = (f64::MAX, 0.0);
        for (k, [lo, hi]) in self.boxes.iter().enumerate() {
            let out = [0, 1].map(|k| (lo[k] - p[k]).max(p[k] - hi[k]).max(0.0));
            // With some to spare for rounding.
            if (out[0].powi(2) + out[1].powi(2)) * 0.999_999 > near.0 {
                continue;
            }
            let first = k * Clock::LEGS;
            let legs = &self.line[first..self.line.len().min(first + Clock::LEGS + 1)];
            for l in legs.windows(2) {
                let ((a, from), (b, to)) = (l[0], l[1]);
                let d = [b[0] - a[0], b[1] - a[1]];
                let v = [p[0] - a[0], p[1] - a[1]];
                let on = (v[0] * d[0] + v[1] * d[1]) / (d[0] * d[0] + d[1] * d[1]).max(1e-9);
                let on = on.clamp(0.0, 1.0);
                let off = (v[0] - d[0] * on).powi(2) + (v[1] - d[1] * on).powi(2);
                if off < near.0 {
                    near = (off, from + (to - from) * on);
                }
            }
        }
        (near.0 < f64::MAX).then_some(near.1)
    }
}

impl UnderWay<'_> {
    pub(super) fn at(&self, patch: u32, p: P) -> f64 {
        if let Some(t) = self.line.and_then(|l| l.at(p)) {
            return t;
        }
        match self.when.get(patch as usize) {
            Some(t) if *t >= 0.0 => f64::from(*t),
            _ => self.weather.seconds(dist(self.start, p) * 1.5),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn boat() -> Polar {
        Polar {
            winds_kn: vec![10.0, 20.0],
            angles: vec![45.0, 90.0, 180.0],
            speeds_kn: vec![vec![6.0, 7.0, 5.0], vec![7.0, 8.0, 7.0]],
        }
    }

    /// 10 knots from the north everywhere, for ten hours.
    fn northerly() -> Wind {
        let blow = [0.0, (10.0 * KN) as f32];
        Wind::new(
            [0.0; 2],
            [1e6; 2],
            [3, 3],
            vec![0.0, 36_000.0],
            vec![blow; 18],
        )
        .unwrap()
    }

    fn weather() -> Weather {
        let by = Handling {
            motor_kn: 5.0,
            motor_below_kn: 0.0,
            tack_s: 60.0,
            start_s: 0.0,
            engine_hour: 1.0,
            most_kn: 99.0,
            most_beating_kn: 99.0,
        };
        Weather::new(northerly(), &boat(), by, 6.0, 0.0)
    }

    #[test]
    fn too_much_wind_is_dear_but_takes_no_longer() {
        let any = weather();
        let mut most = any.clone();
        let ([a, up, down], kn) = ([[1e6, 1e6], [1e6, 0.99e6], [1e6, 1.01e6]], 10.0);
        let counts = |w: &Weather, b| w.slowness(a, b, 0.0, By::Either);
        most.most = [kn + 5.0, kn - 5.0];
        assert_eq!(counts(&most, down), counts(&any, down));
        let (dear, takes) = counts(&most, up);
        assert!((dear / counts(&any, up).0 - TOO_MUCH).abs() < 1e-6);
        assert_eq!(takes, counts(&any, up).1);
        let over = |b| most.along(&[a, b], &[false])[0].most.unwrap();
        assert!(over(up).too_windy && !over(down).too_windy);
        assert!((over(up).wind_kn - kn).abs() < 0.1);
    }

    #[test]
    fn upwind_is_priced_as_tacking() {
        let good = boat().made_good_kn(10.0);
        assert!((good(0.0) - 6.0 * 45f64.to_radians().cos()).abs() < 0.05);
        assert!(good(180.0) >= 5.0);
        assert!((good(90.0) - 7.0).abs() < 0.05);
    }

    #[test]
    fn north_is_up_on_the_chart() {
        let (w, mid) = (weather(), [1e6, 1e6]);
        let up = w.slowness(mid, [1e6, 0.99e6], 0.0, By::Either).0;
        let across = w.slowness(mid, [1.01e6, 1e6], 0.0, By::Either).0;
        assert!(up > across * 1.5, "{up} {across}");
        assert!(across >= 1.0);
        // Going east the northerly comes from the left.
        assert_eq!(w.side(mid, [1.01e6, 1e6], 0.0, By::Sail), Side::Port);
        assert_eq!(w.side(mid, [0.99e6, 1e6], 0.0, By::Sail), Side::Starboard);
    }

    #[test]
    fn no_forecast_is_the_planned_speed() {
        let w = weather();
        let there = w
            .slowness([1e6, 1e6], [1.01e6, 1e6], 40_000.0, By::Either)
            .0;
        let out = w.slowness([5e6, 1e6], [5.01e6, 1e6], 0.0, By::Sail).0;
        assert_eq!(there, out);
        assert!((out - w.best / KN / 6.0).abs() < 1e-9);
    }

    #[test]
    fn two_boards_take_as_long_as_they_are_priced() {
        let (w, a, b) = (weather(), [1e6, 1e6], [1.002e6, 0.98e6]);
        let priced = dist(a, b) * w.slowness(a, b, 0.0, By::Either).0;
        let corners = w.corners(a, b, 0.0).expect("upwind");
        for c in corners {
            let sailed = dist(a, c) * w.slowness(a, c, 0.0, By::Sail).0
                + dist(c, b) * w.slowness(c, b, 0.0, By::Sail).0;
            assert!((sailed / priced - 1.0).abs() < 0.02, "{sailed} {priced}");
        }
        assert_ne!(
            w.side(a, corners[0], 0.0, By::Sail),
            w.side(a, corners[1], 0.0, By::Sail)
        );
        assert!(w.corners(a, [1.01e6, 1e6], 0.0).is_none());
    }

    /// 10 knots from the north, with the water running and waves from the north.
    fn around(runs: [f64; 2], waves: Option<(f32, f32)>, set: impl Fn(&mut Around)) -> Weather {
        let runs = runs.map(|v| (v * KN) as f32);
        let grid = Degrees {
            at: [-10.0, 40.0],
            by: [10.0, 10.0],
            size: [4, 4],
            times: vec![0.0, 36_000.0],
        };
        let (n, long) = (32, |v: f32| v.to_le_bytes().repeat(32));
        assert_eq!(grid.len(), Some(n));
        let zero = long(0.0);
        let wind = Wind::flowing(grid.clone(), &zero, &long((-10.0 * KN) as f32)).unwrap();
        let current = Current::flowing(grid.clone(), &long(runs[0]), &long(-runs[1])).unwrap();
        let sea = waves.map(|(h, t)| {
            Arc::new(Sea::from_degrees(grid, [&[], &long(h), &long(t), &zero]).unwrap())
        });
        let mut a = Around {
            sea,
            current: Some(Arc::new(current)),
            ..Around::default()
        };
        set(&mut a);
        let by = Handling {
            motor_kn: 5.0,
            motor_below_kn: 0.0,
            tack_s: 60.0,
            start_s: 0.0,
            engine_hour: 1.0,
            most_kn: 99.0,
            most_beating_kn: 99.0,
        };
        Weather::with(wind, a, &boat(), by, 6.0, 0.0)
    }

    fn middle() -> P {
        let w = lat_lon_to_world(55.0, 5.0);
        [w.x as f64, w.y as f64]
    }

    fn off(a: P, by: P) -> P {
        [a[0] + by[0], a[1] + by[1]]
    }

    #[test]
    fn a_current_carries_the_boat() {
        let a = middle();
        let (east, west) = (off(a, [1e5, 0.0]), off(a, [-1e5, 0.0]));
        let w = around([2.0, 0.0], None, |_| ());
        let kn = |b| dist(a, b) / w.slowness(a, b, 0.0, By::Engine).1 / KN;
        assert!((kn(east) - 7.0).abs() < 0.01 && (kn(west) - 3.0).abs() < 0.01);
        // Across it the boat has to steer up.
        let across = kn(off(a, [0.0, 1e5]));
        assert!((across - 21f64.sqrt()).abs() < 0.01, "{across}");
        for by in [By::Either, By::Sail, By::Engine] {
            assert!(w.slowness(a, east, 0.0, by).0 >= 1.0);
        }
    }

    #[test]
    fn water_running_against_the_wind_is_more_wind() {
        let a = middle();
        let still = around([0.0, 0.0], None, |_| ());
        // Northerly over water running north.
        let against = around([0.0, -2.0], None, |_| ());
        let water = |w: &Weather| w.over_water(a, 60.0).unwrap().0;
        assert!((length(water(&against)[0], water(&against)[1]) / KN - 12.0).abs() < 0.01);
        assert!((length(water(&still)[0], water(&still)[1]) / KN - 10.0).abs() < 0.01);
        // To windward with it under one: faster by it, and by the wind.
        let up = off(a, [0.0, -1e5]);
        assert!(
            against.slowness(a, up, 0.0, By::Either).1
                < 0.75 * still.slowness(a, up, 0.0, By::Either).1
        );
    }

    #[test]
    fn boards_in_a_current_end_where_they_should() {
        let (a, w) = (middle(), around([1.5, 0.5], None, |_| ()));
        let b = off(a, [2e4, -2e5]);
        let takes = |a, b, by| w.slowness(a, b, 0.0, by).1;
        let priced = takes(a, b, By::Either);
        for c in w.corners(a, b, 0.0).expect("upwind") {
            let sailed = takes(a, c, By::Sail) + takes(c, b, By::Sail);
            assert!((sailed / priced - 1.0).abs() < 0.05, "{sailed} {priced}");
        }
    }

    #[test]
    fn rough_water_counts_more_and_waves_ahead_take_time() {
        let a = middle();
        let (up, down) = (off(a, [0.0, -1e5]), off(a, [0.0, 1e5]));
        let calm = around([0.0; 2], None, |_| ());
        let fast = around([0.0; 2], Some((1.5, 4.5)), |_| ());
        let soft = around([0.0; 2], Some((1.5, 4.5)), |a| a.comfort = 1.0);
        let engine = |w: &Weather, b| w.slowness(a, b, 0.0, By::Engine);
        assert!(engine(&fast, up).1 > 1.05 * engine(&calm, up).1);
        assert!((engine(&fast, down).1 / engine(&calm, down).1 - 1.0).abs() < 0.001);
        assert!(engine(&soft, up).0 > 1.5 * engine(&fast, up).0);
        assert_eq!(engine(&soft, up).1, engine(&fast, up).1, "it takes as long");
        assert!(soft.worth(a, up, 0.0, By::Engine) > 1.5 * fast.worth(a, up, 0.0, By::Engine));
        let most = |w: &Weather, b| w.along(&[a, b], &[true])[0].most.unwrap();
        assert!((most(&fast, up).rough_s / engine(&fast, up).1 - 1.0).abs() < 0.01);
        assert_eq!(most(&fast, down).rough_s, 0.0);
        let low = around([0.0; 2], Some((1.5, 4.5)), |a| a.most_wave_m = 1.0);
        assert!(most(&low, down).too_high && !most(&fast, down).too_high);
        assert!((engine(&low, down).0 / engine(&fast, down).0 - TOO_MUCH).abs() < 0.01);
    }
}
