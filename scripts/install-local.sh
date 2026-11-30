#!/usr/bin/env bash
# Builds Aperture and installs it for the current user (~/.local). No sudo.
set -euo pipefail
cd "$(dirname "$0")/.."
PREFIX="${PREFIX:-$HOME/.local}"

command -v bun   >/dev/null || { echo "bun is required: https://bun.sh"; exit 1; }
command -v cargo >/dev/null || { echo "Rust is required: https://rustup.rs"; exit 1; }
pkg-config --exists webkit2gtk-4.1 || { echo "WebKitGTK dev files are missing. Run scripts/fedora-deps.sh"; exit 1; }

bun install
bun run build
cargo build --release --manifest-path src-tauri/Cargo.toml
cargo build --release -p aperture-core --bin aperture-relay

install -Dm755 src-tauri/target/release/aperture "$PREFIX/bin/aperture"
install -Dm755 target/release/aperture-relay     "$PREFIX/bin/aperture-relay"
install -Dm644 packaging/aperture.desktop        "$PREFIX/share/applications/aperture.desktop"
install -Dm644 packaging/aperture.svg            "$PREFIX/share/icons/hicolor/scalable/apps/aperture.svg"
install -Dm644 src-tauri/icons/128x128.png       "$PREFIX/share/icons/hicolor/128x128/apps/aperture.png"
update-desktop-database "$PREFIX/share/applications" 2>/dev/null || true
echo "Installed. Run: aperture"
