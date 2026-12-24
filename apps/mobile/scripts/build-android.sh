#!/bin/sh
# Android-Build auf dem Mac (oder Linux mit Android-SDK): APK zum direkten Installieren und AAB für Google Play.
# Signiert mit dem Upload-Schlüssel, wenn KABA_UPLOAD_* gesetzt ist (siehe plugins/withReleaseSigning.js).
# Ergebnis: apps/mobile/build/KaBa-<version>.apk und .aab
set -e
cd "$(dirname "$0")/.."
: "${KABA_BUILD_NUMBER:=1}"
export KABA_BUILD_NUMBER
CI=1 npx expo prebuild --clean --platform android --no-install
(cd android && ./gradlew --no-daemon assembleRelease bundleRelease)
VERSION=$(node -p "require('./package.json').version")
mkdir -p build
cp android/app/build/outputs/apk/release/app-release.apk "build/KaBa-${VERSION}-${KABA_BUILD_NUMBER}.apk"
cp android/app/build/outputs/bundle/release/app-release.aab "build/KaBa-${VERSION}-${KABA_BUILD_NUMBER}.aab"
ls -la build
