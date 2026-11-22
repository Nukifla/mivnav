// Look inside a built `.mivnav` around one point — for "why doesn't the
// graph connect here" questions.
//
//   cargo run --release --example mivnav_debug -- <path.mivnav> flags   <lat> <lon> [half_cells]
//   cargo run --release --example mivnav_debug -- <path.mivnav> portals <lat> <lon> [depth_m]
//
// `flags`: ASCII map of the tile cells around the point. `@` the point,
// `L` land, `H` hard hazard, `n` no coverage, `?` no charted depth,
// else depth_max: `0` <1 m, `1` <3 m, `3` <6 m, `6` deeper.
//
// `portals`: the tile holding the point, its band component, and every
// portal leaving that tile at the band `depth_m` selects (default 3.0),
// with the within-tile piece on each side — the graph's node is
// (tile, piece), so two portals in different pieces are not connected
// through this tile.

use std::path::PathBuf;

use chartcore::coords::{lat_lon_to_world, worldx_to_lon, worldy_to_lat};
use chartcore::mivnav::{
    global_index, load_band, load_region, select_band_index, snap_point, ArtifactReader,
    BAND_LADDER_M, DEPTH_NO_COVERAGE, FLAG_HARD_HAZARD, FLAG_LAND, FLAG_NO_COVERAGE,
};

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let usage = "usage: mivnav_debug <path.mivnav> flags|portals <lat> <lon> [n]";
    let path = PathBuf::from(args.first().expect(usage));
    let mode = args.get(1).expect(usage).as_str();
    let lat: f64 = args.get(2).and_then(|s| s.parse().ok()).expect(usage);
    let lon: f64 = args.get(3).and_then(|s| s.parse().ok()).expect(usage);

    let reader = ArtifactReader::from_file(&path).expect("open artifact");
    let built = load_region(&reader).expect("load region");
    let snap = snap_point(&built, lat_lon_to_world(lat, lon)).expect("point outside the region");
    let tile = &built.tiles[snap.tile as usize];
    let ext = tile.extent();
    println!(
        "tile {} rung {} {}x{} cells, lon {:.5}..{:.5} lat {:.5}..{:.5}; point at col {} row {}",
        snap.tile,
        tile.rung,
        tile.cols,
        tile.rows,
        worldx_to_lon(ext.xmin),
        worldx_to_lon(ext.xmax),
        worldy_to_lat(ext.ymax),
        worldy_to_lat(ext.ymin),
        snap.col,
        snap.row,
    );

    match mode {
        "flags" => {
            let half: i32 = args.get(4).and_then(|s| s.parse().ok()).unwrap_or(30);
            for dr in -half..=half {
                let mut line = String::new();
                for dc in -half..=half {
                    let (c, r) = (snap.col as i32 + dc, snap.row as i32 + dr);
                    if c < 0 || r < 0 || c >= i32::from(tile.cols) || r >= i32::from(tile.rows) {
                        line.push(' ');
                        continue;
                    }
                    let i = global_index(tile, c as u32, r as u32);
                    let f = built.flags[i];
                    let d = built.depth_max[i];
                    line.push(if dc == 0 && dr == 0 {
                        '@'
                    } else if f & FLAG_LAND != 0 {
                        'L'
                    } else if f & FLAG_HARD_HAZARD != 0 {
                        'H'
                    } else if d == DEPTH_NO_COVERAGE {
                        if f & FLAG_NO_COVERAGE != 0 {
                            'n'
                        } else {
                            '?'
                        }
                    } else if d < 10 {
                        '0'
                    } else if d < 30 {
                        '1'
                    } else if d < 60 {
                        '3'
                    } else {
                        '6'
                    });
                }
                println!("{line}");
            }
        }
        "portals" => {
            let depth_m: f64 = args.get(4).and_then(|s| s.parse().ok()).unwrap_or(3.0);
            let band_ix = select_band_index(depth_m);
            let band = load_band(&reader, &built, band_ix).expect("load band");
            let comp = band.components.label[snap.global_index];
            println!(
                "band {} m (index {band_ix}); point component {comp}; depth_min {} depth_max {} dm",
                BAND_LADDER_M[band_ix as usize],
                built.depth_min[snap.global_index],
                built.depth_max[snap.global_index],
            );
            let required_dm = (depth_m * 10.0).round() as u16;
            for p in band.portals.iter().filter(|p| p.tile == snap.tile) {
                println!(
                    "  portal {:6} piece {:3} -> tile {:6} piece {:3}  comp {:6}  cells {}..{}  max_draft {:4} dm  width {:5} dm{}",
                    p.id,
                    p.piece,
                    p.neighbour_tile,
                    p.neighbour_piece,
                    p.component,
                    p.tile_start,
                    p.tile_end,
                    p.max_draft_dm,
                    p.min_horizontal_width_dm,
                    if p.max_draft_dm < required_dm { "  UNUSABLE at this draft" } else { "" },
                );
            }
        }
        _ => panic!("{usage}"),
    }
}
