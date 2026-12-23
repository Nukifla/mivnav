// What makes a chart set's mesh heavy: outline points by class and depth.
//   cargo run --release --example mesh_weight -- <dir-of-.senc>
use chartcore::model::{AttrValue, Geometry};
use chartcore::osenc;
use std::collections::BTreeMap;

fn main() {
    let dir = std::env::args().nth(1).expect("a folder");
    let mut by: BTreeMap<String, (usize, usize)> = BTreeMap::new();
    let mut cells = vec![];
    for e in std::fs::read_dir(dir).expect("a folder").flatten() {
        let p = e.path();
        if p.extension().is_none_or(|x| x != "senc") {
            continue;
        }
        let Ok(mut c) = osenc::read_cell(std::fs::File::open(&p).expect("opens")) else {
            continue;
        };
        chartcore::derive::apply(&mut c);
        let mut all = 0;
        for f in &c.features {
            let n = match &f.geometry {
                Some(Geometry::Areas(a)) => a
                    .iter()
                    .map(|p| p.outer.len() + p.holes.iter().map(Vec::len).sum::<usize>())
                    .sum(),
                Some(Geometry::Lines(l)) => l.iter().map(Vec::len).sum(),
                Some(Geometry::MultiPoint(m)) => m.iter().filter(|p| p.z < 15.0).count() * 4,
                Some(Geometry::Point(_)) => 4,
                None => 0,
            };
            let d = f.attr("drval1").and_then(AttrValue::as_float);
            let key = match d {
                Some(d) if f.acronym == "DEPARE" => format!(
                    "DEPARE from {:>5.0} m",
                    if d < 0.0 {
                        -1.0
                    } else if d < 15.0 {
                        d.floor()
                    } else {
                        15.0
                    }
                ),
                _ => f.acronym.clone(),
            };
            let e = by.entry(key).or_default();
            (e.0, e.1) = (e.0 + 1, e.1 + n);
            all += n;
        }
        cells.push((
            all,
            c.meta.compilation_scale,
            p.file_name().map(|n| n.to_string_lossy().to_string()),
        ));
    }
    let mut v: Vec<_> = by.into_iter().collect();
    v.sort_by_key(|x| std::cmp::Reverse(x.1 .1));
    v.iter()
        .take(22)
        .for_each(|(k, (f, n))| println!("{n:>10} points in {f:>7} {k}"));
    cells.sort_by_key(|c| std::cmp::Reverse(c.0));
    cells.iter().take(8).for_each(|c| println!("{c:?}"));
}
