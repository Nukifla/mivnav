// Start MapLibre's workers before the app itself is evaluated.
//
// No tile is parsed until a worker has compiled its ~1 MB script, which on a
// busy start took longer than fetching the tiles did. Left alone they are only
// created with the map, after everything else.

import { prewarm, setWorkerCount } from "maplibre-gl";

// MapLibre defaults to ONE worker outside Safari, so a desktop viewport
// (~20 z7 tiles per source, up to 3.3 MB unpacked each) decodes in series.
// Measured on the real sets at 1924x1354, z7: 32 s with 1 worker, 13.5 s with
// 3, 14.8 s with 6. Before `prewarm`: the pool sizes itself on first use.
setWorkerCount(3);
prewarm();
