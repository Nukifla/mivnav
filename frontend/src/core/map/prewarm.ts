// Start MapLibre's workers before the app itself is evaluated. No tile is
// parsed until a worker has compiled its ~1 MB script, which on a busy start
// can take longer than fetching the tiles. Otherwise they are only created with
// the map, after everything else.

import { prewarm, setWorkerCount } from "maplibre-gl";

// MapLibre defaults to one worker outside Safari, so a desktop viewport (~20 z7
// tiles per source, up to 3.3 MB unpacked each) decodes in series. Measured at
// 1924x1354, z7: 32 s with 1 worker, 13.5 s with 3, 14.8 s with 6. Set before
// `prewarm`: the pool sizes itself on first use.
setWorkerCount(3);
prewarm();
