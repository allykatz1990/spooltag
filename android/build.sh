#!/bin/sh
# Builds app/build/outputs/apk/release/app-release.apk using Docker only (no local Android SDK).
# Signs with your key if android/keystore.properties exists, otherwise with a debug key.
set -e
cd "$(dirname "$0")"
docker build -q -t spooltag-android-builder -f builder.Dockerfile . >/dev/null
mkdir -p "${HOME}/.cache/spooltag-gradle"
docker run --rm -u "$(id -u):$(id -g)" -e GRADLE_USER_HOME=/gradle \
  -v "${HOME}/.cache/spooltag-gradle:/gradle" -v "$PWD:/src" \
  spooltag-android-builder gradle --no-daemon -q assembleRelease
ls -l app/build/outputs/apk/release/app-release.apk
