# mivnav-autorouting

Beta autorouting for the [mivnav](https://github.com/Nukifla/mivnav) chart
plotter, as a mivnav plugin: plan a passage between two points on the boat's
own installed charts, avoiding what the chart says is unsafe.

- **Hazard-aware planning** (`POST /routing/plan`): draft and under-keel
  margin, air draft against bridges and cables, TSS, IALA buoyage side,
  fairways, cables, caution areas and CATZOC. A draft-aware fine search
  along the direct line; when land is in the way, a coarse corridor from
  the chart set's precomputed `.mivnav` graph, fine-searched leg by leg.
- **Two routers**, picked in Settings → Routes → Auto-routing → Router
  (`engine`). "Standard" is the search above. "Mesh" plans on a precomputed
  triangle mesh of all installed charts as one map, so a trip may go from one
  country's into another's, then checks every leg against the current
  charts; what it cannot plan, the standard router does, saying why. Where
  two ways that differ in kind are close (round Skagen or through the
  Limfjord) it gives both: pick one in the route sheet, the others are drawn
  faintly.
  All of them are drawn while they are planned, each dashed until every leg
  of it is checked (`/plan` as `text/event-stream`).
- **Route check** (`POST /routing/verify`): flags legs of an existing
  route that cross charted hazards.
- **Precomputed `.mivnav` graphs** (`/routing/mivnav/build`, `/artifacts`):
  a per-chart-set navigation database, built in the background after a chart
  download or update, or by hand at the top of Settings → Routes → Auto-routing,
  stored under `data_root/routing/mivnav/` (Settings → Storage lists it as
  "Routing graphs"). With the mesh router chosen the same build keeps
  the set's charts (`<chart set>.mesh.mivnav`) and then builds the squares of
  the map they reach into (`map-<x>_<y>.square.mivnav`), each from the charts of
  every set, the most detailed first. All encrypted at rest the same way.

The search itself is mivnav's (`chartcore/src/routing`,
`chartcore/src/mivnav`, exposed through chartcore's Python module), as are
the o-charts hazard-index caches. This plugin is the HTTP surface, the
stitching around the search, and the settings.

## Install

It ships in the mivnav repository and release bundles. In a checkout, run
`just plugins-link` once (plugins/node_modules -> frontend/node_modules).

mivnav picks it up on the next backend start and frontend build (`just dev`,
`just deploy` — deploy ships `plugins/` to the boat). Switch it off in
Settings → Plugins (its `/routing/*` routes then answer 404).

## Settings

Server settings live in mivnav's `config.json` under `plugins.autorouting`
(all optional): `engine`, `default_draft_m`, `under_keel_margin_m`, `lateral_margin_m`,
`air_draft_m`, the soft preferences (`shallow_avoidance_*`,
`tss_avoidance_weight`, `fairway_preference_weight`, `cable_avoidance_weight`,
`caution_area_avoidance_weight`, `low_confidence_survey_avoidance_weight`,
`turn_cost_weight`, `avoid_depth_*`, `soft_prefer_depth_*`, `iala_region`,
`buoyage_avoidance_*`), `artifact_*` and `mivnav_*` — see
`backend/config.py`. Keys of the removed engines (`algorithm`, `routeiq_*`,
`macro_route_enabled`, …) are dropped on load.

A config from before autorouting was a plugin (a top-level `routing`
section) is moved here on load; its old `beta_enabled` switch is dropped.
The plugin is on by default, and is switched on once on boats that had it
off (`plugins_switched_on` records it, so switching it off again sticks).

## Layout

- `backend/` — loaded by mivnav as `mivnav_plugin_autorouting`
  (`backend/__init__.py` defines `PLUGIN`): the `/routing/*` routes, the
  hazard/preference index plumbing over chartcore (`hazards.py`), the
  `.mivnav` build runner (`artifact_build.py`, `mivnav_artifact.py`) and
  the settings (`config.py`).
- `frontend/` — the route planner (`planner/`: engine, chart, sheet, parts) and
  its settings.
- `docs/` — working notes for the `mivnav` engine and its artifact.

## Tests

From the mivnav checkout: `just test-plugins` (backend tests run against
mivnav's own test fixtures, including the real FNC cells under
`backend/data/fnc/`; frontend tests with bun).

## Licence

GPL-2.0-only, like mivnav (it was part of mivnav until it became a plugin).
