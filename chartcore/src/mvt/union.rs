// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! The `/tiles/all` render: cut every selected cell, reconcile SCAMIN against
//! the donors, drop what SCAMIN hides, encode once.
//!
//! The bytes are exactly those of the pipeline this replaces, which went
//! through the wire format between steps: encode each cell's cut, then
//! [`merge_tiles_reconciled_tagged`](super::merge::merge_tiles_reconciled_tagged),
//! then [`drop_scamin_hidden_tile`](super::drop_scamin_hidden_tile). Tests
//! below hold the two together. What makes it cheaper, besides encoding once:
//!
//! - a feature SCAMIN will hide whatever the donors say is never cut;
//! - a donor only ever raises a survivor's `scamin`, so a donor feature is
//!   cut only if its own is higher than some survivor's in the same layer.

use std::borrow::Cow;
use std::collections::{BTreeMap, HashMap};
use std::time::Instant;

use super::encode::{encode_value, geometry_commands, write_len_field, write_varint_field};
use super::merge::{self, DonorIndex, RECONCILE_BUDGET};
use super::tags::CellTags;
use super::{
    cut_pool, display_scale_denom, whole_tile_ring, CellTiler, CutFeature, CutLayers, FeatureKind,
    Keep, MvtFeature, MvtGeometry, ScaminBias, TagValue, TileMask, EXTENT, NODATA_LAYER,
};
use crate::coverage::Coverage;
use crate::varint::write_varint;

/// One selected cell.
pub struct UnionCell<'a> {
    pub tiler: &'a CellTiler,
    /// The coverage of every finer kept cell, which masks this one.
    pub finer: Vec<&'a Coverage>,
    /// Stamped on its features as `"set"`.
    pub set_id: &'a str,
}

/// Which tile, and how.
#[derive(Debug, Clone, Copy)]
pub struct UnionTile {
    pub zoom: u8,
    pub x: u32,
    pub y: u32,
    /// Open with the whole-tile `_nodata` claim.
    pub claim: bool,
    /// From this zoom on SCAMIN drops nothing.
    pub max_zoom: u8,
    pub bias: ScaminBias,
    /// Threads of the shared cut pool; 1 stays on the calling thread.
    pub parallelism: usize,
    pub keep: Keep,
}

impl UnionTile {
    /// Whether [`super::drop_scamin_hidden`] would let this gate through.
    fn shows(&self, scamin: i64) -> bool {
        self.zoom >= self.max_zoom
            || self.bias.effective(scamin as f64) >= display_scale_denom(self.zoom)
    }

    fn each<T: Sync, R: Send>(&self, items: &[T], cut: impl Fn(&T) -> R + Sync + Send) -> Vec<R> {
        if self.parallelism <= 1 || items.len() <= 1 {
            return items.iter().map(cut).collect();
        }
        use rayon::prelude::*;
        cut_pool(self.parallelism).install(|| items.par_iter().map(cut).collect())
    }
}

/// The lowest `scamin` among a layer's surviving points and areas: what a
/// donor must beat to matter.
#[derive(Default, Clone, Copy)]
struct Floor {
    point: Option<i64>,
    area: Option<i64>,
}

/// A merged feature: which cut it came from (`None`: the tile's own claim),
/// and the gate a donor raised it to, if one did.
struct Placed {
    cut: Option<u32>,
    lifted: Option<i64>,
    feature: CutFeature,
}

/// Render the tile; empty when nothing is in it.
pub fn render(kept: &[UnionCell<'_>], donors: &[&CellTiler], tile: &UnionTile) -> Vec<u8> {
    let (zoom, x, y) = (tile.zoom, tile.x, tile.y);

    let mut donor_max: HashMap<&str, i64> = HashMap::new();
    for d in donors {
        for (name, max) in d.layer_names.iter().zip(&d.layer_max_scamin) {
            if let Some(v) = *max {
                let m = donor_max.entry(name).or_insert(v);
                *m = v.max(*m);
            }
        }
    }
    let cuts: Vec<Option<CutLayers<'_>>> = tile.each(kept, |c| {
        let mask = TileMask::new(&c.finer, zoom, x, y);
        c.tiler.cut_layers(
            zoom,
            x,
            y,
            mask.as_ref(),
            tile.keep,
            |layer, kind, scamin| match scamin {
                None => true,
                // lines are never reconciled, so nothing can raise theirs
                Some(s) if kind == FeatureKind::Line => tile.shows(s),
                Some(s) => {
                    tile.shows(s)
                        || donor_max
                            .get(layer)
                            .is_some_and(|&m| m > s && tile.shows(m))
                }
            },
        )
    });

    let index = donor_index(&cuts, kept, donors, tile);
    let deadline = Instant::now() + RECONCILE_BUDGET;
    let mut degraded = false;
    let mut layers: BTreeMap<&str, Vec<Placed>> = BTreeMap::new();
    if tile.claim {
        layers.entry(NODATA_LAYER).or_default().push(Placed {
            cut: None,
            lifted: None,
            feature: CutFeature {
                feature: None,
                id: None,
                depth: None,
                geom: MvtGeometry::Polygons(vec![whole_tile_ring()]),
            },
        });
    }
    for (c, cut) in cuts.into_iter().enumerate() {
        let tiler = kept[c].tiler;
        for (layer, features) in cut.into_iter().flatten() {
            let out = layers.entry(layer).or_default();
            for feature in features {
                let own = own_scamin(tiler, &feature);
                let mut lifted = None;
                if let (Some(index), Some(own)) = (&index, own) {
                    degraded = degraded || Instant::now() >= deadline;
                    if !degraded {
                        lifted = lift(index, layer, tiler, &feature, own, zoom);
                    }
                }
                if lifted.or(own).is_none_or(|s| tile.shows(s)) {
                    out.push(Placed {
                        cut: Some(c as u32),
                        lifted,
                        feature,
                    });
                }
            }
        }
    }
    layers.retain(|_, features| !features.is_empty());
    if Instant::now() < deadline {
        if let Some(claims) = layers.get_mut(NODATA_LAYER) {
            dissolve(claims);
        }
    }
    encode(&layers, kept, tile.zoom >= tile.max_zoom)
}

fn own_scamin(tiler: &CellTiler, f: &CutFeature) -> Option<i64> {
    tiler.briefs[f.feature? as usize].scamin
}

/// Cut and index the donor features that could raise some survivor's gate.
/// `None` when there are none.
fn donor_index(
    cuts: &[Option<CutLayers<'_>>],
    kept: &[UnionCell<'_>],
    donors: &[&CellTiler],
    tile: &UnionTile,
) -> Option<DonorIndex> {
    if donors.is_empty() {
        return None;
    }
    let mut floors: HashMap<&str, Floor> = HashMap::new();
    for (cut, cell) in cuts.iter().zip(kept) {
        for (layer, features) in cut.iter().flatten() {
            for f in features {
                let Some(own) = own_scamin(cell.tiler, f) else {
                    continue;
                };
                let floor = match f.geom {
                    MvtGeometry::Points(_) => &mut floors.entry(layer).or_default().point,
                    MvtGeometry::Polygons(_) => &mut floors.entry(layer).or_default().area,
                    MvtGeometry::Lines(_) => continue,
                };
                *floor = Some(floor.map_or(own, |v| v.min(own)));
            }
        }
    }
    if floors.is_empty() {
        return None;
    }
    let beats = |floor: Option<i64>, s: i64| floor.is_some_and(|v| s > v);
    let cuts = tile.each(donors, |d| {
        d.cut_layers(
            tile.zoom,
            tile.x,
            tile.y,
            None,
            tile.keep,
            |layer, kind, scamin| {
                let (Some(s), Some(floor)) = (scamin, floors.get(layer)) else {
                    return false;
                };
                let useful = match kind {
                    FeatureKind::Point => beats(floor.point, s),
                    FeatureKind::Area => beats(floor.area, s),
                    FeatureKind::LabelledArea => beats(floor.point, s) || beats(floor.area, s),
                    FeatureKind::Line | FeatureKind::None => false,
                };
                // a gate that stays hidden lifts nobody into view
                useful && tile.shows(s)
            },
        )
    });
    let mut index = DonorIndex::new(tile.zoom);
    let mut any = false;
    for (tiler, cut) in donors.iter().zip(cuts) {
        for (layer, features) in cut.into_iter().flatten() {
            for f in features {
                let (Some(i), scamin) = (f.feature, own_scamin(tiler, &f)) else {
                    continue; // the cell's `_nodata`
                };
                let i = i as usize;
                any = true;
                match f.geom {
                    MvtGeometry::Points(pts) => index.add_point(
                        layer,
                        pts[0],
                        text(&tiler.tags, i, "OBJNAM"),
                        text(&tiler.tags, i, "COLOUR"),
                        scamin,
                    ),
                    MvtGeometry::Polygons(rings) => {
                        index.add_area(layer, signature(&tiler.tags, i), rings, scamin)
                    }
                    MvtGeometry::Lines(_) => {}
                }
            }
        }
    }
    any.then_some(index)
}

fn text(tags: &CellTags, feature: usize, key: &str) -> Option<String> {
    tags.get(feature, key).map(merge::tag_string)
}

/// Every tag but the gate: what two copies of one area must agree on.
fn signature(tags: &CellTags, feature: usize) -> Vec<(String, String)> {
    tags.iter(feature)
        .filter(|(k, _)| *k != "scamin")
        .map(|(k, v)| (k.to_string(), merge::tag_string(v)))
        .collect()
}

/// The higher gate some donor gives this survivor, if any does.
fn lift(
    index: &DonorIndex,
    layer: &str,
    tiler: &CellTiler,
    f: &CutFeature,
    own: i64,
    zoom: u8,
) -> Option<i64> {
    if !index.has_layer(layer) {
        return None;
    }
    let i = f.feature? as usize;
    let max = match &f.geom {
        MvtGeometry::Points(pts) => index.max_point_scamin(
            layer,
            pts[0],
            text(&tiler.tags, i, "OBJNAM").as_deref(),
            text(&tiler.tags, i, "COLOUR").as_deref(),
            zoom,
        ),
        MvtGeometry::Polygons(rings) => {
            if !index.has_areas(layer) {
                return None;
            }
            index.max_area_scamin(layer, &signature(&tiler.tags, i), rings)
        }
        MvtGeometry::Lines(_) => None,
    };
    max.filter(|&m| m > own)
}

/// [`merge::dissolve_claims`] over placed claims; the first one's owner keeps
/// the dissolved shape.
fn dissolve(claims: &mut Vec<Placed>) {
    if claims.len() < 2 {
        return;
    }
    let mut plain: Vec<MvtFeature> = claims
        .iter_mut()
        .map(|p| MvtFeature {
            id: None,
            tags: Vec::new(),
            geom: std::mem::replace(&mut p.feature.geom, MvtGeometry::Points(Vec::new())),
        })
        .collect();
    merge::dissolve_claims(&mut plain);
    claims.truncate(plain.len());
    for (p, f) in claims.iter_mut().zip(plain) {
        p.feature.geom = f.geom;
    }
}

/// One layer's key and value tables, numbered by first use.
#[derive(Default)]
struct Tables<'a> {
    keys: Vec<&'a str>,
    key_idx: HashMap<&'a str, u32>,
    values: Vec<Cow<'a, [u8]>>,
    value_idx: HashMap<Cow<'a, [u8]>, u32>,
}

impl<'a> Tables<'a> {
    fn key(&mut self, k: &'a str) -> u32 {
        *self.key_idx.entry(k).or_insert_with(|| {
            self.keys.push(k);
            (self.keys.len() - 1) as u32
        })
    }

    fn value(&mut self, v: Cow<'a, [u8]>) -> u32 {
        if let Some(i) = self.value_idx.get(&v) {
            return *i;
        }
        let i = self.values.len() as u32;
        self.values.push(v.clone());
        self.value_idx.insert(v, i);
        i
    }
}

/// A cell's interned tag numbers → the current layer's, so a repeated tag
/// costs an array read and not a hash. Stamped per layer, never cleared.
struct Remap {
    keys: Vec<(u32, u32)>,
    values: Vec<(u32, u32)>,
}

fn remapped(slot: &mut (u32, u32), layer: u32, find: impl FnOnce() -> u32) -> u32 {
    if slot.0 != layer {
        *slot = (layer, find());
    }
    slot.1
}

/// `at_max`: the tile is at the finest zoom, where the old pipeline skipped
/// its last decode, and with it the sort that put `set` and a raised `scamin`
/// among the other tags. They trail there.
fn encode(layers: &BTreeMap<&str, Vec<Placed>>, kept: &[UnionCell<'_>], at_max: bool) -> Vec<u8> {
    let mut remaps: Vec<Option<Remap>> = kept.iter().map(|_| None).collect();
    let set_values: Vec<Vec<u8>> = kept
        .iter()
        .map(|c| encode_value(&TagValue::Str(c.set_id.to_string())))
        .collect();
    let mut out = Vec::new();
    let mut body: Vec<u8> = Vec::new();
    let mut feature_buf: Vec<u8> = Vec::new();
    let mut packed: Vec<u8> = Vec::new();
    let mut tag_ints: Vec<u32> = Vec::new();
    for (stamp, (name, features)) in (1u32..).zip(layers) {
        let mut tables = Tables::default();
        body.clear();
        write_varint_field(&mut body, 15, 2); // Layer.version
        write_len_field(&mut body, 1, name.as_bytes()); // Layer.name
        for p in features {
            tag_ints.clear();
            if let Some(c) = p.cut {
                let c = c as usize;
                let tags = &kept[c].tiler.tags;
                let remap = remaps[c].get_or_insert_with(|| Remap {
                    keys: vec![(0, 0); tags.keys.len()],
                    values: vec![(0, 0); tags.values.len()],
                });
                let depth = p
                    .feature
                    .depth
                    .map(|z| ("DEPTH", Cow::Owned(encode_value(&TagValue::Double(z)))));
                let scamin = p
                    .lifted
                    .map(|v| ("scamin", Cow::Owned(encode_value(&TagValue::Int(v)))));
                let set = Some(("set", Cow::Borrowed(set_values[c].as_slice())));
                // in key order, and winning over the feature's own tag
                let (sorted, trailing) = if at_max {
                    ([depth, None, None], [scamin, set])
                } else {
                    ([depth, scamin, set], [None, None])
                };
                let mut sorted = sorted.into_iter().flatten().peekable();
                let pairs = p
                    .feature
                    .feature
                    .map_or(&[][..], |i| tags.pairs(i as usize));
                for &(k, v) in pairs {
                    let key = tags.keys[k as usize].as_str();
                    while let Some((ek, ev)) = sorted.next_if(|(ek, _)| *ek < key) {
                        tag_ints.push(tables.key(ek));
                        tag_ints.push(tables.value(ev));
                    }
                    if sorted.peek().is_some_and(|(ek, _)| *ek == key)
                        || (at_max && p.lifted.is_some() && key == "scamin")
                    {
                        continue;
                    }
                    tag_ints.push(remapped(&mut remap.keys[k as usize], stamp, || {
                        tables.key(key)
                    }));
                    tag_ints.push(remapped(&mut remap.values[v as usize], stamp, || {
                        tables.value(Cow::Borrowed(&tags.values[v as usize].1))
                    }));
                }
                for (ek, ev) in sorted.chain(trailing.into_iter().flatten()) {
                    tag_ints.push(tables.key(ek));
                    tag_ints.push(tables.value(ev));
                }
            }

            feature_buf.clear();
            if let Some(id) = p.feature.id {
                write_varint_field(&mut feature_buf, 1, id); // Feature.id
            }
            let mut write_packed = |field: u32, ints: &[u32]| {
                packed.clear();
                for &i in ints {
                    write_varint(&mut packed, u64::from(i));
                }
                write_len_field(&mut feature_buf, field, &packed);
            };
            write_packed(2, &tag_ints); // Feature.tags
            let commands = geometry_commands(&p.feature.geom);
            let geom_type = match &p.feature.geom {
                MvtGeometry::Points(_) => 1,
                MvtGeometry::Lines(_) => 2,
                MvtGeometry::Polygons(_) => 3,
            };
            // Feature.type goes between the two packed fields
            packed.clear();
            for c in commands {
                write_varint(&mut packed, u64::from(c));
            }
            write_varint_field(&mut feature_buf, 3, geom_type);
            write_len_field(&mut feature_buf, 4, &packed); // Feature.geometry
            write_len_field(&mut body, 2, &feature_buf); // Layer.features
        }
        for k in &tables.keys {
            write_len_field(&mut body, 3, k.as_bytes()); // Layer.keys
        }
        for v in &tables.values {
            write_len_field(&mut body, 4, v); // Layer.values
        }
        write_varint_field(&mut body, 5, u64::from(EXTENT)); // Layer.extent
        write_len_field(&mut out, 3, &body); // Tile.layers
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::coords::{lat_lon_to_world, WorldXy, WORLD_MIN};
    use crate::coverage::cell_coverage;
    use crate::model::{AttrValue, Cell, CellMeta, Feature, Geometry, PointZ, Polygon};
    use crate::mvt::merge::{merge_tiles_reconciled_tagged, merge_tiles_tagged};
    use crate::mvt::{drop_scamin_hidden_tile, nodata_tile, world_per_tile};

    const LAT: f64 = 55.70;
    const LON: f64 = 12.60;

    fn at(dlat: f64, dlon: f64) -> WorldXy {
        lat_lon_to_world(LAT + dlat, LON + dlon)
    }

    fn square(dlat: f64, dlon: f64, r: f64) -> Vec<WorldXy> {
        [
            (1.0, -1.0),
            (1.0, 1.0),
            (-1.0, 1.0),
            (-1.0, -1.0),
            (1.0, -1.0),
        ]
        .iter()
        .map(|(a, b)| at(dlat + a * r, dlon + b * r))
        .collect()
    }

    fn area(dlat: f64, dlon: f64, r: f64) -> Geometry {
        Geometry::Areas(vec![Polygon {
            outer: square(dlat, dlon, r),
            holes: vec![square(dlat, dlon, r / 3.0)],
        }])
    }

    fn feature(acronym: &str, attrs: &[(&str, AttrValue)], geometry: Geometry) -> Feature {
        let attrs = attrs
            .iter()
            .map(|(k, v)| (k.to_string(), v.clone()))
            .collect();
        Feature::new(17, acronym.into(), attrs, Some(geometry))
    }

    /// A cell with every kind of feature, gated at `scamin`, the same objects
    /// in each so that cells reconcile with one another. `reach` sizes its
    /// coverage; `nudge` moves the buoy a hair, as two surveys would.
    fn cell(name: &str, reach: f64, scamin: i64, nudge: f64) -> CellTiler {
        let gate = || ("scamin", AttrValue::Int(scamin));
        let text = |s: &str| AttrValue::Str(s.into());
        let covr = |catcov, r| {
            feature(
                "M_COVR",
                &[("CATCOV", AttrValue::Int(catcov))],
                Geometry::Areas(vec![Polygon {
                    outer: square(0.0, 0.0, r),
                    holes: vec![],
                }]),
            )
        };
        let mut features = vec![
            covr(1, reach),
            covr(2, reach / 8.0),
            feature(
                "DEPARE",
                &[("DRVAL1", AttrValue::Float(5.0))],
                area(0.0, 0.0, 0.02),
            ),
            feature(
                "BOYLAT",
                // `zz` sorts after `set` and `scamin`, the rest before
                &[("COLOUR", AttrValue::Int(3)), gate(), ("zz", text("last"))],
                Geometry::Point(at(0.006 + nudge, 0.004)),
            ),
            feature(
                "BOYLAT",
                &[
                    ("COLOUR", AttrValue::Int(4)),
                    ("OBJNAM", text("Århus  N")),
                    gate(),
                ],
                Geometry::Point(at(-0.006, 0.004 + nudge)),
            ),
            feature(
                "RESARE",
                &[("CATREA", AttrValue::Int(4)), gate(), ("sym", text("X"))],
                area(0.004, -0.004, 0.003),
            ),
            feature(
                "DEPCNT",
                &[gate()],
                Geometry::Lines(vec![vec![at(-0.03, -0.03), at(0.01, 0.0), at(0.03, 0.03)]]),
            ),
            feature(
                "SOUNDG",
                &[gate(), ("QUASOU", AttrValue::Int(6))],
                Geometry::MultiPoint(
                    (0..6)
                        .map(|i| PointZ {
                            pos: at(0.002 * i as f64, -0.001 * i as f64),
                            z: 1.5 * i as f64,
                        })
                        .collect(),
                ),
            ),
        ];
        for (i, f) in features.iter_mut().enumerate() {
            f.rcid = Some(i as u32 + 1);
        }
        CellTiler::new(Cell {
            meta: CellMeta {
                name: name.into(),
                ..CellMeta::default()
            },
            features,
            extent: Default::default(),
        })
    }

    /// The pipeline [`render`] stands in for, through the wire format.
    fn through_the_wire(kept: &[UnionCell<'_>], donors: &[&CellTiler], t: &UnionTile) -> Vec<u8> {
        let (z, x, y) = (t.zoom, t.x, t.y);
        let mut cuts = Vec::new();
        let mut sets = Vec::new();
        if t.claim {
            cuts.push(nodata_tile());
            sets.push(None);
        }
        for c in kept {
            if let Some(cut) = c.tiler.cut_with(z, x, y, &c.finer) {
                cuts.push(cut);
                sets.push(Some(c.set_id.to_string()));
            }
        }
        let donors: Vec<Vec<u8>> = donors.iter().filter_map(|d| d.cut(z, x, y)).collect();
        let merged = if donors.is_empty() {
            merge_tiles_tagged(&cuts, &sets)
        } else {
            merge_tiles_reconciled_tagged(&cuts, &sets, &donors, z)
        };
        drop_scamin_hidden_tile(&merged.unwrap(), z, t.max_zoom, t.bias).unwrap()
    }

    fn tile(zoom: u8, max_zoom: u8, keep: Keep, parallelism: usize, claim: bool) -> UnionTile {
        let p = at(0.001, 0.001);
        let col = |w: i32| ((w as i64 - WORLD_MIN as i64) / world_per_tile(zoom)) as u32;
        UnionTile {
            zoom,
            x: col(p.x),
            y: col(p.y),
            claim,
            max_zoom,
            bias: ScaminBias::new(1.25, 0.9, 350_000.0),
            parallelism,
            keep,
        }
    }

    #[test]
    fn same_bytes_as_the_pipeline_through_the_wire() {
        let coarse = cell("COARSE", 0.05, 700_000, 0.0);
        let middle = cell("MIDDLE", 0.02, 90_000, 0.000_001);
        let fine = cell("FINE", 0.005, 12_000, 0.000_002);
        let cover = |t: &CellTiler| cell_coverage(t.cell()).unwrap();
        let (cov_middle, cov_fine) = (cover(&middle), cover(&fine));
        let kept = [
            UnionCell {
                tiler: &coarse,
                finer: vec![&cov_middle, &cov_fine],
                set_id: "a-set",
            },
            UnionCell {
                tiler: &middle,
                finer: vec![&cov_fine],
                set_id: "b-set",
            },
            UnionCell {
                tiler: &fine,
                finer: vec![],
                set_id: "a-set",
            },
        ];
        let donors = [&coarse, &middle, &fine];
        let mut lifted = 0;
        for zoom in 6..=16 {
            for max_zoom in [12, 16] {
                for claim in [false, true] {
                    for donors in [&donors[..], &[]] {
                        let t = tile(zoom, max_zoom, Keep::Nothing, 1, claim);
                        let want = through_the_wire(&kept, donors, &t);
                        assert_eq!(render(&kept, donors, &t), want, "{t:?}");
                        lifted += usize::from(want != through_the_wire(&kept, &[], &t));
                        for parallelism in [1, 4] {
                            let t = tile(zoom, max_zoom, Keep::Reuse, parallelism, claim);
                            assert_eq!(render(&kept, donors, &t), want, "{t:?}");
                        }
                    }
                }
            }
        }
        assert!(lifted > 4, "the donors never mattered ({lifted})");
    }

    #[test]
    fn nothing_there_is_an_empty_tile() {
        let c = cell("ONE", 0.05, 90_000, 0.0);
        let kept = [UnionCell {
            tiler: &c,
            finer: vec![],
            set_id: "s",
        }];
        let mut t = tile(12, 16, Keep::Nothing, 1, false);
        t.x += 100;
        assert!(render(&kept, &[], &t).is_empty());
    }

    #[test]
    fn prepared_geometry_is_kept_only_on_request_and_for_one_zoom() {
        let c = cell("ONE", 0.05, 90_000, 0.0);
        let cut = |zoom, keep| {
            let kept = [UnionCell {
                tiler: &c,
                finer: vec![],
                set_id: "s",
            }];
            render(&kept, &[], &tile(zoom, 16, keep, 1, false));
        };
        cut(12, Keep::Nothing);
        assert_eq!(c.prepared_bytes(), 0);
        cut(12, Keep::Reuse);
        assert!(c.prepared_bytes() > 0);
        let zoom = || c.prepared.read().unwrap().as_ref().map(|p| p.zoom);
        cut(13, Keep::Nothing); // a live request elsewhere leaves it alone
        assert_eq!(zoom(), Some(12));
        cut(13, Keep::Reuse);
        assert_eq!(zoom(), Some(13));
        c.release_prepared();
        assert_eq!(c.prepared_bytes(), 0);
    }
}
