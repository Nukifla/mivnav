// The mesh of real chart sets, square by square and joined, against the same
// charts meshed whole.
//
//   cargo run --release --example mesh_squares -- <dir-of-.senc>...
//
// WHOLE=0 leaves out the whole one; TRIPS=<n> how many trips to compare.

use std::path::PathBuf;
use std::time::Instant;

use chartcore::model::Cell;
use chartcore::osenc;
use chartcore::routing::mesh::store::OpenMesh;
use chartcore::routing::mesh::{
    build_mesh, extract, extract_square, find_ways, squares, LayerParams, Mesh, Reach, RouteCheck,
    Weights, FLAG_CHARTED, NONE,
};
use chartcore::routing::{CatzocMode, ConstraintParams, IalaRegion};

fn peak_mb() -> u64 {
    let s = std::fs::read_to_string("/proc/self/status").unwrap_or_default();
    let line = s.lines().find_map(|l| l.strip_prefix("VmHWM:"));
    line.and_then(|r| r.trim().trim_end_matches("kB").trim().parse::<u64>().ok())
        .unwrap_or(0)
        / 1024
}

fn reset_peak() {
    let _ = std::fs::write("/proc/self/clear_refs", "5");
}

fn main() {
    let dirs: Vec<PathBuf> = std::env::args().skip(1).map(PathBuf::from).collect();
    let mut cells: Vec<(usize, String, Cell)> = vec![];
    for (set, dir) in dirs.iter().enumerate() {
        for e in std::fs::read_dir(dir).expect("a folder").flatten() {
            let p = e.path();
            if p.extension().is_none_or(|x| x != "senc" && x != "osenc") {
                continue;
            }
            match osenc::read_cell(std::fs::File::open(&p).expect("opens")) {
                Ok(mut c) => {
                    chartcore::derive::apply(&mut c);
                    cells.push((set, e.file_name().to_string_lossy().into(), c));
                }
                Err(e) => println!("skip {}: {e:?}", p.display()),
            }
        }
    }
    cells.sort_by(|a, b| {
        let key = |c: &(usize, String, Cell)| (c.2.meta.compilation_scale, c.1.clone());
        key(a).cmp(&key(b))
    });
    println!("{} cells", cells.len());
    let models: Vec<&Cell> = cells.iter().map(|c| &c.2).collect();

    let mut all: Vec<squares::Square> = vec![];
    for c in &models {
        let e = &c.extent;
        let (a, z) = (
            squares::square_of([e.xmin, e.ymin]),
            squares::square_of([e.xmax, e.ymax]),
        );
        all.extend((a[0]..=z[0]).flat_map(|x| (a[1]..=z[1]).map(move |y| [x, y])));
    }
    all.sort_unstable();
    all.dedup();
    // ONLY=x,y: that square alone, just its size.
    if let Ok(o) = std::env::var("ONLY") {
        let v: Vec<i32> = o.split(',').filter_map(|n| n.parse().ok()).collect();
        all.retain(|s| s[..] == v[..]);
    }
    println!("{} squares, peak so far {} MB", all.len(), peak_mb());
    reset_peak();
    let (mut parts, mut sizes) = (vec![], vec![]);
    let t = Instant::now();
    for s in all {
        let [lo, hi] = squares::corners(s);
        let here: Vec<&Cell> = models
            .iter()
            .filter(|c| {
                let e = &c.extent;
                e.xmin < hi[0] && e.xmax > lo[0] && e.ymin < hi[1] && e.ymax > lo[1]
            })
            .copied()
            .collect();
        let t = Instant::now();
        let input = extract_square(&here, s);
        let took = t.elapsed().as_secs_f64();
        if let Ok((m, stats)) = build_mesh(input, None) {
            if m.tris.iter().all(|t| t.flags & FLAG_CHARTED == 0) {
                continue;
            }
            let line = format!(
                "{s:?}: {} cells, extract {took:.1} s, all {:.1} s, {} triangles, {} dropped, peak {} MB",
                here.len(), t.elapsed().as_secs_f64(), m.tris.len(), stats.dropped_edges, peak_mb()
            );
            sizes.push((m.tris.len(), line));
            parts.push(m);
        }
    }
    sizes.sort_unstable_by_key(|s| std::cmp::Reverse(s.0));
    sizes.iter().take(8).for_each(|s| println!("  {}", s.1));
    println!(
        "{} squares with charts in {:.1} s, peak {} MB",
        parts.len(),
        t.elapsed().as_secs_f64(),
        peak_mb()
    );

    let t = Instant::now();
    let before: usize = parts.iter().map(|p| p.tris.len()).sum();
    let joined = squares::join(parts);
    println!(
        "joined in {:.2} s: {} triangles, {} more than apart",
        t.elapsed().as_secs_f64(),
        joined.tris.len(),
        joined.tris.len() - before
    );
    gaps(&joined);

    if std::env::var("ONLY").is_ok() {
        return;
    }
    let params = LayerParams {
        required_dm: 28,
        air_dm: Some(180),
        avoid_dm: 40,
        prefer_dm: 60,
        lateral_margin_m: 0.0,
        allow_restricted: false,
        relaxed: false,
        iala_region: IalaRegion::A,
        weights: Weights {
            tss: 4.0,
            caution: 2.0,
            survey: 1.0,
            avoid_depth: 3.0,
            prefer_depth: 0.8,
            shoal: 2.0,
            shoal_radius_m: 300.0,
            buoy: 2.0,
            buoy_radius_m: 40.0,
            turn_m: 200.0,
        },
    };
    let limits = ConstraintParams {
        required_depth_m: 2.8,
        avoid_depth_m: 0.0,
        soft_prefer_depth_m: 0.0,
        required_air_draft_m: 18.0,
        lateral_margin_m: 0.0,
        catzoc_mode: CatzocMode::Off,
        allow_restricted_entry: false,
        build_charted_depth: false,
        split_depth_band: true,
    };
    let deep: Vec<[f64; 2]> = {
        let fit = joined
            .tris
            .iter()
            .filter(|t| t.lo > 60 && t.lo < 9000 && t.flags & FLAG_CHARTED != 0);
        fit.map(|t| {
            [0, 1].map(|k| {
                t.v.iter()
                    .map(|v| f64::from(joined.verts[*v as usize][k]))
                    .sum::<f64>()
                    / 3.0
            })
        })
        .collect()
    };
    let mut sorted = joined;
    sorted.sort_by_place();
    let joined = OpenMesh::new(sorted);
    let t = Instant::now();
    joined.prepare(&params);
    println!("made ready in {:.1} s", t.elapsed().as_secs_f64());
    let whole = std::env::var("WHOLE").as_deref() != Ok("0");
    let whole = whole.then(|| {
        reset_peak();
        let t = Instant::now();
        let (m, stats) = build_mesh(extract(&models), None).expect("a mesh");
        println!(
            "whole: {:.1} s, {} triangles, {} dropped, peak {} MB",
            t.elapsed().as_secs_f64(),
            m.tris.len(),
            stats.dropped_edges,
            peak_mb()
        );
        let m = OpenMesh::new(m);
        m.prepare(&params);
        m
    });

    let trips = std::env::var("TRIPS")
        .ok()
        .and_then(|n| n.parse().ok())
        .unwrap_or(40);
    let mut rng = 88172645463325252u64;
    let mut pick = || {
        rng ^= rng << 13;
        rng ^= rng >> 7;
        rng ^= rng << 17;
        deep[(rng % deep.len() as u64) as usize]
    };
    let (mut same, mut ratios, mut only, mut bad, mut slow) = (0, vec![], [0, 0], [0, 0], 0.0f64);
    let reach = || Reach {
        snap_m: 100.0,
        far_m: [0.0; 2],
    };
    for _ in 0..trips {
        let (a, b) = (pick(), pick());
        let go = |m: &OpenMesh| {
            find_ways(m, &params, a, b, reach(), &[], 1, None, &|_| ())
                .ok()
                .map(|mut w| w.swap_remove(0))
        };
        let t = Instant::now();
        let one = go(&joined);
        slow = slow.max(t.elapsed().as_secs_f64());
        let blocked = |r: &chartcore::routing::mesh::MeshRoute| {
            RouteCheck::new(&models, &limits)
                .legs(&r.points)
                .iter()
                .any(|l| l.blocked)
        };
        bad[0] += usize::from(one.as_ref().is_some_and(blocked));
        let Some(whole) = &whole else { continue };
        let other = go(whole);
        bad[1] += usize::from(other.as_ref().is_some_and(blocked));
        match (one, other) {
            (Some(x), Some(y)) => {
                let r = x.worth_m / y.worth_m;
                same += usize::from((r - 1.0).abs() < 0.01);
                ratios.push((r, a, b, x.points.len(), y.points.len()));
            }
            (Some(_), None) => only[0] += 1,
            (None, Some(_)) => {
                only[1] += 1;
                println!("lost: {a:?} -> {b:?}");
            }
            (None, None) => {}
        }
    }
    println!(
        "{trips} trips, slowest {slow:.2} s; need another look at the charts: {} joined, {} whole",
        bad[0], bad[1]
    );
    if ratios.is_empty() {
        return;
    }
    ratios.sort_by(|x, y| x.0.total_cmp(&y.0));
    let mean = ratios.iter().map(|r| r.0).sum::<f64>() / ratios.len() as f64;
    println!(
        "{} found by both, {same} within 1 %, mean {mean:.4}; only joined {}, only whole {}",
        ratios.len(),
        only[0],
        only[1]
    );
    println!("best {:?}\nworst {:?}", ratios[0], ratios[ratios.len() - 1]);
}

/// Sides without a neighbour where the square across is there.
fn gaps(m: &Mesh) {
    let mut held: std::collections::HashSet<squares::Square> = Default::default();
    let centre = |t: &chartcore::routing::mesh::Tri| {
        [0, 1].map(|k| {
            (t.v.iter()
                .map(|v| i64::from(m.verts[*v as usize][k]))
                .sum::<i64>()
                / 3) as i32
        })
    };
    m.tris.iter().for_each(|t| {
        held.insert(squares::square_of(centre(t)));
    });
    let mut n = 0;
    for t in &m.tris {
        let s = squares::square_of(centre(t));
        for i in (0..3).filter(|i| t.n[*i] == NONE) {
            let [a, b] = [t.v[i], t.v[(i + 1) % 3]].map(|v| m.verts[v as usize]);
            let k = usize::from(a[0] != b[0]);
            let mut across = s;
            across[k] += if a[k] == squares::corners(s)[0][k] {
                -1
            } else {
                1
            };
            n += usize::from(held.contains(&across));
        }
    }
    println!("{n} gaps between squares");
}
