#!/usr/bin/env bash
# Sign the installers on a GitHub release, so the app's updater will install them.
#
#   scripts/sign-release.sh v0.1.5                       sign what's on the release
#   scripts/sign-release.sh v0.1.5 --binary <path>       also publish the Linux binary (for installs
#                                                        under ~/.local) and sign that
#
# The private key stays on this machine (~/.config/aperture/update-key.pem). The matching public
# key is compiled into the app (PUBLIC_KEY_HEX in crates/core/src/update.rs). Each signature
# covers the tag, the file name and the file's SHA-256, so a file can't be swapped for another.
# Needs: gh, openssl, xxd, sha256sum.
set -euo pipefail
cd "$(dirname "$0")/.."
tag=${1:?usage: scripts/sign-release.sh <tag> [--binary <path>]}
shift || true
binary=""
if [ "${1:-}" = "--binary" ]; then binary=${2:?--binary needs a path}; fi
KEY=${APERTURE_UPDATE_KEY:-$HOME/.config/aperture/update-key.pem}
[ -f "$KEY" ] || { echo "No signing key at $KEY" >&2; exit 1; }

# Signing with a key the app doesn't know would produce signatures nothing accepts.
pub=$(openssl pkey -in "$KEY" -pubout -outform DER | tail -c 32 | xxd -p -c 64)
known=$(sed -n 's/^pub const PUBLIC_KEY_HEX: &str = "\(.*\)";/\1/p' crates/core/src/update.rs)
[ "$pub" = "$known" ] || { echo "The signing key doesn't match PUBLIC_KEY_HEX in update.rs" >&2; exit 1; }

out="dist/release-$tag"
mkdir -p "$out"
openssl pkey -in "$KEY" -pubout -out "$out/public.pem"

if [ -n "$binary" ]; then
  cp "$binary" "$out/aperture-linux-x86_64"
  gh release upload "$tag" "$out/aperture-linux-x86_64" --clobber
fi

for name in $(gh release view "$tag" --json assets --jq '.assets[].name'); do
  case "$name" in
    Aperture_*_x64-setup.exe | Aperture-*.x86_64.rpm | Aperture-*.apk | aperture-linux-x86_64) ;;
    *) continue ;;
  esac
  [ -f "$out/$name" ] || gh release download "$tag" -p "$name" -D "$out"
  sha=$(sha256sum "$out/$name" | cut -d' ' -f1)
  printf 'aperture-update-v1\n%s\n%s\n%s\n' "$tag" "$name" "$sha" > "$out/$name.msg"
  openssl pkeyutl -sign -inkey "$KEY" -rawin -in "$out/$name.msg" -out "$out/$name.sigbin"
  xxd -p -c 256 "$out/$name.sigbin" | tr -d '\n' > "$out/$name.sig"
  openssl pkeyutl -verify -pubin -inkey "$out/public.pem" -rawin -in "$out/$name.msg" -sigfile "$out/$name.sigbin" > /dev/null
  gh release upload "$tag" "$out/$name.sig" --clobber
  echo "signed $name"
done
