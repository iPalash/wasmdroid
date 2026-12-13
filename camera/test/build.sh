#!/bin/sh
# SPDX-License-Identifier: MIT
# JDK 17 and Android SDK 35. The test key stays in the ignored local-data directory.
set -eu
cd "$(dirname "$0")"
sdk=${ANDROID_HOME:-${ANDROID_SDK_ROOT:-"$HOME/Library/Android/sdk"}}
tools="$sdk/build-tools/35.0.0"
android="$sdk/platforms/android-35/android.jar"
out="$PWD/../../local-data"
mkdir -p "$out"
work=$(mktemp -d "$out/camera-check.XXXXXX")
trap 'rm -rf "$work"' EXIT
key="$out/camera-check.p12"

javac --release 8 -cp "$android" -d "$work" CameraCheck.java
"$tools/d8" --lib "$android" --min-api 34 --output "$work" "$work"/dev/wasmdroid/camera/*.class
"$tools/aapt2" link -I "$android" --manifest AndroidManifest.xml -o "$work/app.apk"
jar uf "$work/app.apk" -C "$work" classes.dex
if [ ! -f "$key" ]; then
    umask 077
    keytool -genkeypair -alias test -keyalg RSA -keystore "$key" -storepass android \
        -dname 'CN=Camera check test' -validity 3650
fi
"$tools/apksigner" sign --ks "$key" --ks-pass pass:android --out "$out/camera-check.apk" "$work/app.apk"
"$tools/apksigner" verify "$out/camera-check.apk"
echo "Built local-data/camera-check.apk"
