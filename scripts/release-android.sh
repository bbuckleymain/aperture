#!/usr/bin/env bash
# Build a signed Android APK and (with --publish) attach it to a GitHub release.
#
#   scripts/release-android.sh            build + sign -> dist/android/
#   scripts/release-android.sh --publish  also push the branch and create release v<version>-android.<n>
#
# <n> is the commit count of HEAD, so every release has a higher versionCode than the last and
# installs over it. The APK is signed with ~/.android/debug.keystore (override with
# APERTURE_KEYSTORE / APERTURE_KEY_ALIAS / APERTURE_KEY_PASS); keep using the same key or Android
# refuses the update.
#
# Needs: ANDROID_HOME, NDK_HOME, JAVA_HOME, cargo with the aarch64/x86_64 Android targets, bun, gh.
set -euo pipefail
cd "$(dirname "$0")/.."

publish=0
[ "${1:-}" = "--publish" ] && publish=1

version=$(sed -n 's/^  "version": "\(.*\)",$/\1/p' src-tauri/tauri.conf.json | head -1)
n=$(git rev-list --count HEAD)
tag="v${version}-android.${n}"
targets=${APERTURE_ANDROID_TARGETS:-"aarch64 x86_64"}

if [ "$publish" = 1 ] && [ -n "$(git status --porcelain --untracked-files=no)" ]; then
  echo "Commit your changes first: the release is tagged on HEAD." >&2
  exit 1
fi

# shellcheck disable=SC2086
bun x tauri android build --apk --target $targets \
  --config "{\"bundle\":{\"android\":{\"versionCode\":${n}}}}"

unsigned=src-tauri/gen/android/app/build/outputs/apk/universal/release/app-universal-release-unsigned.apk
bt=$(ls -d "$ANDROID_HOME"/build-tools/* | sort -V | tail -1)
out=dist/android
mkdir -p "$out"
apk="$out/Aperture-${version}-android.${n}.apk"
"$bt/zipalign" -f -p 4 "$unsigned" "$out/aligned.apk"
"$bt/apksigner" sign \
  --ks "${APERTURE_KEYSTORE:-$HOME/.android/debug.keystore}" \
  --ks-key-alias "${APERTURE_KEY_ALIAS:-androiddebugkey}" \
  --ks-pass "pass:${APERTURE_KEY_PASS:-android}" \
  --out "$apk" "$out/aligned.apk"
rm -f "$out/aligned.apk" "$apk.idsig"
"$bt/apksigner" verify "$apk"
echo "Built $apk (versionCode $n)"

[ "$publish" = 1 ] || exit 0

branch=$(git rev-parse --abbrev-ref HEAD)
git push origin "$branch"
git tag -f "$tag"
git push -f origin "$tag"
notes=$(git log -1 --format='%s%n%n%b')
gh release create "$tag" "$apk" --prerelease --target "$(git rev-parse HEAD)" \
  --title "Aperture ${version} for Android (build ${n})" \
  --notes "$notes

Install: download the APK on your phone and open it (allow installs from your browser when Android asks). Builds install over each other.
arm64 phones and x86_64 emulators. Signed with a development key."
echo "Released $tag"

# The app's updater only installs files the maintainer's key has signed.
scripts/sign-release.sh "$tag"
