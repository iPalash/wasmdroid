// SPDX-License-Identifier: MIT
package dev.wasmdroid.camera;

import android.Manifest;
import android.app.Activity;
import android.content.pm.PackageManager;
import android.content.res.ColorStateList;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.graphics.ImageFormat;
import android.graphics.SurfaceTexture;
import android.hardware.camera2.*;
import android.hardware.camera2.params.*;
import android.media.Image;
import android.media.ImageReader;
import android.os.Bundle;
import android.os.SystemClock;
import android.util.Log;
import android.view.Gravity;
import android.view.Surface;
import android.view.TextureView;
import android.widget.*;
import java.nio.ByteBuffer;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.zip.CRC32;

/** Camera2 preview plus YUV checksums. Launch with --ez yuvOnly true to isolate the YUV stream. */
public final class CameraCheck extends Activity {
    private static final String TAG = "CameraCheck";
    private static final int W = 640, H = 480;
    private final ByteBuffer pixels = ByteBuffer.allocate(W * H);
    private Bitmap luma;
    private ImageView grayscale;
    private TextureView preview;
    private Surface surface;
    private boolean started;
    private TextView status;
    private CameraDevice device;
    private ImageReader reader;
    private long frames, previewFrames, lastUpdate;

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setFitsSystemWindows(true);
        root.setBackgroundColor(Color.BLACK);
        FrameLayout stage = new FrameLayout(this);
        root.addView(stage, new LinearLayout.LayoutParams(-1, 0, 1));
        if (getIntent().getBooleanExtra("yuvOnly", false)) {
            luma = Bitmap.createBitmap(W, H, Bitmap.Config.ALPHA_8);
            grayscale = new ImageView(this);
            grayscale.setImageTintList(ColorStateList.valueOf(Color.WHITE));
            grayscale.setImageBitmap(luma);
            stage.addView(grayscale);
        } else {
            preview = new TextureView(this) {
                @Override protected void onMeasure(int w, int h) {
                    int width = Math.min(MeasureSpec.getSize(w), MeasureSpec.getSize(h) * W / H);
                    setMeasuredDimension(width, width * H / W);
                }
            };
            preview.setSurfaceTextureListener(new TextureView.SurfaceTextureListener() {
                public void onSurfaceTextureAvailable(SurfaceTexture texture, int w, int h) { start(); }
                public void onSurfaceTextureSizeChanged(SurfaceTexture texture, int w, int h) {}
                public void onSurfaceTextureUpdated(SurfaceTexture texture) { previewFrames++; }
                public boolean onSurfaceTextureDestroyed(SurfaceTexture texture) {
                    closeCamera();
                    return true;
                }
            });
            stage.addView(preview, new FrameLayout.LayoutParams(-1, -1, Gravity.CENTER));
        }
        status = new TextView(this);
        status.setTextSize(18);
        status.setPadding(32, 24, 32, 24);
        root.addView(status);
        Button retry = new Button(this);
        retry.setText("Retry camera");
        retry.setOnClickListener(v -> start());
        root.addView(retry);
        setContentView(root);
    }

    private void report(String message) {
        status.setText(message);
        Log.i(TAG, message);
    }

    @Override public void onStart() {
        super.onStart();
        started = true;
        start();
    }

    @Override public void onStop() {
        started = false;
        closeCamera();
        super.onStop();
    }

    private void closeCamera() {
        if (device != null) device.close();
        if (reader != null) reader.close();
        if (surface != null) surface.release();
        surface = null;
        reader = null;
        device = null;
        if (grayscale != null) {
            luma.eraseColor(Color.TRANSPARENT);
            grayscale.invalidate();
        }
    }

    @Override public void onRequestPermissionsResult(int code, String[] permissions, int[] results) {
        if (results.length > 0 && results[0] == PackageManager.PERMISSION_GRANTED) start();
        else report("Camera permission denied");
    }

    private void start() {
        if (!started || (preview != null && !preview.isAvailable())) return;
        closeCamera();
        if (checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.CAMERA}, 1);
            return;
        }
        CameraManager manager = getSystemService(CameraManager.class);
        try {
            String[] ids = manager.getCameraIdList();
            report("Camera IDs " + Arrays.toString(ids));
            if (ids.length == 0) {
                report("No camera found. Enable the browser camera and retry.");
                return;
            }
            String id = ids[0];
            for (String candidate : ids) {
                Integer facing = manager.getCameraCharacteristics(candidate).get(CameraCharacteristics.LENS_FACING);
                Log.i(TAG, "id=" + candidate + " facing=" + facing);
                if (facing != null && facing == CameraCharacteristics.LENS_FACING_EXTERNAL) id = candidate;
            }
            report("Opening camera " + id);
            frames = previewFrames = lastUpdate = 0;
            ImageReader output = ImageReader.newInstance(W, H, ImageFormat.YUV_420_888, 3);
            reader = output;
            output.setOnImageAvailableListener(this::frame, null);
            manager.openCamera(id, getMainExecutor(), new CameraDevice.StateCallback() {
                @Override public void onOpened(CameraDevice camera) {
                    if (reader != output) { camera.close(); return; }
                    device = camera;
                    try {
                        configure(camera, output);
                    } catch (CameraAccessException | RuntimeException e) {
                        report(e.toString());
                        closeCamera();
                    }
                }

                @Override public void onDisconnected(CameraDevice camera) { onError(camera, 0); }

                @Override public void onError(CameraDevice camera, int error) {
                    camera.close();
                    if (reader != output) return;
                    report(error == 0 ? "Camera disconnected" : "Camera error " + error);
                    closeCamera();
                }
            });
        } catch (CameraAccessException | RuntimeException e) {
            report(e.toString());
            closeCamera();
        }
    }

    private void configure(CameraDevice camera, ImageReader output) throws CameraAccessException {
        CaptureRequest.Builder request = camera.createCaptureRequest(CameraDevice.TEMPLATE_PREVIEW);
        ArrayList<OutputConfiguration> outputs = new ArrayList<>();
        if (preview != null) {
            SurfaceTexture texture = preview.getSurfaceTexture();
            texture.setDefaultBufferSize(W, H);
            surface = new Surface(texture);
            request.addTarget(surface);
            outputs.add(new OutputConfiguration(surface));
        }
        request.addTarget(output.getSurface());
        outputs.add(new OutputConfiguration(output.getSurface()));
        String mode = preview == null ? "YUV" : "preview + YUV";
        camera.createCaptureSession(new SessionConfiguration(SessionConfiguration.SESSION_REGULAR, outputs,
                getMainExecutor(), new CameraCaptureSession.StateCallback() {
            @Override public void onConfigured(CameraCaptureSession session) {
                if (reader != output) { session.close(); return; }
                try {
                    session.setRepeatingRequest(request.build(), null, null);
                    report("Waiting for 640 × 480 " + mode);
                } catch (CameraAccessException | RuntimeException e) {
                    report(e.toString());
                    closeCamera();
                }
            }
            @Override public void onConfigureFailed(CameraCaptureSession session) {
                if (reader != output) return;
                report("Camera rejected 640 × 480 " + mode);
                closeCamera();
            }
        }));
    }

    private void frame(ImageReader output) {
        if (reader != output) return;
        try (Image image = output.acquireLatestImage()) {
            if (image == null) return;
            long now = SystemClock.elapsedRealtime();
            boolean sample = ++frames == 1 || now - lastUpdate >= 1000;
            if (grayscale == null && !sample) return;
            Image.Plane y = image.getPlanes()[0]; // YUV_420_888 guarantees a Y pixel stride of 1.
            ByteBuffer buffer = y.getBuffer();
            if (y.getRowStride() != W) {
                pixels.clear();
                for (int row = 0; row < H; row++) {
                    int from = row * y.getRowStride();
                    buffer.limit(from + W).position(from);
                    pixels.put(buffer);
                }
                pixels.flip();
                buffer = pixels;
            }
            buffer.limit(W * H);
            if (grayscale != null) {
                luma.copyPixelsFromBuffer(buffer);
                grayscale.invalidate();
                buffer.rewind();
            }
            if (!sample) return;
            lastUpdate = now;
            CRC32 crc = new CRC32();
            crc.update(buffer);
            long sum = 0;
            for (int i = 0; i < W * H; i += 97) sum += buffer.get(i) & 255;
            report("Camera " + device.getId() + " · 640 × 480 · frame " + frames
                    + (preview == null ? " · YUV only" : " · preview " + previewFrames)
                    + "\nMean Y " + sum / ((W * H + 96) / 97) + " · CRC32 " + Long.toHexString(crc.getValue()));
        }
    }
}
