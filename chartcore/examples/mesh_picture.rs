// Draw opened squares by depth, with lines over them, as a PPM.
//   mesh_picture <job.txt> <out.ppm>
// job.txt: "box w s e n", "file path|id|sequence", "line lon,lat lon,lat …"
use chartcore::coords::lat_lon_to_world;
use chartcore::mivnav::ChartSetIdentity;
use chartcore::routing::mesh::store::{open, Source};
use chartcore::routing::mesh::{squares, FLAG_CHARTED};

fn main() {
    let a: Vec<String> = std::env::args().collect();
    let job = std::fs::read_to_string(&a[1]).expect("reads");
    let at = |lon: f64, lat: f64| {
        let w = lat_lon_to_world(lat, lon);
        [f64::from(w.x), f64::from(w.y)]
    };
    let (mut files, mut lines, mut lo, mut hi) = (vec![], vec![], [0.0; 2], [0.0; 2]);
    for l in job.lines() {
        let (k, rest) = l.split_once(' ').expect("a word");
        match k {
            "box" => {
                let v: Vec<f64> = rest.split(' ').map(|x| x.parse().unwrap()).collect();
                (lo, hi) = (at(v[0], v[3]), at(v[2], v[1]));
            }
            "file" => {
                let v: Vec<&str> = rest.split('|').collect();
                files.push(Source {
                    path: v[0].into(),
                    chart_set: ChartSetIdentity::new(v[1], v[2].parse().unwrap()),
                });
            }
            _ => lines.push(
                rest.split(' ')
                    .map(|p| {
                        let (x, y) = p.split_once(',').unwrap();
                        at(x.parse().unwrap(), y.parse().unwrap())
                    })
                    .collect::<Vec<_>>(),
            ),
        }
    }
    let m = open(&files, None, None).expect("opens").mesh.clone();
    let w = 1500usize;
    let u = (hi[0] - lo[0]) / w as f64;
    let h = ((hi[1] - lo[1]) / u) as usize;
    let mut px = vec![[255u8, 0, 255]; w * h];
    for t in &m.tris {
        let c = t.v.map(|v| {
            let p = m.verts[v as usize];
            [(f64::from(p[0]) - lo[0]) / u, (f64::from(p[1]) - lo[1]) / u]
        });
        let col = if t.flags & FLAG_CHARTED == 0 {
            [225, 225, 225]
        } else if t.lo < -90 {
            [225, 200, 120]
        } else if t.lo <= 0 {
            [130, 190, 130]
        } else if t.lo <= 21 {
            if t.hi > 21 {
                [150, 190, 235]
            } else {
                [95, 150, 215]
            }
        } else if t.lo <= 100 {
            [200, 225, 250]
        } else {
            [240, 248, 255]
        };
        let r = |k: usize, max: usize| {
            let (a, b) = (
                c.iter().map(|p| p[k]).fold(f64::MAX, f64::min),
                c.iter().map(|p| p[k]).fold(f64::MIN, f64::max),
            );
            (a.max(0.0) as usize, (b.max(-1.0) + 1.0) as usize, max, b)
        };
        let ((x0, x1, _, xb), (y0, y1, _, yb)) = (r(0, w), r(1, h));
        if xb < 0.0 || yb < 0.0 {
            continue;
        }
        for y in y0..y1.min(h) {
            for x in x0..x1.min(w) {
                let p = [x as f64 + 0.5, y as f64 + 0.5];
                let s = |i: usize| {
                    let (a, b) = (c[i], c[(i + 1) % 3]);
                    (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0])
                };
                if s(0) >= 0.0 && s(1) >= 0.0 && s(2) >= 0.0 {
                    px[y * w + x] = col;
                }
            }
        }
    }
    let mut dot = |x: f64, y: f64, r: i64, c: [u8; 3]| {
        for dy in -r..=r {
            for dx in -r..=r {
                let (x, y) = (x as i64 + dx, y as i64 + dy);
                if x >= 0 && y >= 0 && (x as usize) < w && (y as usize) < h {
                    px[y as usize * w + x as usize] = c;
                }
            }
        }
    };
    let side = f64::from(squares::SIDE);
    for k in 0..2 {
        let mut v = (lo[k] / side).ceil() * side;
        while v < hi[k] {
            let n = if k == 0 { h } else { w };
            for i in (0..n).step_by(6) {
                let q = (v - lo[k]) / u;
                if k == 0 {
                    dot(q, i as f64, 0, [160, 0, 160])
                } else {
                    dot(i as f64, q, 0, [160, 0, 160])
                }
            }
            v += side;
        }
    }
    for l in &lines {
        for s in l.windows(2) {
            for i in 0..=3000 {
                let t = f64::from(i) / 3000.0;
                dot(
                    (s[0][0] + (s[1][0] - s[0][0]) * t - lo[0]) / u,
                    (s[0][1] + (s[1][1] - s[0][1]) * t - lo[1]) / u,
                    1,
                    [220, 30, 30],
                );
            }
        }
        for p in l {
            dot((p[0] - lo[0]) / u, (p[1] - lo[1]) / u, 3, [120, 0, 0]);
        }
    }
    let mut out = format!("P6\n{w} {h}\n255\n").into_bytes();
    out.extend(px.iter().flatten());
    std::fs::write(&a[2], out).expect("writes");
}
