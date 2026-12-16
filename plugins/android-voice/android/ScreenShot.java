package dev.alive.voice;

import android.app.*;
import android.content.Intent;
import android.graphics.*;
import android.hardware.display.*;
import android.media.Image;
import android.media.ImageReader;
import android.media.projection.*;
import android.os.*;
import android.util.DisplayMetrics;
import android.view.WindowManager;
import java.io.File;

/** One consent token, one virtual display, one still. */
public final class ScreenShot extends Service {
    private final Handler main = new Handler(Looper.getMainLooper());
    private MediaProjection projection;
    private VirtualDisplay display;
    private ImageReader reader;
    private ResultReceiver receiver;

    @Override public IBinder onBind(Intent intent) { return null; }

    @Override public int onStartCommand(Intent intent, int flags, int id) {
        receiver = intent.getParcelableExtra("receiver");
        try {
            getSystemService(NotificationManager.class).createNotificationChannel(
                    new NotificationChannel("capture", "Снимок экрана", NotificationManager.IMPORTANCE_LOW));
            startForeground(8271, new Notification.Builder(this, "capture")
                    .setSmallIcon(R.drawable.bee).setContentTitle("Снимок экрана").build());
            projection = getSystemService(MediaProjectionManager.class)
                    .getMediaProjection(Activity.RESULT_OK, intent.getParcelableExtra("grant"));
            projection.registerCallback(new MediaProjection.Callback() {
                @Override public void onStop() { complete(null); }
            }, main);
            // Let the system consent window finish its exit animation.
            main.postDelayed(this::capture, 500);
            main.postDelayed(() -> complete(null), 8000);
        } catch (RuntimeException e) { complete(null); }
        return START_NOT_STICKY;
    }

    private void capture() {
        try {
            DisplayMetrics metrics = new DisplayMetrics();
            getSystemService(WindowManager.class).getDefaultDisplay().getRealMetrics(metrics);
            float scale = Math.min(1f, 2160f / Math.max(metrics.widthPixels, metrics.heightPixels));
            int w = Math.round(metrics.widthPixels * scale), h = Math.round(metrics.heightPixels * scale);
            reader = ImageReader.newInstance(w, h, PixelFormat.RGBA_8888, 2);
            reader.setOnImageAvailableListener(r -> {
                if (r != reader) return;
                File file = null;
                try (Image frame = r.acquireLatestImage()) {
                    if (frame == null) return;
                    Image.Plane plane = frame.getPlanes()[0];
                    Bitmap padded = Bitmap.createBitmap(plane.getRowStride()/plane.getPixelStride(), h, Bitmap.Config.ARGB_8888);
                    padded.copyPixelsFromBuffer(plane.getBuffer());
                    file = RearCamera.save(getCacheDir(), "screen", Bitmap.createBitmap(padded, 0, 0, w, h));
                } catch (Exception ignored) {}
                complete(file);
            }, main);
            display = projection.createVirtualDisplay("Slava screenshot", w, h, metrics.densityDpi,
                    DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR, reader.getSurface(), null, main);
        } catch (RuntimeException e) { complete(null); }
    }

    private void complete(File file) {
        if (receiver == null) return;
        ResultReceiver result = receiver;
        receiver = null;
        main.removeCallbacksAndMessages(null);
        if (display != null) display.release();
        if (reader != null) reader.close();
        reader = null;
        if (projection != null) projection.stop();
        stopForeground(STOP_FOREGROUND_REMOVE);
        stopSelf();
        Bundle data = new Bundle();
        if (file != null) data.putString("file", file.getPath());
        result.send(file == null ? Activity.RESULT_CANCELED : Activity.RESULT_OK, data);
    }

    @Override public void onDestroy() { complete(null); super.onDestroy(); }
}
