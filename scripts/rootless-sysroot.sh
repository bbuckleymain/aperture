#!/usr/bin/env bash
# Installs Aperture's runtime and build dependencies WITHOUT root, into a private folder.
# It downloads the RPMs (dnf download needs no privileges) and unpacks them under
#   ~/.local/share/aperture/sysroot
# Safe to run again. Use scripts/fedora-deps.sh instead if you can sudo.
set -euo pipefail

SYS="${APERTURE_SYSROOT:-$HOME/.local/share/aperture/sysroot}"
RPMS="${TMPDIR:-/tmp}/aperture-rpms"
PKGS="webkit2gtk4.1-devel gtk3-devel libsoup3-devel librsvg2-devel libappindicator-gtk3-devel openssl-devel patchelf mpv"

for tool in dnf rpm2cpio cpio python3; do command -v "$tool" >/dev/null || { echo "missing tool: $tool"; exit 1; }; done
mkdir -p "$SYS" "$RPMS"

echo "==> Downloading packages (no root needed)"
dnf download --resolve --destdir "$RPMS" $PKGS

echo "==> Unpacking into $SYS"
for f in "$RPMS"/*.x86_64.rpm "$RPMS"/*.noarch.rpm; do
  rpm2cpio "$f" | (cd "$SYS" && cpio -idmu --quiet 2>/dev/null)
done

echo "==> Pointing pkg-config files at the sysroot"
for pc in "$SYS"/usr/lib64/pkgconfig/*.pc "$SYS"/usr/share/pkgconfig/*.pc; do
  [ -f "$pc" ] && sed -i -E "s#^([A-Za-z_]+)=/usr#\1=$SYS/usr#; s#-I/usr#-I$SYS/usr#g; s#-L/usr#-L$SYS/usr#g" "$pc"
done

echo "==> Linking development symlinks to the libraries already on your system"
(
  cd "$SYS/usr/lib64"
  for l in $(find . -maxdepth 1 -xtype l); do
    b=$(basename "$(readlink "$l")")
    [ -e "/usr/lib64/$b" ] && ln -sfn "/usr/lib64/$b" "$l"
  done
  [ -e /usr/lib64/libpng16.so.16 ] && ln -sfn /usr/lib64/libpng16.so.16 libpng16.so
)

echo "==> Relocating WebKitGTK's helper-process path (it is compiled in as /usr/libexec/...)"
LIB=$(readlink -f "$SYS/usr/lib64/libwebkit2gtk-4.1.so.0")
SHORT="/var/tmp/apwk-$(id -u)"
python3 - "$LIB" "$SHORT" <<'PY'
import sys
lib, short = sys.argv[1], sys.argv[2].encode()
old = b"/usr/libexec/webkit2gtk-4.1"
b = bytearray(open(lib, "rb").read())
i = b.find(old)
if i < 0:
    print("   already relocated")
else:
    assert len(short) <= len(old), "path too long"
    b[i:i + len(old)] = short + b"\x00" * (len(old) - len(short))
    open(lib, "wb").write(b)
    print("   patched ->", short.decode())
PY
ln -sfn "$SYS/usr/libexec/webkit2gtk-4.1" "$SHORT"

echo "Done. Next: scripts/install-local.sh"
