#!/usr/bin/env bash
# Run from the checkout root on the PR runner or in NoMac's synced project.
set -euo pipefail
test "$(uname -m)" = arm64

if [[ ${1:-} == --nomac ]]; then
  export OPENCODE_VERSION="${2:?}" OPENCODE_CHANNEL="${3:?}" GITHUB_REPOSITORY="${4:?}"
  export CARGO_HOME="$HOME/drive/cargo" RUSTUP_HOME="$HOME/drive/rustup"
  export CARGO_TARGET_DIR="$HOME/drive/target" BUN_INSTALL="$HOME/drive/bun"
  export PATH="$CARGO_HOME/bin:$BUN_INSTALL/bin:$PATH"
  RUNNER_TEMP=$(mktemp -d)
  export RUNNER_TEMP
  trap 'rm -rf "$RUNNER_TEMP"' EXIT

  if [[ ! -x "$CARGO_HOME/bin/rustup" ]]; then
    curl -fsSL --retry 3 https://static.rust-lang.org/rustup/archive/1.29.4/aarch64-apple-darwin/rustup-init -o "$RUNNER_TEMP/rustup-init"
    echo "217d1f3386b158fa54c14e234bf59b060abfb955d511e2603e94ace0467796f8  $RUNNER_TEMP/rustup-init" | shasum -a 256 -c -
    chmod +x "$RUNNER_TEMP/rustup-init"
    "$RUNNER_TEMP/rustup-init" -y --no-modify-path --default-toolchain none
  fi
  if [[ ! -x "$BUN_INSTALL/bin/bun" || $("$BUN_INSTALL/bin/bun" --version) != 1.4.4 ]]; then
    curl -fsSL --retry 3 https://github.com/oven-sh/bun/releases/download/bun-v1.4.4/bun-darwin-aarch64.zip -o "$RUNNER_TEMP/bun.zip"
    echo "c240d7f0ccb90c263a849fcdb09b7ee62630d921348ed6aafda86b9d577bc510  $RUNNER_TEMP/bun.zip" | shasum -a 256 -c -
    unzip -q "$RUNNER_TEMP/bun.zip" -d "$RUNNER_TEMP"
    mkdir -p "$BUN_INSTALL/bin"
    install -m 755 "$RUNNER_TEMP/bun-darwin-aarch64/bun" "$BUN_INSTALL/bin/bun"
  fi
  bun install --frozen-lockfile --ignore-scripts
  (cd packages/desktop && rustup toolchain install --no-self-update --no-update)
fi

export OPENCODE_RUNE_VERSION="$OPENCODE_VERSION"
export CARGO_INCREMENTAL=0 CARGO_BUILD_JOBS=2
export OPENCODE_RUNE_BUILD_CHANNEL=stable OPENCODE_RUNE_BUNDLE_CLI=0 OPENCODE_RUNE_PGO_USE=0
export OPENCODE_RUNE_TARGET=aarch64-apple-darwin OPENCODE_RUNE_PROFILE=release-thin
export OPENCODE_RUNE_SQUIRREL_BRIDGE=0 OPENCODE_RUNE_LEGACY_MACOS_TRAMPOLINE=0

bun packages/cli/script/desktop-release.ts --list
(
  cd packages/desktop
  bash apps/desktop/scripts/set-crate-version.sh "$PWD" "$OPENCODE_RUNE_VERSION"
  bash apps/desktop/scripts/build-app.sh "$RUNNER_TEMP/app"
  OPENCODE_RUNE_SMOKE_HEADLESS=1 bash apps/desktop/scripts/smoke-app.sh "$RUNNER_TEMP/app/Shuvcode.app"
  mkdir -p "$RUNNER_TEMP/raw"
  COPYFILE_DISABLE=1 tar --no-mac-metadata -czf "$RUNNER_TEMP/raw/Shuvcode.app.tar.gz" -C "$RUNNER_TEMP/app" Shuvcode.app
)
# The named drive persists between builds. Pull only this release's files.
rm -rf desktop-staged
bun packages/cli/script/desktop-release.ts --target=darwin-arm64 --packed="$RUNNER_TEMP/raw" --outdir=desktop-staged
