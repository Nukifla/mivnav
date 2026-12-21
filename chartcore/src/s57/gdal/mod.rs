// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! The GDAL/OGR-backed S-57 reader (`s57-ingest` feature, dev box only).
//!
//! Kept as the test oracle for the pure-Rust reader in [`super`]: both must
//! produce the same [`Cell`] (see `tests/s57_oracle.rs`). Decodes a `.000`
//! base cell (sibling `.001`… updates applied by the driver) into the
//! normalized [`crate::model`]; GDAL types stay inside this module.

mod convert;

use std::fmt;
use std::path::Path;

use gdal::{Dataset, DatasetOptions, GdalOpenFlags};

use super::S57OpenOptions;
use crate::coords::Extent;
use crate::model::{Cell, CellMeta};

#[derive(Debug)]
pub enum GdalS57Error {
    /// GDAL/OGR failure (open, layer or feature access).
    Gdal(gdal::errors::GdalError),
    /// The cell has no DSID record — not a valid ENC dataset.
    MissingDsid,
    /// A feature carried a geometry type S-57 cannot contain.
    UnsupportedGeometry { layer: String, wkb_type: String },
}

impl fmt::Display for GdalS57Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            GdalS57Error::Gdal(e) => write!(f, "GDAL error: {e}"),
            GdalS57Error::MissingDsid => write!(f, "S-57 cell has no DSID record"),
            GdalS57Error::UnsupportedGeometry { layer, wkb_type } => {
                write!(f, "unsupported geometry type {wkb_type} in layer {layer}")
            }
        }
    }
}

impl std::error::Error for GdalS57Error {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            GdalS57Error::Gdal(e) => Some(e),
            _ => None,
        }
    }
}

impl From<gdal::errors::GdalError> for GdalS57Error {
    fn from(e: gdal::errors::GdalError) -> Self {
        GdalS57Error::Gdal(e)
    }
}

fn to_open_options(opts: &S57OpenOptions) -> Vec<String> {
    {
        fn onoff(v: bool) -> &'static str {
            if v {
                "ON"
            } else {
                "OFF"
            }
        }
        vec![
            format!(
                "UPDATES={}",
                if opts.apply_updates {
                    "APPLY"
                } else {
                    "IGNORE"
                }
            ),
            format!("SPLIT_MULTIPOINT={}", onoff(opts.split_multipoint)),
            // only meaningful with SPLIT_MULTIPOINT; keep them in lockstep
            format!("ADD_SOUNDG_DEPTH={}", onoff(opts.split_multipoint)),
            format!(
                "RETURN_PRIMITIVES={}",
                onoff(opts.return_primitives || opts.lift_spatial_quapos)
            ),
            format!(
                "RETURN_LINKAGES={}",
                onoff(opts.return_linkages || opts.lift_spatial_quapos)
            ),
            format!("LNAM_REFS={}", onoff(opts.lnam_refs)),
        ]
    }
}

/// Layer names of the spatial-primitive pseudo-layers exposed by
/// `RETURN_PRIMITIVES=ON`.
const PRIMITIVE_LAYERS: [&str; 4] = ["IsolatedNode", "ConnectedNode", "Edge", "Face"];

/// Read an S-57 ENC cell into the normalized feature model. The DSID layer
/// becomes [`CellMeta`]; every other layer's features decode into
/// [`crate::model::Feature`]s with geometry converted from lon/lat to world coords.
pub fn read_cell(path: &Path, options: &S57OpenOptions) -> Result<Cell, GdalS57Error> {
    let open_options = to_open_options(options);
    let open_option_refs: Vec<&str> = open_options.iter().map(String::as_str).collect();
    let dataset = Dataset::open_ex(
        path,
        DatasetOptions {
            open_flags: GdalOpenFlags::GDAL_OF_VECTOR | GdalOpenFlags::GDAL_OF_READONLY,
            allowed_drivers: Some(&["S57"]),
            open_options: Some(&open_option_refs),
            sibling_files: None,
        },
    )?;

    let mut meta: Option<CellMeta> = None;
    let mut features = Vec::new();
    let mut spatial_refs: Vec<convert::SpatialRefs> = Vec::new();
    let mut quapos_table: std::collections::HashMap<(i64, i64), i64> =
        std::collections::HashMap::new();
    let mut extent = Extent::invalid();

    for mut layer in dataset.layers() {
        use gdal::vector::LayerAccess;
        let layer_name = layer.name();
        if layer_name == "DSID" {
            if let Some(f) = layer.features().next() {
                meta = Some(convert::dsid_to_meta(&f));
            }
            continue;
        }
        if PRIMITIVE_LAYERS.contains(&layer_name.as_str()) {
            if options.lift_spatial_quapos {
                for f in layer.features() {
                    if let Some((key, quapos)) = convert::primitive_quapos(&f) {
                        quapos_table.insert(key, quapos);
                    }
                }
            }
            if !options.return_primitives {
                continue; // consumed for the lift, not emitted (debug-only)
            }
            // fall through: primitives were explicitly requested as features
            layer.reset_feature_reading();
        }
        for ogr_feature in layer.features() {
            let (feature, refs) = convert::to_model(&layer_name, &ogr_feature)?;
            extent.extend(&feature.extent);
            features.push(feature);
            spatial_refs.push(refs);
        }
    }

    // resolve each feature's spatial-record pointers against the QUAPOS table
    if !quapos_table.is_empty() {
        for (feature, refs) in features.iter_mut().zip(&spatial_refs) {
            feature.spatial_quapos = refs
                .iter()
                .filter_map(|key| quapos_table.get(key))
                .copied()
                .collect();
        }
    }

    Ok(Cell {
        meta: meta.ok_or(GdalS57Error::MissingDsid)?,
        features,
        extent,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_open_options() {
        let opts = to_open_options(&S57OpenOptions::default());
        assert!(opts.contains(&"UPDATES=APPLY".to_string()));
        assert!(opts.contains(&"SPLIT_MULTIPOINT=OFF".to_string()));
        // the QUAPOS lift (default on) forces primitives + linkages
        assert!(opts.contains(&"RETURN_PRIMITIVES=ON".to_string()));
        assert!(opts.contains(&"RETURN_LINKAGES=ON".to_string()));
        assert!(opts.contains(&"LNAM_REFS=ON".to_string()));
    }

    #[test]
    fn no_lift_leaves_primitives_and_linkages_off() {
        let opts = to_open_options(&S57OpenOptions {
            lift_spatial_quapos: false,
            ..Default::default()
        });
        assert!(opts.contains(&"RETURN_PRIMITIVES=OFF".to_string()));
        assert!(opts.contains(&"RETURN_LINKAGES=OFF".to_string()));
    }

    #[test]
    fn split_multipoint_implies_depth_attribute() {
        let opts = to_open_options(&S57OpenOptions {
            split_multipoint: true,
            ..Default::default()
        });
        assert!(opts.contains(&"SPLIT_MULTIPOINT=ON".to_string()));
        assert!(opts.contains(&"ADD_SOUNDG_DEPTH=ON".to_string()));
    }
}
