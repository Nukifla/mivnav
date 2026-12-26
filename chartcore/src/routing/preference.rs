// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! Soft routing-cost zones: charted areas a route may cross but should be
//! biased away from (traffic separation, anchorages, caution and restricted
//! areas, cables and pipelines, poorly surveyed water) or toward (fairways,
//! recommended tracks, navigation lines, deep-water route parts). Hard dangers
//! live in `routing::hazards`. This module only builds the ring unions; the
//! search turns them into a cost.
//!
//! Areas are not buffered: the charted boundary is what matters. Lines and
//! points get a small fixed width, see
//! `hazards::push_preferred_route_geometry`.
//!
//! Classes that ask for the same thing share one union and one weight. The
//! union is a real boolean one, so overlapping features (a recommended track
//! inside a fairway) count once, never twice.

use crate::model::Cell;
use crate::routing::hazards::{
    asks_for_caution, entry_prohibited, finish_union, push_areas, push_preferred_route_geometry,
    push_soft_avoid_geometry, restricts_passage, HazardIndex, ENTRY_RESTRICTABLE_CLASSES,
};

/// Traffic separation, to avoid: lane parts, separation zones, roundabouts,
/// crossings, and the precautionary areas where lanes converge. Not `ISTZNE`
/// (inshore traffic zone): COLREG Rule 10(d) lets small craft and sailing
/// vessels use it instead of the lanes.
const TSS_AVOID_CLASSES: [&str; 5] = ["TSSLPT", "TSEZNE", "TSSRON", "TSSCRS", "PRCARE"];

/// The "prefer if it connects" family. Per `s57objectclasses.csv`: `FAIRWY`
/// and `DWRTPT` ("Deep water route part") are area-only, `NAVLNE` is
/// line-only, `RECTRC` permits either. Shares
/// `RoutingConfig.fairway_preference_weight`.
const PREFERRED_ROUTE_CLASSES: [&str; 4] = ["FAIRWY", "RECTRC", "NAVLNE", "DWRTPT"];

/// Submarine cables and pipelines: do not run along them or anchor near them.
/// `CBLSUB` is line-only, `PIPSOL` point or line, so this family is always
/// buffered (see [`push_soft_avoid_geometry`]).
///
/// Its weight is separate from [`CAUTION_AVOID_CLASSES`] because the reason
/// differs: a cable matters for ground tackle, a caution area for navigation.
/// The cost grows with the distance spent inside, so crossing one is cheap.
const CABLE_AVOID_CLASSES: [&str; 2] = ["CBLSUB", "PIPSOL"];

/// The "navigate with more caution" family. `RESARE` joins it too, when it is
/// not already hard-blocked; see [`build_caution_union`].
const CAUTION_AVOID_CLASSES: [&str; 3] = ["ACHARE", "CTNARE", "OSPARE"];

/// The lowest `CATZOC` value that counts as low confidence. The S-57 values:
/// `1`=A1, `2`=A2, `3`=B, `4`=C, `5`=D, `6`=U (unassessed).
pub(crate) const CATZOC_LOW_CONFIDENCE_MIN: i64 = 4;

/// The union of every `M_QUAL` zone in `cell` with a low-confidence `CATZOC`
/// (see [`CATZOC_LOW_CONFIDENCE_MIN`]) and every `UNSARE` (unsurveyed area).
/// `None` when there is none.
///
/// The cut is between B and C because the IHO definitions step there: A1, A2
/// and B have 5-50 m position accuracy and at least a partial systematic
/// search, while C allows 500 m and says large depth anomalies may be
/// expected. One flat weight, like the other zones. `UNSARE` is the extreme
/// case of the same concern, so it joins here instead of blocking; a chart
/// with nothing better nearby still gives a route.
pub fn build_low_confidence_survey_union(cell: &Cell) -> Option<HazardIndex> {
    let mut polys = Vec::new();
    for f in &cell.features {
        match f.acronym.as_str() {
            "M_QUAL" => {
                let catzoc = f.attr("CATZOC").and_then(crate::model::AttrValue::as_int);
                // No CATZOC on an M_QUAL counts as low confidence: it is no
                // evidence that the survey was good.
                let low_confidence = catzoc.is_none_or(|v| v >= CATZOC_LOW_CONFIDENCE_MIN);
                if low_confidence {
                    push_areas(f, 0.0, &mut polys);
                }
            }
            "UNSARE" => push_areas(f, 0.0, &mut polys),
            _ => {}
        }
    }
    finish_union(polys)
}

/// The union of every `UNSARE` polygon in `cell` alone. `None` when `cell`
/// charts none.
///
/// Not a cost: a caller runs a finished route's legs against it to flag
/// stretches that cross unsurveyed water (`check_manually_legs`). It never
/// alters or refuses a route. Low-`CATZOC` zones are left out, because they
/// were surveyed, if imprecisely.
pub fn build_unsurveyed_union(cell: &Cell) -> Option<HazardIndex> {
    build_class_union(cell, &["UNSARE"])
}

/// The union of every TSS-family area feature in `cell` — see
/// [`TSS_AVOID_CLASSES`]. `None` when `cell` charts none of them.
pub fn build_tss_union(cell: &Cell) -> Option<HazardIndex> {
    build_class_union(cell, &TSS_AVOID_CLASSES)
}

/// The union of every cable/pipeline feature in `cell` — see
/// [`CABLE_AVOID_CLASSES`]. `None` when `cell` charts neither class.
pub fn build_cable_union(cell: &Cell) -> Option<HazardIndex> {
    let mut polys = Vec::new();
    for f in &cell.features {
        if CABLE_AVOID_CLASSES.contains(&f.acronym.as_str()) {
            push_soft_avoid_geometry(f, &mut polys);
        }
    }
    finish_union(polys)
}

/// The union of every "navigate with caution" feature in `cell`:
/// [`CAUTION_AVOID_CLASSES`] (those [`asks_for_caution`] says matter) plus any
/// `RESARE` that restricts passage and is not already hard-blocked by
/// `hazards::build_hazard_index`.
///
/// Both sides use the same [`entry_prohibited`], so a feature is never both
/// blocked and penalized. `MIPARE` without an entry ban is routed straight
/// through.
pub fn build_caution_union(cell: &Cell) -> Option<HazardIndex> {
    let mut polys = Vec::new();
    for f in &cell.features {
        let acronym = f.acronym.as_str();
        if CAUTION_AVOID_CLASSES.contains(&acronym) {
            if asks_for_caution(f) {
                push_soft_avoid_geometry(f, &mut polys);
            }
        } else if ENTRY_RESTRICTABLE_CLASSES.contains(&acronym)
            && acronym != "MIPARE" // firing areas: routed straight through
            && !entry_prohibited(f)
            && restricts_passage(f)
        {
            push_soft_avoid_geometry(f, &mut polys);
        }
    }
    finish_union(polys)
}

/// The union of every preferred-route feature in `cell` — see
/// [`PREFERRED_ROUTE_CLASSES`]. `None` when `cell` charts none.
pub fn build_preferred_route_union(cell: &Cell) -> Option<HazardIndex> {
    let mut polys = Vec::new();
    for f in &cell.features {
        if PREFERRED_ROUTE_CLASSES.contains(&f.acronym.as_str()) {
            push_preferred_route_geometry(f, &mut polys);
        }
    }
    finish_union(polys)
}

fn build_class_union(cell: &Cell, classes: &[&str]) -> Option<HazardIndex> {
    let mut polys = Vec::new();
    for f in &cell.features {
        if classes.contains(&f.acronym.as_str()) {
            push_areas(f, 0.0, &mut polys);
        }
    }
    finish_union(polys)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::coords::lat_lon_to_world;
    use crate::model::{CellMeta, Feature, Geometry, Polygon};
    use std::collections::BTreeMap;

    const LAT: f64 = 55.0;
    const LON: f64 = 12.0;

    fn cell(features: Vec<Feature>) -> Cell {
        let mut extent = crate::coords::Extent::invalid();
        for f in &features {
            extent.extend(&f.extent);
        }
        Cell {
            meta: CellMeta::default(),
            features,
            extent,
        }
    }

    /// A square ring `half_side_m` metres from centre to edge, centred on
    /// `(lat, lon)` — same helper shape as `hazards.rs`'s own tests.
    fn square(lat: f64, lon: f64, half_side_m: f64) -> Vec<crate::coords::WorldXy> {
        let dlat = half_side_m / 111_320.0;
        let dlon = half_side_m / (111_320.0 * lat.to_radians().cos());
        vec![
            lat_lon_to_world(lat - dlat, lon - dlon),
            lat_lon_to_world(lat - dlat, lon + dlon),
            lat_lon_to_world(lat + dlat, lon + dlon),
            lat_lon_to_world(lat + dlat, lon - dlon),
            lat_lon_to_world(lat - dlat, lon - dlon),
        ]
    }

    fn area_feature(class: &str, lat: f64, lon: f64, half_side_m: f64) -> Feature {
        let mut ring = square(lat, lon, half_side_m);
        ring.pop(); // `Polygon.outer` is not repeat-closed, unlike the `square` test helper's own ring
        Feature::new(
            1,
            class.into(),
            BTreeMap::new(),
            Some(Geometry::Areas(vec![Polygon {
                outer: ring,
                holes: vec![],
            }])),
        )
    }

    /// A short straight line, `half_len_m` either side of `(lat, lon)` along
    /// the parallel.
    fn line_feature(class: &str, lat: f64, lon: f64, half_len_m: f64) -> Feature {
        let dlon = half_len_m / (111_320.0 * lat.to_radians().cos());
        let line = vec![
            lat_lon_to_world(lat, lon - dlon),
            lat_lon_to_world(lat, lon + dlon),
        ];
        Feature::new(
            1,
            class.into(),
            BTreeMap::new(),
            Some(Geometry::Lines(vec![line])),
        )
    }

    #[test]
    fn preferred_route_union_includes_all_four_classes() {
        for class in ["FAIRWY", "RECTRC", "NAVLNE", "DWRTPT"] {
            let f = if class == "NAVLNE" {
                line_feature(class, LAT, LON, 2_000.0)
            } else {
                area_feature(class, LAT, LON, 200.0)
            };
            let c = cell(vec![f]);
            assert!(
                build_preferred_route_union(&c).is_some(),
                "{class} must join the preferred-route union"
            );
        }
    }

    #[test]
    fn preferred_route_union_ignores_unrelated_classes() {
        let c = cell(vec![area_feature("LNDARE", LAT, LON, 200.0)]);
        assert!(build_preferred_route_union(&c).is_none());
    }

    #[test]
    fn dwrtpt_area_geometry_is_unbuffered_like_fairwy() {
        // "Deep water route part" is area-only in S-57, like FAIRWY: the
        // union's extent must match a FAIRWY area of the same size, with no
        // buffer.
        let half_side_m = 200.0;
        let dwrtpt = cell(vec![area_feature("DWRTPT", LAT, LON, half_side_m)]);
        let fairwy = cell(vec![area_feature("FAIRWY", LAT, LON, half_side_m)]);
        let dwrtpt_idx = build_preferred_route_union(&dwrtpt).expect("a charted DWRTPT area");
        let fairwy_idx = build_preferred_route_union(&fairwy).expect("a charted FAIRWY area");
        assert_eq!(
            dwrtpt_idx.extent, fairwy_idx.extent,
            "an Area-geometry DWRTPT must union identically to the same-size FAIRWY, unbuffered"
        );
    }

    #[test]
    fn navlne_line_geometry_gets_a_real_non_degenerate_buffer() {
        // Without a line buffer a zero-width NAVLNE would vanish from the
        // union.
        let c = cell(vec![line_feature("NAVLNE", LAT, LON, 3_000.0)]);
        let idx = build_preferred_route_union(&c).expect("a charted NAVLNE line");
        assert!(idx.extent.valid);
        let width_world = idx.extent.ymax - idx.extent.ymin;
        assert!(
            width_world > 0,
            "a line-geometry preference zone must have real width, not a degenerate sliver: {idx:?}"
        );
    }

    #[test]
    fn rectrc_as_a_line_also_gets_buffered() {
        // RECTRC permits either line or area geometry, so the line arm must be
        // reachable for it too.
        let c = cell(vec![line_feature("RECTRC", LAT, LON, 3_000.0)]);
        let idx = build_preferred_route_union(&c).expect("a line-charted RECTRC");
        assert!(idx.extent.ymax - idx.extent.ymin > 0);
    }

    #[test]
    fn overlapping_fairwy_and_rectrc_union_into_one_clean_region() {
        // A recommended track running straight through a fairway: the two
        // overlapping rings must become one clean union, so the water is
        // discounted once.
        let fairway = area_feature("FAIRWY", LAT, LON, 1_000.0);
        let rectrc = area_feature("RECTRC", LAT, LON, 600.0); // fully inside the fairway
        let c = cell(vec![fairway, rectrc]);
        let idx = build_preferred_route_union(&c).expect("a real union");
        // A RECTRC fully enclosed by FAIRWY must not add a second ring or a
        // hole: the union's extent is the fairway's own, and the fairway's
        // centre is inside it.
        assert!(crate::routing::hazards::rings_contain(
            &idx.rings,
            lat_lon_to_world(LAT, LON)
        ));
    }

    // ── Cable/pipeline and caution soft-avoid unions ────────────────────

    use crate::model::AttrValue;

    fn point_feature(class: &str, lat: f64, lon: f64) -> Feature {
        Feature::new(
            1,
            class.into(),
            BTreeMap::new(),
            Some(Geometry::Point(lat_lon_to_world(lat, lon))),
        )
    }

    fn resare_with_restrn(class: &str, lat: f64, lon: f64, restrn: Option<Vec<i64>>) -> Feature {
        let mut attrs = BTreeMap::new();
        if let Some(vals) = restrn {
            attrs.insert("RESTRN".to_string(), AttrValue::IntList(vals));
        }
        Feature::new(
            1,
            class.into(),
            attrs,
            Some(Geometry::Areas(vec![Polygon {
                outer: {
                    let mut ring = square(lat, lon, 200.0);
                    ring.pop();
                    ring
                },
                holes: vec![],
            }])),
        )
    }

    #[test]
    fn cable_union_includes_cblsub_and_pipsol() {
        // CBLSUB is line-only, PIPSOL point or line: exercise both shapes.
        let cblsub = cell(vec![line_feature("CBLSUB", LAT, LON, 2_000.0)]);
        let pipsol_line = cell(vec![line_feature("PIPSOL", LAT, LON, 2_000.0)]);
        let pipsol_point = cell(vec![point_feature("PIPSOL", LAT, LON)]);
        assert!(
            build_cable_union(&cblsub).is_some(),
            "a charted CBLSUB line"
        );
        assert!(
            build_cable_union(&pipsol_line).is_some(),
            "a charted PIPSOL line"
        );
        assert!(
            build_cable_union(&pipsol_point).is_some(),
            "a charted PIPSOL point"
        );
    }

    #[test]
    fn cable_union_ignores_unrelated_classes() {
        let c = cell(vec![area_feature("ACHARE", LAT, LON, 200.0)]);
        assert!(build_cable_union(&c).is_none());
    }

    #[test]
    fn cable_point_and_line_geometry_get_a_real_non_degenerate_buffer() {
        // Neither CBLSUB nor PIPSOL ever charts area geometry: without a
        // nominal buffer both would vanish from the union.
        let line = cell(vec![line_feature("CBLSUB", LAT, LON, 3_000.0)]);
        let point = cell(vec![point_feature("PIPSOL", LAT, LON)]);
        for idx in [
            build_cable_union(&line).expect("a charted CBLSUB line"),
            build_cable_union(&point).expect("a charted PIPSOL point"),
        ] {
            assert!(idx.extent.valid);
            let width_world = idx.extent.ymax - idx.extent.ymin;
            assert!(
                width_world > 0,
                "a cable/pipeline soft-avoid zone must have real width: {idx:?}"
            );
        }
    }

    #[test]
    fn caution_union_includes_achare_and_ctnare() {
        for class in ["ACHARE", "CTNARE"] {
            let c = cell(vec![area_feature(class, LAT, LON, 200.0)]);
            assert!(
                build_caution_union(&c).is_some(),
                "{class} must join the caution union"
            );
        }
    }

    #[test]
    fn a_wind_farm_is_avoided_but_no_other_production_area() {
        let costs = |kind: Option<i64>| {
            let mut f = area_feature("OSPARE", LAT, LON, 200.0);
            if let Some(k) = kind {
                f.attributes.insert("CATPRA".into(), AttrValue::Int(k));
            }
            build_caution_union(&cell(vec![f])).is_some()
        };
        assert!(costs(Some(9)));
        assert!(!costs(Some(1)) && !costs(None));
    }

    #[test]
    fn a_caution_area_about_the_bottom_only_is_not_avoided() {
        let costs = |text: Option<&str>| {
            let mut f = area_feature("CTNARE", LAT, LON, 200.0);
            if let Some(t) = text {
                f.attributes
                    .insert("INFORM".into(), AttrValue::Str(t.into()));
            }
            build_caution_union(&cell(vec![f])).is_some()
        };
        for text in [
            "Anchoring, fishing and seabed operations not advisable.",
            "Anchoring and fishing not advisable",
            "Anchoring to be avoided",
            "Warning against anchoring, fishing with bottom-trawling fishing equipment, and \
             seabed activities due to the suspected presence of seabed mines or other \
             explosive ordnance.",
        ] {
            assert!(!costs(Some(text)), "{text}");
        }
        for text in [
            "Danger area",
            "Navigation to be avoided",
            "Explosives",
            "Until 1 May, dredging in the area. Anchoring prohibited.",
            "Until further notice, a marine farm has been reported in the area",
        ] {
            assert!(costs(Some(text)), "{text}");
        }
        assert!(costs(None), "no text says nothing");
    }

    #[test]
    fn caution_union_ignores_unrelated_classes() {
        let c = cell(vec![area_feature("LNDARE", LAT, LON, 200.0)]);
        assert!(build_caution_union(&c).is_none());
    }

    #[test]
    fn caution_union_includes_resare_when_restrn_restricts_passage_without_prohibiting() {
        // Speed restricted (27): legal to transit, but it does govern
        // passage, so it costs.
        let c = cell(vec![resare_with_restrn("RESARE", LAT, LON, Some(vec![27]))]);
        assert!(build_caution_union(&c).is_some());
    }

    #[test]
    fn caution_union_ignores_resare_restricting_only_fishing_or_anchoring() {
        // Fishing prohibited (3), anchoring prohibited (1): nothing a
        // passing boat does, so no reason to route round it.
        for restrn in [vec![3], vec![1, 3]] {
            let c = cell(vec![resare_with_restrn("RESARE", LAT, LON, Some(restrn))]);
            assert!(build_caution_union(&c).is_none());
        }
    }

    #[test]
    fn caution_union_excludes_resare_when_restrn_prohibits_entry() {
        // RESTRN contains 7: `hazards::build_hazard_index` already blocks
        // this, so the soft-avoid tier must not claim it too.
        let c = cell(vec![resare_with_restrn("RESARE", LAT, LON, Some(vec![7]))]);
        assert!(build_caution_union(&c).is_none());
    }

    #[test]
    fn caution_union_ignores_firing_areas() {
        // MIPARE (military practice / firing area) is routed straight through.
        for restrn in [None, Some(vec![27])] {
            let c = cell(vec![resare_with_restrn("MIPARE", LAT, LON, restrn)]);
            assert!(build_caution_union(&c).is_none());
        }
    }

    #[test]
    fn caution_union_includes_a_resare_with_no_restrn_attribute_at_all() {
        // No RESTRN at all: `entry_prohibited` reads this as `false`, so it
        // lands in the soft-avoid tier instead of being dropped or blocked.
        let c = cell(vec![resare_with_restrn("RESARE", LAT, LON, None)]);
        assert!(build_caution_union(&c).is_some());
    }

    #[test]
    fn resare_hard_block_and_soft_avoid_are_mutually_exclusive_across_every_restrn_case() {
        // For a spread of RESTRN values (including absent), a RESARE/MIPARE is
        // never claimed by both `hazards::build_hazard_index` (hard block) and
        // `build_caution_union` (soft avoid). Neither claims it only when its
        // RESTRN says nothing about passage (see `hazards::PASSAGE_RESTRN`) or
        // it is a MIPARE without an entry ban.
        for restrn in [
            None,
            Some(vec![3]),
            Some(vec![7]),
            Some(vec![3, 7]),
            Some(vec![1, 2]),
            Some(vec![27]),
        ] {
            for class in ["RESARE", "MIPARE"] {
                let c = cell(vec![resare_with_restrn(class, LAT, LON, restrn.clone())]);
                let hard = crate::routing::hazards::build_hazard_index(&c, 2.0, 0.0, 0.0).is_some();
                let soft = build_caution_union(&c).is_some();
                let passage = if class == "MIPARE" {
                    restrn.as_ref().is_some_and(|v| v.contains(&7))
                } else {
                    restrn.as_ref().is_none_or(|v| {
                        v.iter()
                            .any(|x| crate::routing::hazards::PASSAGE_RESTRN.contains(x))
                    })
                };
                assert!(
                    !(hard && soft) && (hard || soft) == passage,
                    "{class} with RESTRN={restrn:?}: hard={hard}, soft={soft}, passage={passage}"
                );
            }
        }
    }

    #[test]
    fn overlapping_achare_and_ctnare_union_into_one_clean_region() {
        // Overlapping caution-family water must become one clean region, so it
        // is penalized once.
        let achare = area_feature("ACHARE", LAT, LON, 1_000.0);
        let ctnare = area_feature("CTNARE", LAT, LON, 600.0); // fully inside
        let c = cell(vec![achare, ctnare]);
        let idx = build_caution_union(&c).expect("a real union");
        assert!(crate::routing::hazards::rings_contain(
            &idx.rings,
            lat_lon_to_world(LAT, LON)
        ));
    }

    // ── Low-confidence-survey (M_QUAL/CATZOC) union ─────────────────────

    fn mqual_feature(lat: f64, lon: f64, half_side_m: f64, catzoc: Option<i64>) -> Feature {
        let mut attrs = BTreeMap::new();
        if let Some(v) = catzoc {
            attrs.insert("CATZOC".to_string(), AttrValue::Int(v));
        }
        Feature::new(
            308, // M_QUAL's own S-57 object class code
            "M_QUAL".into(),
            attrs,
            Some(Geometry::Areas(vec![Polygon {
                outer: {
                    let mut ring = square(lat, lon, half_side_m);
                    ring.pop();
                    ring
                },
                holes: vec![],
            }])),
        )
    }

    #[test]
    fn low_confidence_survey_union_includes_catzoc_c_d_and_u() {
        // 4=C, 5=D, 6=U: every one of these must join the union.
        for catzoc in [4, 5, 6] {
            let c = cell(vec![mqual_feature(LAT, LON, 200.0, Some(catzoc))]);
            assert!(
                build_low_confidence_survey_union(&c).is_some(),
                "CATZOC={catzoc} must count as low confidence"
            );
        }
    }

    #[test]
    fn low_confidence_survey_union_excludes_catzoc_a1_a2_and_b() {
        // 1=A1, 2=A2, 3=B — modern-enough survey standard, must NOT join.
        for catzoc in [1, 2, 3] {
            let c = cell(vec![mqual_feature(LAT, LON, 200.0, Some(catzoc))]);
            assert!(
                build_low_confidence_survey_union(&c).is_none(),
                "CATZOC={catzoc} must NOT count as low confidence"
            );
        }
    }

    #[test]
    fn low_confidence_survey_union_treats_a_missing_catzoc_as_low_confidence() {
        // An M_QUAL with no CATZOC is no evidence of a good survey.
        let c = cell(vec![mqual_feature(LAT, LON, 200.0, None)]);
        assert!(
            build_low_confidence_survey_union(&c).is_some(),
            "a CATZOC-less M_QUAL must be treated as low confidence, not silently skipped"
        );
    }

    #[test]
    fn low_confidence_survey_union_ignores_unrelated_classes() {
        let c = cell(vec![area_feature("LNDARE", LAT, LON, 200.0)]);
        assert!(build_low_confidence_survey_union(&c).is_none());
    }

    #[test]
    fn low_confidence_survey_union_ignores_unrelated_attributes_on_other_classes() {
        // A CATZOC on some other class must not be mistaken for an M_QUAL
        // zone.
        let mut attrs = BTreeMap::new();
        attrs.insert("CATZOC".to_string(), AttrValue::Int(6));
        let f = Feature::new(
            1,
            "DEPARE".into(),
            attrs,
            Some(Geometry::Areas(vec![Polygon {
                outer: {
                    let mut ring = square(LAT, LON, 200.0);
                    ring.pop();
                    ring
                },
                holes: vec![],
            }])),
        );
        let c = cell(vec![f]);
        assert!(build_low_confidence_survey_union(&c).is_none());
    }

    #[test]
    fn overlapping_catzoc_c_and_d_union_into_one_clean_region() {
        // Two overlapping low-confidence M_QUAL zones (legal in S-57) must
        // become one clean region.
        let c_zone = mqual_feature(LAT, LON, 1_000.0, Some(4));
        let d_zone = mqual_feature(LAT, LON, 600.0, Some(5)); // fully inside
        let c = cell(vec![c_zone, d_zone]);
        let idx = build_low_confidence_survey_union(&c).expect("a real union");
        assert!(crate::routing::hazards::rings_contain(
            &idx.rings,
            lat_lon_to_world(LAT, LON)
        ));
    }

    // ── Unsurveyed area (UNSARE) ─────────────────────────────────────────

    #[test]
    fn low_confidence_survey_union_includes_a_bare_unsare_with_no_catzoc_at_all() {
        // UNSARE never carries a CATZOC and must still join.
        let c = cell(vec![area_feature("UNSARE", LAT, LON, 200.0)]);
        assert!(build_low_confidence_survey_union(&c).is_some());
    }

    #[test]
    fn unsurveyed_union_includes_unsare_alone() {
        let c = cell(vec![area_feature("UNSARE", LAT, LON, 200.0)]);
        assert!(build_unsurveyed_union(&c).is_some());
    }

    #[test]
    fn unsurveyed_union_ignores_unrelated_classes() {
        // A CATZOC-D M_QUAL zone must not count as unsurveyed: this union is
        // UNSARE-only.
        let c = cell(vec![mqual_feature(LAT, LON, 200.0, Some(5))]);
        assert!(build_unsurveyed_union(&c).is_none());
    }

    #[test]
    fn unsurveyed_union_and_low_confidence_survey_union_agree_on_a_real_unsare_zone() {
        // The same UNSARE polygon must give the identical ring set through
        // both functions.
        let c = cell(vec![area_feature("UNSARE", LAT, LON, 200.0)]);
        let via_survey = build_low_confidence_survey_union(&c).expect("a real union");
        let via_unsurveyed = build_unsurveyed_union(&c).expect("a real union");
        assert_eq!(via_survey.rings, via_unsurveyed.rings);
    }
}
