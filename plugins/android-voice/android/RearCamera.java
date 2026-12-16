package dev.alive.voice;

import android.app.Activity;
import android.content.Intent;
import android.graphics.*;
import android.hardware.Camera;
import android.os.Bundle;
import android.view.*;
import android.widget.*;
import java.io.*;

/** Explicit rear lens selection: an external camera app can ignore lens hints. */
@SuppressWarnings("deprecation")
public final class RearCamera extends Activity implements TextureView.SurfaceTextureListener {
    private Camera camera;
    private TextureView preview;
    private Button shutter;
    private int rotation;
    private boolean shooting;

    @Override protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        FrameLayout root = new FrameLayout(this);
        preview = new TextureView(this);
        preview.setSurfaceTextureListener(this);
        root.addView(preview);
        shutter = new Button(this);
        shutter.setText("Снять фото");
        shutter.setEnabled(false);
        shutter.setOnClickListener(v -> {
            shooting = true;
            shutter.setEnabled(false);
            try {
                camera.takePicture(null, null, (bytes, source) -> {
                    if (source != camera) return;
                    try {
                        Bitmap raw = BitmapFactory.decodeByteArray(bytes, 0, bytes.length);
                        Matrix matrix = new Matrix();
                        matrix.postRotate(rotation);
                        Bitmap photo = Bitmap.createBitmap(raw, 0, 0, raw.getWidth(), raw.getHeight(), matrix, true);
                        File file = save(getCacheDir(), "photo", photo);
                        setResult(RESULT_OK, new Intent().putExtra("file", file.getPath()));
                        finish();
                    } catch (Exception e) { failed(); }
                });
            } catch (RuntimeException e) { failed(); }
        });
        FrameLayout.LayoutParams p = new FrameLayout.LayoutParams(-2, -2, Gravity.BOTTOM | Gravity.CENTER_HORIZONTAL);
        p.bottomMargin = Math.round(54 * getResources().getDisplayMetrics().density);
        root.addView(shutter, p);
        setContentView(root);
    }

    static File save(File dir, String prefix, Bitmap bitmap) throws IOException {
        File file = File.createTempFile(prefix, ".jpg", dir);
        try (FileOutputStream stream = new FileOutputStream(file)) {
            if (!bitmap.compress(Bitmap.CompressFormat.JPEG, 89, stream) || file.length() > 2900000)
                throw new IOException();
            return file;
        } catch (IOException e) {
            file.delete();
            throw e;
        }
    }

    private void failed() {
        Toast.makeText(this, "Не удалось снять фото с задней камеры", Toast.LENGTH_SHORT).show();
        finish();
    }

    private Camera.Size choose(java.util.List<Camera.Size> sizes, double ratio) {
        Camera.Size best = null;
        double score = Double.MAX_VALUE;
        for (Camera.Size s : sizes) {
            double cost = Math.abs((double)s.width/s.height - ratio) * 4000 + Math.abs(1920 - s.width);
            if (s.width > 2048) cost += 10000;
            if (cost < score) { score = cost; best = s; }
        }
        return best;
    }

    @Override public void onSurfaceTextureAvailable(SurfaceTexture texture, int w, int h) {
        if (camera != null) return;
        try {
            Camera.CameraInfo info = new Camera.CameraInfo();
            for (int i = 0; i < Camera.getNumberOfCameras(); i++) {
                Camera.getCameraInfo(i, info);
                if (info.facing != Camera.CameraInfo.CAMERA_FACING_BACK) continue;
                camera = Camera.open(i);
                rotation = (info.orientation + 360 - getWindowManager().getDefaultDisplay().getRotation()*90) % 360;
                camera.setDisplayOrientation(rotation);
                Camera.Parameters params = camera.getParameters();
                Camera.Size pic = choose(params.getSupportedPictureSizes(), 4.0/3);
                Camera.Size view = choose(params.getSupportedPreviewSizes(), (double)pic.width/pic.height);
                params.setPictureSize(pic.width, pic.height);
                params.setPreviewSize(view.width, view.height);
                if (params.getSupportedFocusModes().contains(Camera.Parameters.FOCUS_MODE_CONTINUOUS_PICTURE))
                    params.setFocusMode(Camera.Parameters.FOCUS_MODE_CONTINUOUS_PICTURE);
                camera.setParameters(params);
                float aspect = rotation % 180 == 0 ? (float)view.width/view.height : (float)view.height/view.width;
                float scale = aspect * h / w;
                Matrix fit = new Matrix();
                fit.setScale(Math.min(1, scale), Math.min(1, 1/scale), w/2f, h/2f);
                preview.setTransform(fit);
                camera.setPreviewTexture(texture);
                camera.startPreview();
                return;
            }
        } catch (Exception ignored) {}
        failed();
    }

    private void release() {
        shooting = false;
        shutter.setEnabled(false);
        if (camera != null) camera.release();
        camera = null;
    }
    @Override protected void onResume() {
        super.onResume();
        if (preview.isAvailable()) onSurfaceTextureAvailable(preview.getSurfaceTexture(), preview.getWidth(), preview.getHeight());
    }
    @Override protected void onPause() { release(); super.onPause(); }
    @Override public boolean onSurfaceTextureDestroyed(SurfaceTexture t) { release(); return true; }
    @Override public void onSurfaceTextureSizeChanged(SurfaceTexture t, int w, int h) {}
    @Override public void onSurfaceTextureUpdated(SurfaceTexture t) {
        if (camera != null && !shooting) shutter.setEnabled(true);
    }
}
