#!/usr/bin/env bash
#
# install-deps.sh — one-time host setup, on the Pi.
#
# Target: OpenPlotter, i.e. Raspberry Pi OS / Debian Bookworm, 64-bit (aarch64).
# OpenPlotter's SignalK, node and system Python are left alone.
#
#     install-deps.sh             the build toolchain for a source install
#                                 (`just setup-pi-deps`, install-from-source.sh)
#     install-deps.sh --runtime   only what a release install needs
#                                 (deploy/install.sh; its bundle is prebuilt)
#
# Source installs build the chartcore wheel on the Pi with `uv sync`. Installed:
#   - Rust (rustup, stable; Bookworm's apt Rust is too old)        build only
#   - build-essential + pkg-config, the linker the wheel needs      build only
#   - polkitd, for the updater's rule (deploy/50-mivnav.rules)      runtime only
#   - uv, in /usr/local/bin so the systemd unit finds it            both
#   - libusb-0.1-4, for the o-charts decoder                        both
#   - pmtiles (go-pmtiles)                                          both
#
# pmtiles cuts the OSM basemap out of the ~137 GB Protomaps daily build over HTTP
# range requests (`pmtiles extract`, see mivnav/features/osm_world/ingest.py). It
# has to be the Go CLI: PyPI's `pmtiles` has no extract, and Debian doesn't
# package it.
#
# Runs as the `pi` user and needs sudo for apt and /usr/local/bin. Every step
# checks before acting, so a second run is a no-op.

set -euo pipefail

MODE=build
case "${1:-}" in
    --runtime) MODE=runtime ;;
    "") ;;
    *) printf 'usage: %s [--runtime]\n' "$0" >&2; exit 2 ;;
esac

log()  { printf '==> %s\n' "$*"; }
warn() { printf 'WARNING: %s\n' "$*" >&2; }
die()  { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

[ "$(uname -s)" = "Linux" ] || die "This installer targets Debian/OpenPlotter on the Pi; not $(uname -s)."

ARCH="$(uname -m)"
if [ "$ARCH" != "aarch64" ] && [ "$ARCH" != "arm64" ]; then
    warn "expected an aarch64 Pi; found $ARCH. The native build works on any"
    warn "arch chartcore supports (x86_64 or aarch64), so continuing."
fi

# ── apt packages ──────────────────────────────────────────────────────────
#
# polkitd is on OpenPlotter's desktop image, not necessarily on a Lite one.
# libusb-0.1-4: the library oexserverd loads (libsglarm64-*.so) links libusb-0.1.so.4,
# which upstream ships only for x86_64; a Lite / Trixie image may lack it.
if [ "$MODE" = runtime ]; then
    APT_PKGS=(polkitd libusb-0.1-4)
else
    APT_PKGS=(build-essential pkg-config libusb-0.1-4)
fi
missing=()
for pkg in "${APT_PKGS[@]}"; do
    dpkg -s "$pkg" >/dev/null 2>&1 || missing+=("$pkg")
done
if [ "${#missing[@]}" -gt 0 ]; then
    log "apt: installing ${missing[*]}"
    sudo apt-get update
    sudo DEBIAN_FRONTEND=noninteractive apt-get install -y "${missing[@]}"
else
    log "apt: ${APT_PKGS[*]} already installed"
fi

# ── Rust (rustup, stable) ─────────────────────────────────────────────────────
# Installed for the invoking user, in ~/.cargo/bin, where `uv sync` finds it. The
# systemd unit does not need Rust.
if [ "$MODE" = runtime ]; then
    :  # prebuilt wheel — no Rust needed
elif command -v cargo >/dev/null 2>&1 || [ -x "$HOME/.cargo/bin/cargo" ]; then
    log "rust: already present ($("${HOME}/.cargo/bin/cargo" --version 2>/dev/null || cargo --version))"
else
    log "rust: installing via rustup (stable, minimal profile)"
    curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs \
        | sh -s -- -y --default-toolchain stable --profile minimal
fi

# ── uv (astral), into /usr/local/bin ──────────────────────────────────────────
# System path so the systemd unit's ExecStart=/usr/local/bin/uv resolves without
# depending on the pi user's login PATH.
if [ -x /usr/local/bin/uv ]; then
    log "uv: already present ($(/usr/local/bin/uv --version))"
else
    log "uv: installing to /usr/local/bin"
    curl --proto '=https' --tlsv1.2 -LsSf https://astral.sh/uv/install.sh \
        | sudo env UV_INSTALL_DIR=/usr/local/bin sh
fi

# ── pmtiles (go-pmtiles), into /usr/local/bin ─────────────────────────────────
# Pinned, because the asset's filename contains the version. To bump: set
# PMTILES_VERSION and check the asset exists at the URL built below (the tag has a
# leading `v`, the filename does not).
PMTILES_VERSION=1.31.2
if [ -x /usr/local/bin/pmtiles ]; then
    log "pmtiles: already present ($(/usr/local/bin/pmtiles version 2>/dev/null || echo 'unknown version'))"
else
    case "$ARCH" in
        aarch64|arm64) pmtiles_arch=Linux_arm64 ;;
        x86_64|amd64)  pmtiles_arch=Linux_x86_64 ;;
        *) die "no go-pmtiles release build for $ARCH — install 'pmtiles' by hand, or set osm_world.pmtiles_binary to its path" ;;
    esac
    tarball="go-pmtiles_${PMTILES_VERSION}_${pmtiles_arch}.tar.gz"
    url="https://github.com/protomaps/go-pmtiles/releases/download/v${PMTILES_VERSION}/${tarball}"
    log "pmtiles: installing ${PMTILES_VERSION} (${pmtiles_arch}) to /usr/local/bin"
    tmp="$(mktemp -d)"
    trap 'rm -rf "$tmp"' EXIT
    curl --proto '=https' --tlsv1.2 -fsSL "$url" -o "$tmp/$tarball" \
        || die "could not download $url"
    tar -xzf "$tmp/$tarball" -C "$tmp" pmtiles
    sudo install -m0755 "$tmp/pmtiles" /usr/local/bin/pmtiles
    rm -rf "$tmp"
    trap - EXIT
fi

# ── Summary ───────────────────────────────────────────────────────────────────
if [ "$MODE" = runtime ]; then
    log "Done. Host is ready for a release install:"
    printf '    uv   : %s\n' "$(/usr/local/bin/uv --version 2>/dev/null || echo 'MISSING')"
    printf '    pmtiles: %s\n' "$(/usr/local/bin/pmtiles version 2>/dev/null || echo 'MISSING')  (OSM-world basemap extract)"
    exit 0
fi
log "Done. Host is ready for the native deploy:"
printf '    rust : %s\n' "$("${HOME}/.cargo/bin/cargo" --version 2>/dev/null || cargo --version 2>/dev/null || echo 'MISSING')"
printf '    uv   : %s\n' "$(/usr/local/bin/uv --version 2>/dev/null || echo 'MISSING')"
printf '    pmtiles: %s\n' "$(/usr/local/bin/pmtiles version 2>/dev/null || echo 'MISSING')  (OSM-world basemap extract)"
printf '    cc   : %s\n' "$(cc --version 2>/dev/null | head -1 || echo 'MISSING')  (pyo3 links C; serve-time geometry is pure Rust — no libgeos, no cmake)"
log "Next: 'just deploy' (rsyncs the repo, builds the wheel here with uv sync,"
log "ships frontend/dist, installs the service)."
