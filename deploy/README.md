# Deploying mivnav to a Raspberry Pi

There are two kinds of install. Both run the same `mivnav.service` (backend +
web UI on :8230) as the installing user, without a container, and use the same
config and data paths, so you can switch between them.

| | Release install | Source install |
|---|---|---|
| Installed by | `deploy/install.sh` (curl one-liner) | `just deploy` from a dev box, or `deploy/install-from-source.sh` on the Pi |
| Code | prebuilt bundle in `/opt/mivnav/releases/<version>`, `/opt/mivnav/current` → active one | the checkout (`/home/pi/mivnav`, or wherever you cloned) |
| Built on the Pi | only the Python venv (`uv`) | the chartcore wheel (Rust) + venv; `install-from-source.sh` also the web UI (bun) |
| Pi needs | uv, pmtiles, polkitd (`install-deps.sh --runtime`) | + Rust, a C compiler (`install-deps.sh`) and bun |
| Updates | `update.sh` / Settings → Software, with automatic rollback | `git pull` + re-run, or `just deploy` again |

The steps both share (S-52 tables, oexserverd, config bootstrap, unit
rendering) live in `deploy/lib.sh`.

## Release installs

    curl -fsSL https://github.com/nukifla/mivnav/releases/latest/download/install.sh | bash
    # options after `bash -s --`: --version v0.2.0 | --prerelease | --bundle FILE [--sums SHA256SUMS]

`install.sh` runs as the service user (refuses root; uses sudo itself) and is
idempotent — re-running it is the repair path. It downloads
`mivnav-<version>-<arch>.tar.gz` + `SHA256SUMS` from the GitHub Release,
verifies the checksum, installs the runtime deps, unpacks to
`/opt/mivnav/releases/<version>`, builds that release's `backend/.venv`
(`uv venv --relocatable`, `uv sync --frozen --no-dev --no-install-project
--no-install-package chartcore`, then `uv pip install wheels/chartcore-*.whl`),
points `current` at it, fetches the S-52 tables and oexserverd, bootstraps the
config, and installs three root-owned files, rendered for the installing user:

- `/etc/systemd/system/mivnav.service` — `WorkingDirectory=/opt/mivnav/current/backend`
- `/etc/systemd/system/mivnav-update@.service` — oneshot, runs
  `/opt/mivnav/current/deploy/update.sh %i` as the service user
- `/etc/polkit-1/rules.d/50-mivnav.rules` — lets that user `start`
  `mivnav-update@*.service` and `restart` `mivnav.service`, nothing else (no sudoers)

Copies of those three are kept in `/opt/mivnav/system/`. Over a source install
it simply replaces the unit; the old checkout is left on disk, config and data
are untouched.

Layout:

    /opt/mivnav/
      current  -> releases/0.2.0      the running release (swapped atomically)
      previous -> releases/0.1.0      what `update.sh rollback` goes back to
      releases/<version>/             VERSION, backend/ (+ .venv), frontend/dist, deploy/, wheels/
      system/                         the installed units + polkit rule, as rendered

### Updating — `update.sh`

    /opt/mivnav/current/deploy/update.sh latest | vX.Y.Z | rollback | --check   [--prerelease]

Runs as the service user (the UI starts it as `mivnav-update@<arg>.service`).
It resolves the tag via the GitHub API, downloads and verifies the bundle,
unpacks to `releases/<v>.partial`, builds the venv, renames it to
`releases/<v>`, swaps `current`, restarts `mivnav.service`, and waits up to
90 s for `http://127.0.0.1:8230/api/healthz` to report the new version. If it
doesn't, it swaps back, restarts, deletes the broken release and reports
`rolled_back`. It keeps the current and previous release and prunes the rest.
`latest` never downgrades. If the new release's units or polkit rule differ
from `/opt/mivnav/system/`, it changes nothing and reports `failed`, asking
for `install.sh` to be run once (that needs root).

Progress is written atomically to `/var/lib/mivnav/update/status.json`
(`state`: checking, downloading, installing, restarting, done, failed,
rolled_back; plus `from`, `to`, `message`, `started_at`, `updated_at`), which
the backend reads; the log is `/var/lib/mivnav/update/update.log` (bounded). A
lock file there keeps two updaters from running at once.

Test the installer and updater with `just test-deploy` (shellcheck + an
end-to-end harness, `deploy/tests/test_update.sh`, that runs without root,
systemd or network), and a real bundle with `just bundle` →
`chartcore/target/bundle/` (built for the host's glibc — for testing, not for
the Pi).

### Cutting a release (maintainers)

1. Make sure `main` is green (`just check`).
2. Tag and push. Versions are `vMAJOR.MINOR.PATCH`; pre-releases carry a
   suffix (`v0.2.0-rc.1`). Use an **annotated** tag: the first line is a
   title, and the rest becomes the summary at the top of the release notes,
   so that's where "what's new" goes:

        git tag -a v0.2.0 -m "mivnav 0.2.0

        Tide heights in the info panel, faster chart loading on the Pi 4."
        git push origin v0.2.0

   (The repo is jj-colocated; plain git is fine for tags.) Preview the notes
   first with `deploy/release-notes.sh v0.2.0` after creating the tag locally.
3. `.github/workflows/release.yml` builds the web UI once, the chartcore wheel
   per arch in `debian:bookworm` (aarch64 + x86_64; abi3, so one wheel serves
   any Python ≥ 3.12), bundles them with `deploy/build-bundle.sh`, and
   publishes a GitHub Release with the two tarballs, `SHA256SUMS` and
   `install.sh`. A tag containing `-` becomes a pre-release, which `latest`
   ignores unless asked (`--prerelease`, or `updates.include_prereleases` in
   the config).
4. The notes come from `deploy/release-notes.sh`: the tag's summary, then the
   title of every commit since the previous release (a stable release
   compares against the previous *stable* one, so it covers its release
   candidates), then a link to the full diff. The app's Software section
   shows them; edit them on GitHub afterwards if you like.

If a release changes `mivnav.service`, `mivnav-update@.service` or
`50-mivnav.rules`, say so in the notes: the in-app update will refuse it and
users must re-run the install one-liner once.

## Source installs

`just deploy [target]` builds the web UI on your computer, rsyncs the repo to
the Pi, builds the chartcore wheel there and installs the service:

    just setup-pi-deps pi@<host>    # once per Pi, before the first deploy
    just deploy pi@<host>

Without a target both use `deploy_target` from the `justfile`.

`deploy/install-from-source.sh` needs no second computer: run on the Pi from a
git clone, it installs the build tools and bun, builds the web UI there, and
then runs the same steps.

Both finish with `deploy/install-service.sh` and are safe to repeat: a second
run rebuilds the wheel incrementally and restarts the service, and leaves
config and data alone.

### What the Pi needs

`just setup-pi-deps` runs `deploy/install-deps.sh` on the Pi over ssh. A second
run is a no-op. It installs:

- **Rust** via rustup (stable, minimal, in `~/.cargo/bin`); Bookworm's apt Rust
  is too old. Only the build needs it, not the service.
- **uv** and **pmtiles** in `/usr/local/bin`, where the systemd unit finds them.
- **build-essential**, **pkg-config** and **libusb-0.1-4** from apt.

You have to provide `sudo` for the user yourself: it is used for apt,
`/usr/local/bin`, `/var/lib/mivnav` and the unit file.

### What `just deploy` does

1. `just build`: the web UI, into `frontend/dist`.
2. Rsyncs `backend/`, `chartcore/`, `plugins/`, `frontend/dist` and the needed
   files from `deploy/` to `/home/pi/mivnav/` on the Pi.
3. Runs `deploy/install-service.sh` there:
   - `uv sync --frozen` in `backend/`, which builds the chartcore wheel;
   - fetches the S-52 tables and `oexserverd` if they are missing;
   - writes the default config if there is none;
   - installs `mivnav.service`, enables it and restarts it.

The wheel is built on the Pi because cross-compiling a Python extension for
arm64 is fragile.

## Why native

mivnav runs directly on the Pi, not in a container. o-charts licences are bound
to the system fingerprint, and a container would count as a different system.
Nothing needs a container either: the chart engine is pure Rust without GDAL,
and `oexserverd` has a native arm64 build.

## The service

`deploy/mivnav.service` runs the already-built backend as the installing user
(`pi` in the shipped file):

    ExecStart=/usr/local/bin/uv run --no-sync fastapi run main.py --host 0.0.0.0 --port 8230

It starts at boot, restarts on failure, and never rebuilds (`--no-sync`). The
backend serves the web UI at `/` and the API under `/api`, over plain HTTP on
port 8230, and reaches Signal K at `localhost:3000` (the config default). Open
`http://<pi>:8230/` on the boat's network.

### Reverse proxy (HTTPS), optional

To serve mivnav over HTTPS under a name such as `https://nav.example.org`, run
your own reverse proxy in front of `:8230`. The installers don't set one up. The
UI and its API share one origin, so mivnav needs no change.

**The proxy must append `X-Forwarded-For`.** Licensed o-charts content is
served to the boat network only (LAN and tailnet). Behind a proxy on the same
host every request arrives from loopback, so the backend takes the client
from the rightmost `X-Forwarded-For` entry, and trusts that header only
from a loopback peer. A proxy that doesn't set it makes every client look
like loopback, i.e. on the boat network, and the check does nothing. Caddy's
`reverse_proxy` appends it by default; nginx needs

    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;

## Data locations

Config and data live outside the code, so installs and updates don't touch them:

| What | Path on the Pi | Written by |
|------|----------------|-----------|
| App code + venv | source: `/home/pi/mivnav/`; release: `/opt/mivnav/` | each deploy or update |
| Updater status + log | `/var/lib/mivnav/update/` (release installs) | `update.sh` |
| Config + secrets | `/home/pi/.config/mivnav/{config,credentials,profiles,routes}.json` | the first install, then the UI |
| Charts + installed o-charts cells | `/var/lib/mivnav/` (`charts/`, `ocharts/sets/`) | the app |
| S-52 tables | `/var/lib/mivnav/s57data` | the first install |
| `oexserverd` + its libs (nothing else) | `/var/cache/mivnav/oexserverd` | the first install |
| Pre-drawn charts (encrypted) | `~/.cache/mivnav/tiles` | the app |
| Decode work dir (response FIFOs only) | `/run/mivnav/oex` | the app; tmpfs, removed when the service stops |

The unit creates the data dirs on every start.

**Decoded chart data stays in RAM.** The one on-disk tile cache is encrypted, and
the unit sets `MemorySwapMax=0` (the service never swaps; the rest of the system
still can) and `LimitCORE=0` (no core dumps). `MemorySwapMax=` needs the cgroup
v2 memory controller. After a start,
`cat /sys/fs/cgroup/system.slice/mivnav.service/memory.swap.max` should read
`0`; if the file is missing, the memory controller is disabled on the kernel
command line and swap is not limited.

**Memory limits.** The unit sets `MemoryHigh=5632M`, `MemoryMax=6G` and
`OOMPolicy=continue`, so running out of memory stops mivnav (a running build
first, then the server, which restarts) and not Signal K. The unit file explains
the sizes, which are for a Pi with 8 GB.

### Config

The installers write `deploy/config.default.json` to
`~/.config/mivnav/config.json` **only if there is none**. It points the chart,
o-charts and S-52 paths at the locations above. An existing config is left as it
is, and `credentials.json` is never read or written.

## o-charts: the Pi is its own registered system

One mivnav server is one o-charts install: the shop licenses a set to the
system fingerprint of the machine it runs on, and browsers are clients of that
server, not installs. Register the Pi as its own system in mivnav's o-charts
shop window. Re-imaging the SD card or moving to another Pi means registering
that system again and re-downloading the sets for it. Never copy installed sets
or a cloned card across: the cells are bound to the machine, and copying them is
not an install the licence allows.

`oexserverd`, the o-charts decoder, is a closed vendor binary and not part of
this repo. The installer downloads it once, for the Pi's architecture, and fails
if it is missing and can't be fetched. If its directory is emptied later, mivnav
fetches it again when it needs it. Unencrypted sets don't use it.

## S-52 tables

Without the S-52 presentation-library tables o-charts cells render with **no
symbols** (buoys, beacons and lights are invisible). They are five XML files from
a pinned ochartsng (GPLv2) commit, downloaded once by the installer; after that
they work offline.

`S52_COMMIT` in `deploy/lib.sh` must match `UPSTREAM_COMMIT` in
`chartcore/src/s52/mod.rs`; `just check-s52-sync` checks it.
