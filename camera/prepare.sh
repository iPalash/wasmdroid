#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Build local-data/camera.tar from the Android 17 image pinned by unkernel.
# CAMERA_SOURCE can name a local UTM zip. CAMERA_EXTRACTED can instead name
# a tree containing the files in SHA256SUMS. Both inputs are read-only.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
out=$here/../local-data
android=$here/../unkernel/guest/distro/android
die() { echo "camera/prepare.sh: $*" >&2; exit 1; }
[[ -z ${CAMERA_SOURCE:-} || -z ${CAMERA_EXTRACTED:-} ]] || die "choose CAMERA_SOURCE or CAMERA_EXTRACTED"

mkdir -p "$out"
work=$(mktemp -d "$out/.camera.XXXXXXXX")
trap 'rm -r "$work"' EXIT
adapters=(vendor/lib64/libwasmdroid_camera.so system/lib64/libwasmdroid_surface.so)
mkdir -p "$work/vendor/lib64" "$work/system/lib64"
sh "$here/build.sh" "$work"

sum=(sha256sum)
command -v sha256sum >/dev/null || sum=(shasum -a 256)
if [[ -z ${CAMERA_EXTRACTED:-} ]]; then
	[[ -f $android/versions/17/version.sh ]] || die "run git submodule update --init unkernel first"
	# shellcheck disable=SC1091
	JARS='' source "$android/versions/17/version.sh"
	debugfs=$(PATH="$PATH:/usr/sbin:/opt/homebrew/opt/e2fsprogs/sbin:/usr/local/opt/e2fsprogs/sbin" command -v debugfs) ||
		die "install debugfs (e2fsprogs)"
	command -v uv >/dev/null || die "install uv to extract the Android partitions"
	zip=${CAMERA_SOURCE:-$work/$ANDROID_ZIP_NAME}
	if [[ -z ${CAMERA_SOURCE:-} ]]; then
		echo "Downloading $ANDROID_ZIP_NAME (1.1 GB)"
		curl -fL --retry 3 -o "$zip" "$ANDROID_URL"
	fi
	[[ $("${sum[@]}" < "$zip" | cut -d' ' -f1) == "$ANDROID_SHA256" ]] || die "wrong SHA-256 for $zip"
	unzip -p "$zip" "$ANDROID_MEMBER" > "$work/vda.qcow2"
	[[ $("${sum[@]}" < "$work/vda.qcow2" | cut -d' ' -f1) == "$ANDROID_MEMBER_SHA256" ]] || die "wrong SHA-256 for $ANDROID_MEMBER"
	uv run --no-project python -I "$android/tools/super.py" "$work/vda.qcow2" "$work" system vendor
fi

files=()
while read -r _ path; do
	mkdir -p "$work/${path%/*}"
	if [[ -n ${CAMERA_EXTRACTED:-} ]]; then
		cat "$CAMERA_EXTRACTED/$path" > "$work/$path"
	else
		# The system partition includes /system. The vendor partition starts at /vendor.
		(cd "$work" && "$debugfs" -R "dump /${path#vendor/} $path" "${path%%/*}.img")
	fi
	[[ -s $work/$path ]] || die "could not extract $path"
	files+=("$path")
done < "$here/SHA256SUMS"

cd "$work"
"${sum[@]}" -c "$here/SHA256SUMS"
chmod 644 "${files[@]}" "${adapters[@]}"
chmod 755 system/bin/cameraserver vendor/bin/hw/android.hardware.camera.provider-V1-external-service
# Archive only the named files. Directory headers would alter Android's permissions.
owner=(--owner=0 --group=0)
if [[ $(tar --version) == *bsdtar* ]]; then owner=(--uid 0 --gid 0 --uname root --gname root); fi
COPYFILE_DISABLE=1 tar --format=ustar "${owner[@]}" -cf camera.tar "${files[@]}" "${adapters[@]}"
mv camera.tar "$out/camera.tar"
echo "Built local-data/camera.tar"
