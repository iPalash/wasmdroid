#!/bin/sh
# SPDX-License-Identifier: MIT
# Zig supplies arm64 Linux UAPI headers and the linker. At runtime the
# provider and cameraserver supply Android's bionic and libgui.
set -eu
cd "$(dirname "$0")"
zig() { uv run --no-project --with ziglang==0.14.1 python -m ziglang "$@"; }
inc=$(zig env | node -p 'JSON.parse(require("fs").readFileSync(0)).lib_dir')/libc/include
compile() {
    zig cc -target aarch64-linux-musl -nostdlib -shared -fPIC -O2 -Wall -Wextra -Werror \
        -isystem "$inc/aarch64-linux-musl" -isystem "$inc/generic-musl" \
        -isystem "$inc/aarch64-linux-any" -isystem "$inc/any-linux-any" \
        -Wl,-z,max-page-size=16384 "-Wl,-soname,${2##*/}" -s "$1" -o "$2"
}
compile adapter.c "$1/vendor/lib64/libwasmdroid_camera.so"
compile surface.c "$1/system/lib64/libwasmdroid_surface.so"
