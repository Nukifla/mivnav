# mivnav task runner. `just` with no arguments lists the recipes.
#
# Every recipe is a thin wrapper around the documented raw command — the
# raw commands keep working on their own, this is only convenience.

chartcore := justfile_directory() / "chartcore"
backend := justfile_directory() / "backend"
frontend := justfile_directory() / "frontend"

# Marks the last successful sync-chartcore. A build artifact, so it lives under the
# gitignored chartcore/target/.
chartcore_stamp := chartcore / "target/.sync-chartcore-stamp"

# The fixture cell and the archive the dev backend serves from.
cell := chartcore / "tests/fixtures/US5OAKIQ.000"
pmtiles := backend / "data/US5OAKIQ.pmtiles"

# Dev server ports. Override per-invocation, e.g. to run a scratch stack
# beside the real one: `just backend_port=8010 frontend_port=5174 dev`
backend_port := "8000"
frontend_port := "5173"

# Deploy target (ssh destination; `just deploy pi@boat.local` overrides it) and the
# directory on the Pi the sources are rsynced into and built in with `uv sync`.
deploy_target := "pi@192.168.8.3"
deploy_dir := "/home/pi/mivnav"

# S-52 presentation-library commit, defined in deploy/lib.sh. Read here only for
# `check-s52-sync`.
s52_commit := `grep -oP '^S52_COMMIT=\K[0-9a-f]+' deploy/lib.sh`

_default:
    @just --list --unsorted

# --- dev ---------------------------------------------------------------

# Each service gets its own process group (set -m), so teardown reaches uv's
# and bun's children rather than orphaning uvicorn/vite behind a dead parent.
# Ctrl-C or either service exiting tears down both.
#
# The cost of the separate process groups: the services are not in the
# terminal's foreground group, so their stdin is /dev/null (reading the tty
# would SIGTTIN them to a halt) and vite's keyboard shortcuts are gone. Use
# `just dev-frontend` if you want them.

# Run the backend and the vite dev server together.
dev: sync-chartcore-if-stale plugins-link (kill-port backend_port) (kill-port frontend_port)
    #!/usr/bin/env bash
    set -uo pipefail
    set -m
    pids=()
    cleanup() {
        trap - EXIT INT TERM
        for pid in "${pids[@]}"; do kill -- -"$pid" 2>/dev/null || true; done
        wait 2>/dev/null || true
    }
    trap cleanup EXIT INT TERM
    ( cd {{ backend }} && exec uv run fastapi dev --host 0.0.0.0 --port {{ backend_port }} ) </dev/null &
    pids+=($!)
    ( cd {{ frontend }} && MIVNAV_API=http://localhost:{{ backend_port }} \
        exec bun run dev --port {{ frontend_port }} ) </dev/null &
    pids+=($!)
    wait -n

# Backend only (:8000). Binds all interfaces so other devices on the LAN can reach it.
dev-backend: sync-chartcore-if-stale (kill-port backend_port)
    cd {{ backend }} && uv run fastapi dev --host 0.0.0.0 --port {{ backend_port }}

# Vite only (:5173). Binds all interfaces (vite.config.ts `host: true`).
dev-frontend: plugins-link (kill-port frontend_port)
    cd {{ frontend }} && bun run dev --port {{ frontend_port }}

# A dev server left running would make the new one fail with "address already
# in use". `fuser` exits non-zero when nothing is there, hence `|| true`; the
# sleep gives the kernel time to free the socket.

# Kill whatever is bound to `port`.
kill-port port:
    @fuser -k {{ port }}/tcp >/dev/null 2>&1 || true
    @sleep 0.3

# --- verify ------------------------------------------------------------
# Exit code is the source of truth, not LSP diagnostics.

# All verify gates.
check: fmt-check check-s52-sync check-icons test-deploy test-chartcore check-backend-layering test-backend check-frontend check-frontend-layering test-frontend test-plugins

# Contracts in backend/.importlinter: kernel < features < composition root.

# backend: no import up the module chain (import-linter).
check-backend-layering:
    cd {{ backend }} && uv run lint-imports

# Config in frontend/.dependency-cruiser.cjs; `bun run check` runs it too.

# frontend: core/** never imports features/** (dependency-cruiser).
check-frontend-layering:
    cd {{ frontend }} && bun run lint:boundaries

# The installers fetch the S-52 files at `S52_COMMIT` (deploy/lib.sh), while
# chartcore takes its symbol names from `UPSTREAM_COMMIT`
# (chartcore/src/s52/mod.rs). If they differ, symbols go missing at runtime.

# The S-52 commit in deploy/lib.sh matches chartcore's.
check-s52-sync:
    #!/usr/bin/env bash
    set -euo pipefail
    rust="$(grep -oP 'UPSTREAM_COMMIT: &str = "\K[0-9a-f]+' {{ chartcore }}/src/s52/mod.rs)"
    if [[ "$rust" != "{{ s52_commit }}" ]]; then
        echo "S-52 commit drift: justfile s52_commit={{ s52_commit }} but chartcore UPSTREAM_COMMIT=$rust" >&2
        exit 1
    fi
    echo "S-52 commit in sync ($rust)"

# chartcore: rustfmt is clean (`just fmt` fixes it).
fmt-check:
    cd {{ chartcore }} && cargo fmt --check

# chartcore: reformat in place.
fmt:
    cd {{ chartcore }} && cargo fmt

# The default build is what the Pi wheel uses (no GDAL). `s57-ingest` adds the
# GDAL S-57 reader, which the pure Rust one must match (tests/s57_oracle.rs).

# chartcore: cargo test, without and with `--features s57-ingest`.
test-chartcore:
    cd {{ chartcore }} && cargo test
    cd {{ chartcore }} && cargo test --features s57-ingest

# Leaves out tests marked `crosscheck` (addopts in backend/pyproject.toml).

# backend: uv run pytest.
test-backend: sync-chartcore-if-stale
    cd {{ backend }} && uv run pytest

# Not part of `just check`: it needs the network, `node` on PATH and
# frontend/node_modules (skips itself without them), and takes about 3 minutes.

# Plugin test: check the .om decoder against the original JS on live Open-Meteo data.
check-crosscheck: sync-chartcore-if-stale
    cd {{ backend }} && uv run pytest -c pyproject.toml -m crosscheck ../plugins/*/backend/tests

# The chart symbols are what draw_icons.py draws.
check-icons:
    python3 {{ justfile_directory() }}/chartcore/scripts/draw_icons.py --check

# frontend: typecheck (tsc --noEmit) — any plugin under plugins/ included
check-frontend: plugins-link
    cd {{ frontend }} && bun run check

# `bun run test`, not bare `bun test`: the script passes --conditions=browser.
# Without it bun loads solid-js's server build, where effects never run.

# frontend: unit tests.
test-frontend:
    cd {{ frontend }} && bun run test

# --- plugins -------------------------------------------------------------
# Out-of-tree plugins live in plugins/<name>/ (gitignored; each is its own
# repo): `backend/` is loaded by mivnav.plugins, `frontend/index.ts` by
# frontend/src/plugins.ts. See those two modules for what a plugin can add.

# plugins/node_modules points at the frontend's, so plugin code resolves
# solid-js/maplibre to the app's own copies (one instance, not two).

# Link plugins/node_modules to the frontend's.
plugins-link:
    #!/usr/bin/env bash
    set -euo pipefail
    [ -d plugins ] || exit 0
    [ -L plugins/node_modules ] || ln -s ../frontend/node_modules plugins/node_modules

# Backend: pytest against the host's fixtures, with plugins loaded (the core
# suite runs without them). Frontend: bun test. A no-op with no plugins.

# Run every plugin's own tests.
test-plugins: sync-chartcore-if-stale plugins-link
    #!/usr/bin/env bash
    set -euo pipefail
    shopt -s nullglob
    for dir in plugins/*/; do
        name="$(basename "$dir")"
        [ "$name" = node_modules ] && continue
        if [ -d "$dir/backend/tests" ]; then
            echo "==> $name: backend"
            ( cd {{ backend }} && uv run pytest -c pyproject.toml "../$dir/backend/tests" )
        fi
        if compgen -G "$dir/frontend/*.test.ts" >/dev/null; then
            echo "==> $name: frontend"
            ( cd {{ frontend }} && bun test --conditions=browser "../$dir/frontend" )
        fi
    done

# --- chartcore ---------------------------------------------------------

# uv does not notice changes in chartcore's Rust sources, so without a forced
# reinstall the backend runs a stale module (AttributeError on new functions).
# The dev and test recipes use sync-chartcore-if-stale, which skips the
# reinstall when nothing changed.

# Rebuild the chartcore wheel the backend imports, always.
sync-chartcore:
    cd {{ backend }} && uv sync --reinstall-package chartcore
    @mkdir -p {{ chartcore }}/target && touch {{ chartcore_stamp }}

# Compares the wheel's inputs (Rust sources, CSV tables, Cargo.toml, Cargo.lock,
# pyproject.toml) with the stamp sync-chartcore leaves. A missing input here
# would leave the backend on a stale module.

# Rebuild the chartcore wheel only if its inputs changed.
sync-chartcore-if-stale:
    #!/usr/bin/env bash
    set -euo pipefail
    stamp="{{ chartcore_stamp }}"
    if [[ -f "$stamp" ]] && [[ -z "$(find {{ chartcore }}/src {{ chartcore }}/Cargo.toml {{ chartcore }}/Cargo.lock {{ chartcore }}/pyproject.toml \
            \( -name '*.rs' -o -name '*.csv' -o -name Cargo.toml -o -name Cargo.lock -o -name pyproject.toml \) \
            -newer "$stamp" -print -quit)" ]]; then
        echo "chartcore: unchanged since last sync, skipping (just sync-chartcore to force)"
    else
        just sync-chartcore
    fi

# Re-ingest the fixture cell into the archive the dev backend serves.
ingest:
    cd {{ chartcore }} && cargo run --release --quiet --bin chartcore -- \
        ingest {{ cell }} -o {{ pmtiles }}

# --- frontend ----------------------------------------------------------

# Production build (bundles any plugin under plugins/).
build: plugins-link
    cd {{ frontend }} && bun run build

# Writes the gitignored JSON file `bun run api` reads; no running server needed.
# To refresh the committed frontend/src/api.generated.ts:
#   just openapi-schema && cd frontend && bun run api
# `bun test` makes its own copy of the schema to check for drift.

# Dump the backend's OpenAPI schema.
openapi-schema:
    cd {{ backend }} && uv run python tools/dump_openapi_schema.py {{ frontend }}/tools/openapi/schema.json

# --- deploy (native arm64) ---------------------------------------------

# Run `just setup-pi-deps` once first. The frontend is built here, the chartcore
# wheel on the Pi (cross-compiling a pyo3 wheel for arm64 is fragile). Data and
# config live outside the synced tree, and an existing config is never touched,
# so this is safe to repeat. Details: deploy/README.md.

# Ship the repo, build the wheel on the Pi, install the native service.
deploy target=deploy_target: build
    #!/usr/bin/env bash
    set -euo pipefail
    target="{{ target }}"
    dir="{{ deploy_dir }}"

    echo "==> Rsyncing sources to ${target}:${dir}"
    ssh "${target}" "mkdir -p '${dir}/deploy' '${dir}/frontend'"
    # Source needed to build the wheel + run the backend. Excludes protect the
    # Pi's own build output (chartcore/target, backend/.venv) from --delete.
    # `/backend/data/` holds dev fixtures; the Pi's data is in /var/lib/mivnav.
    # Keep that path anchored and complete: a bare `data/` also matches the
    # package `mivnav/data/`, and `/data/` matches nothing, because the leading
    # `/` means the root of the transfer (here the destination dir).
    rsync -azP --delete \
        --exclude 'target/' --exclude '.venv/' --exclude '__pycache__/' --exclude '/backend/data/' \
        chartcore backend "${target}:${dir}/"
    # Plugins' backend halves (their frontend halves are in the built SPA).
    # Always synced, so a plugin removed here is removed on the Pi too.
    mkdir -p plugins
    rsync -azP --delete --exclude 'node_modules' --exclude '__pycache__/' --exclude 'frontend/' \
        --exclude '.git/' --exclude 'tests/' plugins "${target}:${dir}/"
    # Only the built SPA, not the whole frontend tree.
    rsync -azP --delete frontend/dist "${target}:${dir}/frontend/"
    rsync -azP deploy/mivnav.service deploy/config.default.json deploy/install-service.sh deploy/lib.sh "${target}:${dir}/deploy/"

    echo "==> Building the wheel + venv on ${target} (uv sync) and installing the service"
    # deploy/install-service.sh is shared with deploy/install-from-source.sh.
    ssh "${target}" "bash '${dir}/deploy/install-service.sh'"

# Needs sudo + network on the Pi. A second run is a no-op.

# One-time: install the native build toolchain (Rust + uv + a C compiler) on the Pi.
setup-pi-deps target=deploy_target:
    #!/usr/bin/env bash
    set -euo pipefail
    target="{{ target }}"
    echo "==> Installing the native build toolchain on ${target} (needs sudo + network)"
    ssh "${target}" 'bash -s' < deploy/install-deps.sh

# --- release -----------------------------------------------------------
# Releases are built by .github/workflows/release.yml on a pushed `v*` tag
# (see deploy/README.md, "Cutting a release"). This builds the same bundle
# locally, for the host arch, to test the installer/updater with:
#     deploy/install.sh --bundle chartcore/target/bundle/mivnav-<version>-<arch>.tar.gz
# The wheel is built for this machine's glibc; CI builds it on Debian Bookworm so it
# loads on the Pi. Don't ship a bundle from here.

# Build a local release bundle (host arch) into chartcore/target/bundle/.
bundle version="0.0.0-local":
    #!/usr/bin/env bash
    set -euo pipefail
    wheels="{{ chartcore }}/target/bundle-wheel"
    rm -rf "$wheels"
    (cd {{ chartcore }} && uv build --wheel -o "$wheels")
    (cd {{ frontend }} && bun install --frozen-lockfile && bun run build)
    arch="$(uname -m)"; [ "$arch" = arm64 ] && arch=aarch64
    out="$(deploy/build-bundle.sh "{{ version }}" "$arch" "$wheels"/chartcore-*.whl {{ frontend }}/dist {{ chartcore }}/target/bundle)"
    (cd "$(dirname "$out")" && sha256sum "$(basename "$out")" > SHA256SUMS)
    echo "==> $out (+ SHA256SUMS)"

# `just release` bumps the patch of the last stable tag; `just release 0.4.0
# "What's new."` picks the version and summary. The working copy must be empty:
# `main` moves to @-, is pushed, then `v<version>` is tagged and pushed.

# Push main and tag a release; CI builds and publishes it.
release version="" summary="":
    #!/usr/bin/env bash
    set -euo pipefail
    if [ -n "$(jj diff --summary)" ]; then
        echo "release: working copy has changes — commit them first" >&2; exit 1
    fi
    version="{{ version }}"; version="${version#v}"
    if [ -z "$version" ]; then
        last="$(git tag --sort=-v:refname | grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' | head -1)"
        IFS=. read -r ma mi pa <<< "${last#v}"
        version="${ma}.${mi}.$((pa + 1))"
    fi
    [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$ ]] || { echo "release: bad version '$version'" >&2; exit 1; }
    tag="v${version}"
    if git rev-parse -q --verify "refs/tags/$tag" >/dev/null || git ls-remote --exit-code --tags origin "$tag" >/dev/null; then
        echo "release: tag $tag already exists" >&2; exit 1
    fi
    commit="$(jj log -r @- --no-graph -T 'commit_id')"
    echo "==> main -> $(jj log -r @- --no-graph -T 'commit_id.short() ++ " " ++ description.first_line()')"
    jj bookmark set main -r @-   # refuses to move main backwards/sideways
    jj git push -b main
    summary={{ quote(summary) }}
    msg="mivnav ${version}"
    if [ -n "$summary" ]; then msg="${msg}"$'\n\n'"${summary}"; fi
    git tag -a "$tag" -m "$msg" "$commit"
    git push origin "$tag"
    echo "==> pushed $tag — CI publishes it: https://github.com/Nukifla/mivnav/actions"

# Shellcheck every deploy script and run the installer/updater test harness.
test-deploy:
    uvx --from shellcheck-py shellcheck -x deploy/*.sh deploy/tests/*.sh
    bash deploy/tests/test_update.sh
