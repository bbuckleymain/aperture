# Source this to build the Tauri shell without root, against the RPMs unpacked in
# ~/.local/share/aperture/sysroot (see scripts/rootless-sysroot.sh).
SYS="${APERTURE_SYSROOT:-$HOME/.local/share/aperture/sysroot}"
export PKG_CONFIG_PATH="$SYS/usr/lib64/pkgconfig:$SYS/usr/share/pkgconfig:${PKG_CONFIG_PATH:-}"
export RUSTFLAGS="${RUSTFLAGS:-} -L native=$SYS/usr/lib64 -C link-arg=-Wl,-rpath,$SYS/usr/lib64"
export LD_LIBRARY_PATH="$SYS/usr/lib64:${LD_LIBRARY_PATH:-}"
