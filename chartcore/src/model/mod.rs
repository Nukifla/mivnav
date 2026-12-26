// chartcore — chart decode and tiling core for mivnav
// SPDX-License-Identifier: GPL-2.0-only

//! Normalized chart feature model: the decoder-agnostic equivalent of
//! ochartsng's `S57BaseObject`. Both decoders ([`crate::s57`] and
//! [`crate::osenc`]) produce it, and everything downstream consumes only this.
//! The vocabulary is S-57's: object classes, attribute acronyms,
//! point/line/area primitives.
//!
//! Geometry is in WebMercator world integer coordinates ([`crate::coords`]).

mod attribute;
mod feature;
mod geometry;

pub use attribute::AttrValue;
pub use feature::{Cell, CellMeta, Feature};
pub use geometry::{Geometry, PointZ, Polygon};
