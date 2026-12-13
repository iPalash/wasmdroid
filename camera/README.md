# Browser camera for Android 17

The local runner can expose the browser's webcam to Android apps as an external Camera2 camera. It offers one 640 × 480 stream size at up to 15 fps. Apps that require a front or back lens, a different resolution or a built-in camera app may skip this camera.

## Run it

Use macOS or Linux with Node.js 22+, Bash, Git, [uv](https://docs.astral.sh/uv/), curl, unzip, tar, and `debugfs` from e2fsprogs. On macOS, `brew install uv e2fsprogs` supplies those two tools. Allow about 8 GB of temporary space for the first build alongside the normal local release.

```sh
git clone --recurse-submodules https://github.com/iPalash/wasmdroid
cd wasmdroid
node local/run.mjs --camera
```

For an existing clone, run `git submodule update --init --depth 1 unkernel` first. The initial camera build downloads the pinned 1.1 GB [LineageOS disk](https://github.com/jqssun/android-lineage-qemu/releases/tag/v2026.11.29) and a Zig toolchain. It checks the zip, disk and extracted files by SHA-256 and caches a roughly 5 MB archive in `local-data/camera.tar`. Later starts reuse it. Run `bash camera/prepare.sh` to rebuild after changing the adapters. Set `CAMERA_SOURCE` to an existing copy of the pinned UTM zip to skip that download.

1. Open [the local phone](http://127.0.0.1:8497/) in Chrome and press **Start**.
2. Save any open work in Android. Press **Set up camera** beside Terminal and confirm. This installs camera services in the phone's writable overlay. On a fresh phone it restarts Android apps once so the framework can start its camera proxy. The screen may go black for about a minute. The webcam stays off.
3. Press **Start camera** and allow access in the browser. When **Stop camera** appears, open an Android app that supports external cameras. Reopen the app if it checked for cameras before startup.
4. Press **Stop camera** to disconnect. Hiding the tab also stops the webcam. Stop before saving or downloading the phone. Set up the camera again when you open another session.

Only enable the webcam in a phone you trust. Android apps with camera permission can use it while connected. The local APK installer normally grants requested runtime permissions at install time. Apps can retain or transmit what they receive, and a saved phone may include app data and previously displayed frames. The bridge requests video only and sends frames directly to the guest in this tab. It does not send them through the local HTTP server or Wisp.

## Check it

The sample app needs JDK 17 and Android SDK platform 35 with build-tools 35.0.0. Set `ANDROID_HOME` if the SDK is outside `~/Library/Android/sdk`.

```sh
camera/test/build.sh
```

Drop `local-data/camera-check.apk` on the running phone. **Camera check** shows the color preview and reads a YUV stream at the same time. Look for increasing preview and frame counts and a changing CRC32 as the image changes.

![Chrome's synthetic camera in the Android Camera2 test app](../docs/screenshots/browser-camera.png)

Run `node --test local/camera.test.mjs` for the browser protocol and server tests. For the integration test, leave the camera-enabled server running and use Chrome with Playwright installed. From a second terminal in the repo, run `node camera/test/smoke.mjs`. Set `PLAYWRIGHT_PATH` to Playwright's absolute module path if needed. The test uses a fresh browser profile and fake video, checks preview and YUV frames through Camera2 twice, and verifies that disconnect releases the tracks and removes the guest device.

## Implementation

This targets the Android 17 snapshot in `local/release.json`. The default run, hosted site and released image remain unchanged. The adapters depend on this version's Android ABI and should be retested when updating the release.

- `prepare.sh` restores the matching camera server, external provider, libraries and manifests omitted from the release. It uses the submodule's partition reader and version pins. Generated archives and binaries stay out of Git.
- `browser.mjs` uses the page's existing guest shell to install those files and run both services as Android's cameraserver user. The provider asks for each frame through its stdout. The browser center-crops a video frame, encodes it as JPEG and writes its little-endian byte length and contents to the provider's stdin.
- `adapter.c` implements the subset of V4L2 used by the external provider in that process. The provider reads MJPEG buffers from a private, temporary `/dev/video0` file. Android handles camera permissions, capture requests and output conversion.
- `surface.c` runs only in cameraserver. It selects YV12 for flexible YUV buffers because this guest's graphics allocator cannot allocate its default NV12 layout. Apps still request standard Camera2 preview and YUV outputs.
