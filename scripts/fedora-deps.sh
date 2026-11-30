#!/usr/bin/env bash
# Prints (or with --run, runs) the Fedora packages Aperture needs to build and run.
set -euo pipefail
BUILD="webkit2gtk4.1-devel gtk3-devel libsoup3-devel openssl-devel librsvg2-devel libappindicator-gtk3-devel gcc gcc-c++ pkgconf-pkg-config patchelf file rpm-build"
RUN="webkit2gtk4.1 gstreamer1-plugins-good gstreamer1-plugin-libav mpv"
echo "Build packages:   sudo dnf install -y $BUILD"
echo "Runtime packages: sudo dnf install -y $RUN"
echo "(mpv and gstreamer1-plugin-libav come from RPM Fusion: https://rpmfusion.org/Configuration)"
if [[ "${1:-}" == "--run" ]]; then
  sudo dnf install -y $BUILD $RUN
fi
