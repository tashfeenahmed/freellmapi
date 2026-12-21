#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/../android"

if [ ! -x ./gradlew ]; then
  gradle wrapper --gradle-version 8.9
fi

./gradlew clean assembleRelease

APK="app/build/outputs/apk/release/app-release-unsigned.apk"
test -f "$APK"
printf '\nBuilt %s\n' "$PWD/$APK"
