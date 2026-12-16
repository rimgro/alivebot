package dev.alive.voice;

import android.content.Context;
import android.media.MediaRecorder;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import java.io.File;
import java.io.IOException;
import java.util.List;
import java.util.concurrent.CopyOnWriteArrayList;

/**
 * Process-wide dictation recorder owned by the foreground ReplyService. It keeps
 * recording while MainActivity is folded into the floating bee or paused by the
 * camera/screenshot screens, and auto-submits after the silence timeout.
 */
final class Recorder {
    interface Listener {
        void onRecord(State state);
    }

    static final class State {
        final String session;
        final boolean active, heard, submitted, discarded;
        final float level;
        final int countdown;
        final long elapsed;
        final String error;

        State(String session, boolean active, boolean heard, boolean submitted, boolean discarded,
              float level, int countdown, long elapsed, String error) {
            this.session = session;
            this.active = active;
            this.heard = heard;
            this.submitted = submitted;
            this.discarded = discarded;
            this.level = level;
            this.countdown = countdown;
            this.elapsed = elapsed;
            this.error = error;
        }
    }

    private static final Handler MAIN = new Handler(Looper.getMainLooper());
    private static final List<Listener> LISTENERS = new CopyOnWriteArrayList<>();
    private static final Runnable TICK = Recorder::tick;

    private static MediaRecorder recorder;
    private static Context app;
    private static File audio, image;
    private static Endpoint endpoint;
    private static long started;
    private static String session = "";
    private static String agent = "";
    private static boolean active, heard, submitted, discarded, hold;
    private static float level;
    private static String error;

    static boolean start(Context context, String id, String targetAgent) {
        if (active && id != null && id.equals(session)) {
            if (targetAgent != null) setAgent(targetAgent);
            return true;
        }
        if (active) cancel(null);
        if (image != null) {
            deleteFile(image);
            image = null;
        }
        hold = false;
        File file = null;
        MediaRecorder next = null;
        try {
            app = context.getApplicationContext();
            file = File.createTempFile("voice-", ".m4a", app.getCacheDir());
            next = Build.VERSION.SDK_INT >= 31 ? new MediaRecorder(app) : new MediaRecorder();
            next.setAudioSource(MediaRecorder.AudioSource.VOICE_RECOGNITION);
            next.setOutputFormat(MediaRecorder.OutputFormat.MPEG_4);
            next.setAudioEncoder(MediaRecorder.AudioEncoder.AAC);
            next.setAudioEncodingBitRate(64000);
            next.setAudioSamplingRate(44100);
            next.setOutputFile(file.getPath());
            next.prepare();
            next.start();
            recorder = next;
            audio = file;
            session = id == null ? "" : id;
            agent = targetAgent == null ? "" : targetAgent;
            endpoint = new Endpoint();
            started = SystemClock.elapsedRealtime();
            active = true;
            heard = false;
            submitted = false;
            discarded = false;
            level = 0;
            error = null;
            ReplyService.recordingStarted(app, session, agent);
            publish();
            MAIN.removeCallbacks(TICK);
            MAIN.postDelayed(TICK, 80);
            return true;
        } catch (Exception e) {
            try { if (next != null) next.release(); } catch (Exception ignored) {}
            if (file != null) file.delete();
            return false;
        }
    }

    static State snapshot() {
        long elapsed = active ? SystemClock.elapsedRealtime() - started : 0;
        int countdown = active && endpoint != null ? endpoint.countdown(elapsed) : 0;
        return new State(session, active, heard, submitted, discarded, level, countdown, elapsed, error);
    }

    static boolean isActive() { return active; }

    static boolean activeFor(String id) {
        return active && id != null && id.equals(session);
    }

    static String currentSession() { return session; }

    static String currentAgent() { return agent; }

    static void setAgent(String target) {
        if (active) agent = target == null ? "" : target;
    }

    /** Keep the microphone running while a camera/screenshot result is pending. */
    static void hold(boolean value) {
        hold = value;
    }

    static void attachImage(File file) {
        if (!active) return;
        if (image != null && image != file) {
            try { image.delete(); } catch (Exception ignored) {}
        }
        image = file;
    }

    static File detachImage(File file) {
        if (image == file) {
            File old = image;
            image = null;
            return old;
        }
        return null;
    }

    static File takeImage() {
        File old = image;
        image = null;
        return old;
    }

    static void watch(Listener listener) {
        if (listener == null) return;
        if (!LISTENERS.contains(listener)) LISTENERS.add(listener);
        publishTo(listener, snapshot());
    }

    static void unwatch(Listener listener) {
        if (listener != null) LISTENERS.remove(listener);
    }

    /** Manual send: stop the microphone now and hand the note to ReplyService. */
    static void sendNow() {
        if (!active) return;
        submit();
    }

    static void cancel(String id) {
        if (id != null && active && !id.equals(session)) return;
        stopRecorder();
        deleteFile(audio);
        deleteFile(image);
        audio = null;
        image = null;
        boolean wasActive = active;
        active = false;
        submitted = false;
        discarded = false;
        hold = false;
        error = null;
        level = 0;
        heard = false;
        MAIN.removeCallbacks(TICK);
        if (wasActive) {
            publish();
            Bubble.hide(session);
            ReplyService.recordingStopped();
        }
    }

    private static void tick() {
        if (!active || recorder == null) return;
        long elapsed = SystemClock.elapsedRealtime() - started;
        int peak;
        try {
            peak = recorder.getMaxAmplitude();
        } catch (RuntimeException e) {
            fail("Запись прервана");
            return;
        }
        Endpoint.Decision decision = endpoint.sample(elapsed, peak);
        switch (decision) {
            case DISCARD:
                discard();
                return;
            case SEND:
                if (!hold) {
                    submit();
                    return;
                }
                level = Math.min(1f, (float)Math.sqrt(peak / 17000f));
                heard = endpoint.heard();
                publish();
                MAIN.postDelayed(TICK, 80);
                return;
            default:
                level = Math.min(1f, (float)Math.sqrt(peak / 17000f));
                heard = endpoint.heard();
                publish();
                MAIN.postDelayed(TICK, 80);
        }
    }

    private static void discard() {
        stopRecorder();
        deleteFile(audio);
        audio = null;
        active = false;
        submitted = false;
        discarded = true;
        hold = false;
        heard = false;
        level = 0;
        error = null;
        MAIN.removeCallbacks(TICK);
        publish();
        if (image != null) {
            deleteFile(image);
            image = null;
        }
        Bubble.hide(session);
        ReplyService.recordingStopped();
    }

    private static void fail(String message) {
        stopRecorder();
        deleteFile(audio);
        deleteFile(image);
        audio = null;
        image = null;
        active = false;
        submitted = false;
        discarded = false;
        hold = false;
        level = 0;
        heard = false;
        error = message == null ? "Запись прервана" : message;
        MAIN.removeCallbacks(TICK);
        publish();
        Bubble.hide(session);
        ReplyService.recordingStopped();
    }

    private static void submit() {
        if (!active) return;
        MediaRecorder current = recorder;
        recorder = null;
        File file = audio;
        audio = null;
        boolean ok = false;
        if (current != null) {
            try {
                current.stop();
                ok = file != null && file.exists() && file.length() > 0;
            } catch (RuntimeException e) {
                ok = false;
            } finally {
                try { current.release(); } catch (Exception ignored) {}
            }
        }
        MAIN.removeCallbacks(TICK);
        if (!ok) {
            deleteFile(file);
            deleteFile(image);
            image = null;
            active = false;
            submitted = false;
            discarded = false;
            level = 0;
            error = "Нет записи";
            publish();
            Bubble.hide(session);
            ReplyService.recordingStopped();
            return;
        }
        File attached = image;
        image = null;
        File payload = file;
        if (attached != null) {
            try {
                payload = VoiceHttp.pack(attached, file);
                deleteFile(file);
                deleteFile(attached);
            } catch (IOException packFailed) {
                deleteFile(file);
                deleteFile(attached);
                active = false;
                submitted = false;
                level = 0;
                error = "Не удалось собрать снимок";
                publish();
                Bubble.hide(session);
                ReplyService.recordingStopped();
                return;
            }
        }
        String id = session;
        String target = agent;
        Context context = app;
        active = false;
        submitted = true;
        discarded = false;
        hold = false;
        level = 0;
        error = null;
        heard = endpoint != null && endpoint.heard();
        publish();
        if (context != null && id != null && !id.isEmpty()) {
            ReplyService.send(context, id, payload, target);
        } else {
            deleteFile(payload);
            ReplyService.recordingStopped();
        }
    }

    private static void stopRecorder() {
        MediaRecorder current = recorder;
        recorder = null;
        if (current == null) return;
        try { current.stop(); } catch (RuntimeException ignored) {}
        try { current.release(); } catch (Exception ignored) {}
    }

    private static void deleteFile(File file) {
        if (file != null) {
            try { file.delete(); } catch (Exception ignored) {}
        }
    }

    private static void publish() {
        State state = snapshot();
        if (Looper.myLooper() == Looper.getMainLooper()) {
            for (Listener listener : LISTENERS) listener.onRecord(state);
        } else {
            MAIN.post(() -> { for (Listener listener : LISTENERS) listener.onRecord(state); });
        }
    }

    private static void publishTo(Listener listener, State state) {
        if (Looper.myLooper() == Looper.getMainLooper()) listener.onRecord(state);
        else MAIN.post(() -> listener.onRecord(state));
    }
}
