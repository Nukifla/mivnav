# mivnav

**A chart plotter for your boat that runs in the browser.**

mivnav runs on a Raspberry Pi on board and serves nautical charts, AIS and
live boat data. Any phone, tablet or laptop on the boat's network can open it,
with nothing to install on those devices. It keeps working without internet.

![mivnav following a route: vector charts with sector lights, AIS targets, the route bar and live values](docs/screenshots/day.webp)

[Features](#features) · [Screenshots](#screenshots) · [Requirements](#requirements) · [Install](#install) ·
[First steps](#first-steps) · [Update](#update) ·
[Troubleshooting](#troubleshooting) · [Development](#development) ·
[Discord](https://discord.gg/bEWPjWNenE)

> [!WARNING]
> **Not for navigation. Use at your own risk.**
> mivnav is a hobby project, not a certified navigation system. Charts,
> positions, AIS, alarms and routes may be wrong, late or missing. Keep a
> proper lookout, carry official paper charts or a type-approved plotter, and
> never rely on this software alone for the safety of your boat or crew.

## Features

**Charts**

- Vector charts (S-57/ENC) with S-52 symbols: buoys, beacons, sector lights,
  soundings, depth areas and a safety contour for your draught.
- Day, dusk, night and satellite themes, plus a theme editor.
- OpenStreetMap basemap of the whole world, downloaded by itself for the area
  of your charts (and coarsely for the rest) so it works offline. Satellite imagery, for the regions you
  choose.

**Navigation**

- Own ship, track, speed and course from [Signal K](https://signalk.org).
- Routes: draw them on the chart, follow them, and import or export GPX.
  Routes and marks are stored in Signal K, so other apps see them too.
- Autorouting (beta): plans a passage on your own charts, keeping clear of
  land, shallows and other charted hazards for your draught. Always check the
  route yourself.
- Sailing routes: planned by the wind forecast and your boat's polar, with
  waves, currents, tacks and engine time, and a view of when best to leave.
- Autopilot remote, search and a measuring tool.

**Safety**

- AIS targets with CPA/TCPA collision alarms.
- Anchor, shallow-water and lost-GPS alarms.
- Man overboard: two taps mark the spot, raise the Signal K alarm and offer to
  navigate back.

**Around you**

- Harbours, marinas, anchorages and fuel from OpenStreetMap and
  [mivport](https://mivport.nukifla.com), an open database of places for
  sailors. Add places, reviews and photos on board; they are sent when you are
  back online.
- Buddies: follow friends' boats by MMSI, and keep them on the chart after
  they go out of AIS range.
- Weather: ECMWF forecasts for the areas you pick, drawn over the chart: wind,
  gusts, waves, rain, visibility, temperature and pressure. They keep working
  offline once downloaded.
- Notices to Mariners from the Danish Maritime Authority (Denmark and
  Greenland).

Each screen on board keeps its own settings, and named profiles let you switch
between them.

### Where the charts come from

| Source | Covers | Cost |
|---|---|---|
| [o-charts](https://o-charts.org) | Whatever sets you buy in their shop | Paid, needs an account |
| [freenauticalchart.net](https://freenauticalchart.net) | Germany and the Netherlands | Free |
| Official S-57 catalogues | US waters (NOAA, US Army Corps of Engineers) and European inland waterways | Free |

You install all of them from the settings.

The free German charts are built mostly from BSH data from April 2026, only
partly updated since. BSH, the German hydrographic office, does not permit its
data to be used for navigation.

## Screenshots

**On a phone:** the chart with the route bar, and the dashboard pulled up.

<p align="center">
  <img src="docs/screenshots/mobile.webp" width="36%" alt="Phone: route bar on top, chart, and live values at the bottom">
  &nbsp;&nbsp;&nbsp;
  <img src="docs/screenshots/dashboard.webp" width="36%" alt="Phone dashboard: depth and wind">
</p>

**At night**, in the dusk theme:

![Dusk theme](docs/screenshots/dusk.webp)

**The chart library**, where you install and update charts:

![Chart library in the settings](docs/screenshots/datasets.webp)

## Requirements

- A **Raspberry Pi 4 or 5** with a **64-bit** Debian 12 "Bookworm" system:
  [OpenPlotter](https://openmarine.net/openplotter) or Raspberry Pi OS. We use
  OpenPlotter on a Pi 5 (8 GB).
- A user account with `sudo` (`pi` on OpenPlotter).
- **Internet on the Pi** to install mivnav and to download charts.
- **Signal K** for GPS, AIS and everything else live. OpenPlotter includes it.
  Without it you still get charts, but no live data.

Some features also need a Signal K plugin, from the Signal K App Store:

| For | Install |
|---|---|
| Anchor alarm | [signalk-anchoralarm-plugin](https://www.npmjs.com/package/signalk-anchoralarm-plugin) |
| Autopilot remote | A provider for Signal K's v2 Autopilot API (we use the pypilot one) |
| Moving on to the next waypoint | [@signalk/course-provider](https://www.npmjs.com/package/@signalk/course-provider) |
| Past track | [signalk-parquet](https://www.npmjs.com/package/signalk-parquet) or [signalk-to-influxdb2](https://www.npmjs.com/package/signalk-to-influxdb2), with signalk-server 2.25 or newer |
| AIS targets from the internet (optional) | [signalk-aiscast](https://www.npmjs.com/package/signalk-aiscast) |

## Install

Log in to the Pi as your normal user, not root, and run:

```sh
curl -fsSL https://github.com/nukifla/mivnav/releases/latest/download/install.sh | bash
```

It takes a few minutes. When it finishes, open **`http://<your-pi>:8230/`** on
any device on the boat network, for example `http://openplotter.local:8230/`.

mivnav now runs as a system service and starts at boot. Running the installer
again is safe and also repairs a broken install.

> [!IMPORTANT]
> mivnav has **no login** and serves plain HTTP. Keep it on the boat network
> and do not expose it to the internet.

To install a particular version, end the command with
`| bash -s -- --version v0.2.0`. To build from source instead, see
[Development](#development).

## First steps

Do the downloads before you leave the harbour. Everything here is under
☰ → **Settings**.

1. **Connect Signal K**: **Server settings** → **SignalK**. mivnav looks for it
   at `localhost:3000`. Accept the access request in the Signal K admin UI so
   mivnav can save routes and control the autopilot.
2. **Get charts**: **Server settings** → **Charts**.
   - **Check for free charts** finds the German and Dutch charts.
   - **Browse catalogues** lists the official US and European inland charts.
   - **Sign in** installs the o-charts sets you have bought. Registering the
     Pi uses one of the licence's device slots.
   The basemap for your charts downloads by itself a few minutes later.
3. **Add more maps** if you like: under **Server settings** → **Datasets**, add
   satellite imagery or places, for all your charts or a region you draw.
4. **Set up each screen**: palette, text size and safety contour are under
   **This device**. The alarms are shared by the whole boat, under **Server
   settings** → **Alarms**.

### The first launch is slower

After you install charts, mivnav draws them all in advance so that panning and
zooming are fast from then on. You can use it in the meantime, but areas that
aren't ready load more slowly.

- **Time:** a few charts take minutes. Denmark, Germany, the Netherlands and
  southern and western Norway together took 33 minutes on a Pi 5. Expect a
  Pi 4 to be slower.
- **It pauses while anyone is viewing charts**, so leave it alone to finish
  sooner. It carries on after a restart.
- **Progress** is under **Server settings** → **Advanced** →
  **Pre-rendering**.
- **Disk space:** the charts above took about 1 GB. The limit is 4 GB unless
  you raise it.
- **Power and cooling:** it keeps three of the Pi's four cores busy.

The drawn charts are stored encrypted with a key tied to that Pi, so they
can't be opened on another machine. Chart updates redraw only what changed; a
mivnav update sometimes redraws everything.

## Update

Go to ☰ → **Settings** → **Server settings** → **Software** and press
**Update to …**. The page reloads when mivnav is back. Your settings and
charts are kept.

If the new version doesn't start, mivnav returns to the old one by itself.
**Roll back** in the same place does it by hand.

From the command line:

```sh
/opt/mivnav/current/deploy/update.sh --check     # is there a newer release?
/opt/mivnav/current/deploy/update.sh latest      # update to it
/opt/mivnav/current/deploy/update.sh rollback    # go back to the previous one
```

Now and then an update asks you to run the install command once more, because
the system service itself has changed.

## Troubleshooting

```sh
systemctl status mivnav      # is it running?
journalctl -u mivnav -f      # live log
```

If an install fails, its output is in `~/mivnav-install.log`. To write a report
about your Pi and the install to `~/mivnav-diagnostics.txt`, without changing
anything, run:

```sh
curl -fsSL https://github.com/nukifla/mivnav/releases/latest/download/install.sh | bash -s -- --diagnose
```

Send that file along when you ask for help. Neither file contains passwords.

### Where things are stored

| What | Where |
|---|---|
| App | `/opt/mivnav` |
| Settings | `~/.config/mivnav/config.json` |
| o-charts login | `~/.config/mivnav/credentials.json` |
| Charts and downloads | `/var/lib/mivnav/` |
| Pre-drawn charts (encrypted) | `~/.cache/mivnav/tiles` |

`config.json` never contains passwords, so it is safe to back up or paste into
a bug report.

## Help and feedback

Questions, ideas, bug reports or just a chat about sailing: join us on
[Discord](https://discord.gg/bEWPjWNenE) or
[open an issue](https://github.com/nukifla/mivnav/issues).

## Development

| Directory | What | Stack |
|---|---|---|
| `chartcore/` | Chart decoding, S-52 rules, vector tiling, route search | Rust, pyo3 |
| `backend/` | API, downloads, Signal K bridge, tile server | Python, uv, FastAPI |
| `frontend/` | Web UI | SolidJS, Tailwind, MapLibre GL, bun |
| `deploy/` | [Installer, updater and releases](deploy/README.md) | Bash, systemd |

You need [just](https://just.systems), Rust, [uv](https://docs.astral.sh/uv/)
and [bun](https://bun.sh).

```sh
just dev        # backend on :8000 and web UI on :5173, with reload
just check      # every test, typecheck and lint gate
just --list     # all recipes
```

**Deploy from your computer to a Pi:** run `just setup-pi-deps pi@<host>` once,
then `just deploy pi@<host>`.

**Build on the Pi itself:** this also installs Rust, a C compiler and bun, and
the first build takes roughly 10–20 minutes.

```sh
git clone https://github.com/nukifla/mivnav.git ~/mivnav
~/mivnav/deploy/install-from-source.sh
```

To update a source install, run `git pull` and the script again; the in-app
update only works for releases.

## Licence

GPL-2.0-only, the whole repository; see [LICENSE](LICENSE). There is **no
warranty**, not even the implied warranty of merchantability or fitness for a
particular purpose.

Much of the chart rendering is ported from
[ochartsng](https://github.com/wellenvogel/ochartsng) and
[OpenCPN](https://opencpn.org), both GPLv2. Thanks to both projects. Most chart
symbols are mivnav's own drawings; where each comes from is in
[NOTICE.md](chartcore/assets/s52-icons/NOTICE.md).

Map data © [OpenStreetMap](https://www.openstreetmap.org/copyright)
contributors (ODbL). o-charts are commercial charts and need your own licence
from [o-charts.org](https://o-charts.org). Forecasts are from
[ECMWF](https://www.ecmwf.int) through [Open-Meteo](https://open-meteo.com)
(CC BY 4.0), currents from the
[Copernicus Marine Service](https://marine.copernicus.eu) the same way.
