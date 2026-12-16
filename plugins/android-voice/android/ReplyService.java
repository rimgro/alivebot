package dev.alive.voice;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ServiceInfo;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.SystemClock;
import java.io.File;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;

/**
 * Foreground (dataSync) service that owns one voice-note exchange per session:
 * POST the audio file, then poll {@code GET /voice?reply=<id>} until the agent
 * answers, the attempt fails, or the 5-minute budget runs out. It keeps working
 * after the overlay Activity is closed; the listener contract below is how the
 * UI (overlay, bubble, deep link) follows along.
 *
 * Listener contract — {@link Listener#update(String, String)} is always called
 * on the main thread, and {@link #watch(String, Listener)} immediately reports
 * the session's latest state to the new listener:
 *
 *   sending  — POST (or a POST retry) is in flight; text is "".
 *   waiting  — delivered, polling for the reply; text is "".
 *   reply    — final; text is the agent's reply.
 *   error    — final; text is a user-readable error (Russian, as in Companion).
 *   timeout  — final; the 5-minute budget elapsed; text is "Пока без ответа".
 *
 * Only transitions are published (waiting heartbeats are not re-sent). Final
 * states stay in the in-memory store for {@link #RESULT_TTL_MS} so a later
 * watch() (e.g. from the RESULT deep link) still gets the result; afterwards
 * watch() reports {@code error / "Сессия не найдена"}.
 *
 * If no listener is connected when a session reaches a final state, a
 * notification is published whose PendingIntent opens MainActivity with action
 * {@link #ACTION_RESULT} and extra {@link #EXTRA_SESSION}. Every final state
 * also calls {@code Bubble.ready(session)}; on timeout
 * {@code Bubble.hide(session)} is called right after.
 *
 * The server's POST response is stored per session: {@link #transcript(String)}
 * returns the recognized transcript ("" until POST succeeds / unknown session).
 */
public final class ReplyService extends Service {

    public interface Listener {
        void update(String state, String text);
    }

    public static final String ACTION_RESULT = "dev.alive.voice.RESULT";
    public static final String ACTION_RECORD = "dev.alive.voice.RECORD";
    public static final String EXTRA_SESSION = "session";

    private static final String STATE_SENDING = "sending";
    private static final String STATE_WAITING = "waiting";
    private static final String STATE_REPLY = "reply";
    private static final String STATE_ERROR = "error";
    private static final String STATE_TIMEOUT = "timeout";

    private static final String PREFS = "voice_settings";
    private static final String CHANNEL = "voice_reply";
    private static final String PROGRESS = "voice_progress";
    private static final String INBOX = "voice_notifications";
    private static final int FOREGROUND_ID = 1;

    /** Overall per-session budget: POST retries + polling, from send()/retry(). */
    private static final long BUDGET_MS = 5 * 60_000L;
    /** How long a finished session (and its result/transcript) stays readable. */
    private static final long RESULT_TTL_MS = 10 * 60_000L;
    private static final int MAX_POST_ATTEMPTS = 3;
    private static final int MAX_SESSIONS = 20;
    private static final long FIRST_POLL_DELAY_MS = 1_000L;
    private static final long POLL_BASE_MS = 1_600L;
    private static final long POLL_MAX_MS = 20_000L;

    private static final Handler MAIN = new Handler(Looper.getMainLooper());
    private static final ScheduledExecutorService EXEC = Executors.newScheduledThreadPool(2, runnable -> {
        Thread thread = new Thread(runnable, "ReplyService");
        thread.setDaemon(true);
        return thread;
    });
    private static final Object LOCK = new Object();
    private static final ConcurrentHashMap<String, Session> SESSIONS = new ConcurrentHashMap<>();
    private static final ConcurrentHashMap<String, List<Listener>> PENDING_WATCHERS = new ConcurrentHashMap<>();
    private static volatile ReplyService instance;

    private static final class Session {
        final String id;
        final Context appContext;
        final String address;
        final String token;
        final String agent;
        final List<Listener> listeners = new ArrayList<>(); // guarded by synchronized (this)
        volatile File audio;
        volatile String state = STATE_SENDING;
        volatile String text = "";
        volatile String transcript = "";
        volatile String serverId;
        volatile boolean posted;
        volatile int postAttempts;
        volatile int pollAttempts;
        volatile long deadlineAt;
        volatile boolean finished;
        volatile long finishedAt;
        volatile ScheduledFuture<?> future;
        volatile ScheduledFuture<?> eviction;

        Session(Context appContext, String id, File audio, String targetAgent) {
            this.appContext = appContext;
            this.id = id;
            this.audio = audio;
            SharedPreferences prefs = appContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
            this.address = prefs.getString("url", "");
            this.token = prefs.getString("token", "");
            this.agent = targetAgent == null ? prefs.getString("agent", "") : targetAgent;
            this.deadlineAt = SystemClock.elapsedRealtime() + BUDGET_MS;
        }
    }

    // ------------------------------------------------------------------ API

    /**
     * Hands {@code audio} over to the service for session {@code session}
     * (a caller-generated UUID): the service owns the file from here — it is
     * deleted once the server accepts the POST. While the session is active
     * (or already has a reply) a repeated send() for the same session is
     * ignored, so a POST is never duplicated by a retry of this call. After a
     * final error/timeout, send() with a (new) file starts a fresh attempt.
     * Invalid arguments are a silent no-op.
     */
    public static void send(Context context, String session, File audio) {
        send(context, session, audio, null);
    }

    public static void send(Context context, String session, File audio, String agent) {
        if (context == null || session == null || session.isEmpty()) return;
        Context app = context.getApplicationContext();
        purgeExpired();
        Session fresh;
        synchronized (LOCK) {
            Session current = SESSIONS.get(session);
            if (current != null) {
                synchronized (current) {
                    if (!current.finished || STATE_REPLY.equals(current.state)) return;
                }
                // Finished error/timeout: supersede it with a fresh attempt.
                File old = current.audio;
                if (old != null && audio != null && !old.equals(audio)) {
                    try { old.delete(); } catch (Exception ignored) {}
                }
                current.audio = null;
            }
            fresh = new Session(app, session, audio, agent);
            SESSIONS.put(session, fresh);
            List<Listener> pending = PENDING_WATCHERS.remove(session);
            if (pending != null) {
                synchronized (pending) {
                    synchronized (fresh) {
                        fresh.listeners.addAll(pending);
                    }
                }
            }
            evictOverflowLocked();
        }
        // Everything under LOCK above is map bookkeeping; now announce + start.
        List<Listener> snapshot;
        synchronized (fresh) {
            snapshot = new ArrayList<>(fresh.listeners);
        }
        for (Listener listener : snapshot) postUpdate(listener, STATE_SENDING, "");
        startServiceQuietly(app, session);
        schedule(fresh, 0);
        refreshOrStop();
    }

    /**
     * Subscribes {@code listener} to session updates on the main thread and
     * immediately reports the latest state. For an unknown/expired session the
     * watcher is remembered (a later send() for that session adopts it) and an
     * immediate {@code error / "Сессия не найдена"} is delivered.
     */
    public static void watch(String session, Listener listener) {
        if (session == null || session.isEmpty() || listener == null) return;
        purgeExpired();
        Session current = SESSIONS.get(session);
        if (current != null) {
            deliverCurrent(current, listener);
            return;
        }
        List<Listener> pending = PENDING_WATCHERS.get(session);
        if (pending == null) {
            List<Listener> created = new ArrayList<>();
            List<Listener> raced = PENDING_WATCHERS.putIfAbsent(session, created);
            pending = raced != null ? raced : created;
        }
        synchronized (pending) {
            if (!pending.contains(listener)) pending.add(listener);
        }
        postUpdate(listener, STATE_ERROR, "Сессия не найдена");
    }

    /** Subscribes while a note is still recording: no premature "not found" update. */
    public static void follow(String session, Listener listener) {
        if (session == null || session.isEmpty() || listener == null) return;
        purgeExpired();
        Session current = SESSIONS.get(session);
        if (current != null) {
            deliverCurrent(current, listener);
            return;
        }
        List<Listener> pending = PENDING_WATCHERS.get(session);
        if (pending == null) {
            List<Listener> created = new ArrayList<>();
            List<Listener> raced = PENDING_WATCHERS.putIfAbsent(session, created);
            pending = raced != null ? raced : created;
        }
        synchronized (pending) {
            if (!pending.contains(listener)) pending.add(listener);
        }
    }

    /** Removes a subscription made with {@link #watch(String, Listener)}. */
    public static void unwatch(String session, Listener listener) {
        if (session == null || session.isEmpty() || listener == null) return;
        Session current = SESSIONS.get(session);
        if (current != null) {
            synchronized (current) {
                current.listeners.remove(listener);
            }
        }
        List<Listener> pending = PENDING_WATCHERS.get(session);
        if (pending != null) {
            synchronized (pending) {
                pending.remove(listener);
                if (pending.isEmpty()) PENDING_WATCHERS.remove(session, pending);
            }
        }
    }

    /** Recognized transcript stored from the POST response; "" when unavailable. */
    public static String transcript(String session) {
        if (session == null || session.isEmpty()) return "";
        Session current = SESSIONS.get(session);
        if (current == null || current.transcript == null) return "";
        return current.transcript;
    }

    // A notification can outlive the process that received it. Keep only the
    // last few unread replies in private app storage; consume them on open.
    static String[] openNotification(Context context, String id) {
        SharedPreferences store = context.getSharedPreferences(INBOX, MODE_PRIVATE);
        String raw = store.getString(id, null);
        if (raw == null) return null;
        store.edit().remove(id).apply();
        context.getSystemService(NotificationManager.class).cancel(0x20000000 | (id.hashCode() & 0x0fffffff));
        try {
            org.json.JSONArray item = new org.json.JSONArray(raw);
            return new String[]{item.getString(1), item.getString(2)};
        } catch (org.json.JSONException invalid) { return null; }
    }

    private static void rememberNotification(Context app, Session session) {
        SharedPreferences store = app.getSharedPreferences(INBOX, MODE_PRIVATE);
        if (store.getAll().size() >= MAX_SESSIONS) {
            long oldest = Long.MAX_VALUE;
            String key = null;
            for (String id : store.getAll().keySet()) {
                try {
                    long time = new org.json.JSONArray(store.getString(id, "")).getLong(0);
                    if (time < oldest) { oldest = time; key = id; }
                } catch (org.json.JSONException invalid) { key = id; break; }
            }
            if (key != null) store.edit().remove(key).apply();
        }
        String raw = new org.json.JSONArray().put(System.currentTimeMillis())
                .put(session.transcript).put(session.text).toString();
        store.edit().putString(session.id, raw).apply();
    }

    /**
     * Manual retry of a finished session. Returns true when a retry was
     * scheduled, false when there is nothing to retry:
     *
     *   unknown session / still active / already has a reply → false, no-op.
     *   final error before a successful POST, audio file still present →
     *       budget and POST attempts reset, POST is retried (state sending).
     *   final error/timeout after a successful POST (server id known) →
     *       polling resumes against the same server id, no new POST (waiting).
     *   final error and the audio file is gone → false; the stored error text
     *       becomes "Нет записи для повторной отправки".
     *
     * The audio file is kept on disk until the POST succeeds, precisely so a
     * manual retry can re-send it; after a successful POST it is deleted.
     * The caller should watch() again after a successful retry() to observe
     * the new attempt (watchers of the finished attempt are released).
     */
    public static boolean retry(Context context, String session) {
        if (context == null || session == null || session.isEmpty()) return false;
        purgeExpired();
        Session current = SESSIONS.get(session);
        if (current == null) return false;
        boolean resumePolling;
        synchronized (current) {
            if (!current.finished || STATE_REPLY.equals(current.state)) return false;
            if (!current.posted) {
                File file = current.audio;
                if (file == null || !file.exists() || file.length() == 0) {
                    current.text = "Нет записи для повторной отправки";
                    return false;
                }
            }
            resumePolling = current.posted;
            current.finished = false;
            current.finishedAt = 0;
            current.postAttempts = 0;
            current.pollAttempts = 0;
            current.deadlineAt = SystemClock.elapsedRealtime() + BUDGET_MS;
            current.state = resumePolling ? STATE_WAITING : STATE_SENDING;
            current.text = "";
            if (current.eviction != null) {
                current.eviction.cancel(false);
                current.eviction = null;
            }
        }
        Context app = context.getApplicationContext();
        startServiceQuietly(app, session);
        schedule(current, resumePolling ? FIRST_POLL_DELAY_MS : 0);
        refreshOrStop();
        return true;
    }

    // ------------------------------------------------------------- lifecycle

    @Override public void onCreate() {
        super.onCreate();
        instance = this;
        ensureChannel(this);
        startForegroundCompat(buildForeground());
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        instance = this;
        ensureChannel(this);
        startForegroundCompat(buildForeground());
        refreshOrStop();
        return START_NOT_STICKY;
    }

    static void recordingStarted(Context app, String session, String agent) {
        if (app == null) return;
        try {
            Intent intent = new Intent(app, ReplyService.class)
                    .setAction(ACTION_RECORD)
                    .putExtra(EXTRA_SESSION, session)
                    .putExtra("agent", agent);
            app.startForegroundService(intent);
        } catch (Exception ignored) {
            // The in-process recorder still runs while the app stays alive.
        }
    }

    static void recordingStopped() {
        if (Looper.myLooper() == Looper.getMainLooper()) refreshOrStop();
        else MAIN.post(ReplyService::refreshOrStop);
    }

    @Override public void onDestroy() {
        if (instance == this) instance = null;
        super.onDestroy();
    }

    @Override public IBinder onBind(Intent intent) {
        return null;
    }

    private void startForegroundCompat(Notification notification) {
        try {
            if (Build.VERSION.SDK_INT >= 29) {
                int type = ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC;
                if (Build.VERSION.SDK_INT >= 30 && Recorder.isActive())
                    type |= ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE;
                startForeground(FOREGROUND_ID, notification, type);
            } else {
                startForeground(FOREGROUND_ID, notification);
            }
        } catch (Exception ignored) {
            try { startForeground(FOREGROUND_ID, notification); } catch (Exception ignoredAgain) {}
        }
    }

    private Notification buildForeground() {
        String text = "Slava Companion";
        boolean anyWaiting = false;
        boolean anySending = false;
        for (Session session : SESSIONS.values()) {
            if (session.finished) continue;
            if (STATE_WAITING.equals(session.state)) anyWaiting = true;
            if (STATE_SENDING.equals(session.state)) anySending = true;
        }
        if (Recorder.isActive()) text = "Идёт запись…";
        else if (anyWaiting) text = "Жду ответ…";
        else if (anySending) text = "Отправляю…";
        Notification.Builder builder = new Notification.Builder(this, PROGRESS)
                .setSmallIcon(R.drawable.ic_reply)
                .setContentTitle("Slava Companion")
                .setContentText(text)
                .setOngoing(true)
                .setOnlyAlertOnce(true);
        String id = Recorder.currentSession();
        if (id == null || id.isEmpty()) {
            for (Session session : SESSIONS.values()) {
                if (!session.finished) { id = session.id; break; }
            }
        }
        if (id != null && !id.isEmpty()) {
            Intent open = new Intent(this, MainActivity.class).setAction(ACTION_RESULT)
                    .putExtra(EXTRA_SESSION, id)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
            PendingIntent pending = PendingIntent.getActivity(this, 77, open,
                    PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
            builder.setContentIntent(pending);
        }
        return builder.build();
    }

    // ---------------------------------------------------------------- engine

    private static void runSession(Session session) {
        try {
            if (session.finished) return;
            if (SystemClock.elapsedRealtime() >= session.deadlineAt) {
                finish(session, STATE_TIMEOUT, "Пока без ответа");
                return;
            }
            if (!session.posted) attemptPost(session);
            else attemptPoll(session);
        } catch (Exception ignored) {
            // A transient engine hiccup must not strand the session: retry
            // through the normal backoff until the budget ends it.
            if (!session.finished) {
                if (SystemClock.elapsedRealtime() >= session.deadlineAt) {
                    finish(session, STATE_TIMEOUT, "Пока без ответа");
                } else {
                    schedule(session, 2_000L);
                }
            }
        }
    }

    private static void attemptPost(Session session) {
        File file = session.audio;
        if (file == null || !file.exists() || file.length() == 0) {
            finish(session, STATE_ERROR, "Нет записи");
            return;
        }
        if (!VoiceHttp.validUrl(session.address)) {
            finish(session, STATE_ERROR, "Проверьте настройки Slava Companion");
            return;
        }
        if (session.token == null || session.token.isEmpty()) {
            finish(session, STATE_ERROR, "Проверьте токен доступа");
            return;
        }
        session.postAttempts++;
        VoiceHttp.Result result = VoiceHttp.request(session.address, session.token, file, session.agent, session.id);
        if (result.error == null && result.data != null) {
            String serverId = result.data.optString("id", "");
            if (!serverId.isEmpty()) {
                String transcript = result.data.optString("transcript", "");
                synchronized (session) {
                    session.serverId = serverId;
                    session.posted = true;
                    session.transcript = transcript == null ? "" : transcript.trim();
                }
                deleteAudio(session);
                publish(session, STATE_WAITING, "");
                schedule(session, FIRST_POLL_DELAY_MS);
                return;
            }
        }
        boolean fatal = result.code == 401 || result.code == 403 || result.code == 400
                || result.code == 413 || result.code == 415;
        if (fatal || session.postAttempts >= MAX_POST_ATTEMPTS) {
            finish(session, STATE_ERROR, result.error != null ? result.error : "Нет подтверждения доставки");
            return;
        }
        // Retryable (429/5xx/network loss where the server may have accepted
        // the POST): bounded re-POST of the same file. The bridge dedupes by
        // audio hash, so a re-POST cannot wake the agent twice.
        schedule(session, session.postAttempts <= 1 ? 2_000L : 5_000L);
    }

    private static void attemptPoll(Session session) {
        String address = session.address + "?reply=" + Uri.encode(session.serverId);
        VoiceHttp.Result result = VoiceHttp.request(address, session.token, null);
        if (result.error == null && result.data != null) {
            String reply = result.data.isNull("reply") ? "" : result.data.optString("reply", "").trim();
            if (!reply.isEmpty()) {
                finish(session, STATE_REPLY, reply);
                return;
            }
            session.pollAttempts++;
            schedule(session, pollBackoff(session.pollAttempts));
            return;
        }
        if (result.code == 401 || result.code == 403) {
            finish(session, STATE_ERROR, result.error);
            return;
        }
        session.pollAttempts++;
        schedule(session, pollBackoff(session.pollAttempts));
    }

    private static long pollBackoff(int attempts) {
        if (attempts <= 12) return POLL_BASE_MS;
        attempts -= 11;
        long delay = POLL_BASE_MS << Math.min(Math.max(attempts - 1, 0), 4);
        return Math.min(delay, POLL_MAX_MS);
    }

    private static void schedule(Session session, long delayMs) {
        synchronized (session) {
            if (session.finished) return;
        }
        long remaining = session.deadlineAt - SystemClock.elapsedRealtime();
        if (remaining <= 0) {
            finish(session, STATE_TIMEOUT, "Пока без ответа");
            return;
        }
        session.future = EXEC.schedule(() -> runSession(session),
                Math.min(delayMs, remaining), TimeUnit.MILLISECONDS);
    }

    private static void finish(Session session, String state, String text) {
        if (Looper.myLooper() != Looper.getMainLooper()) {
            MAIN.post(() -> finish(session, state, text));
            return;
        }
        List<Listener> snapshot;
        synchronized (session) {
            if (session.finished) return;
            session.finished = true;
            session.finishedAt = SystemClock.elapsedRealtime();
            session.state = state;
            session.text = text == null ? "" : text;
            snapshot = new ArrayList<>(session.listeners);
            session.listeners.clear();
            for (Listener listener : snapshot) listener.update(state, session.text);
        }
        ScheduledFuture<?> future = session.future;
        if (future != null) future.cancel(false);
        Bubble.ready(session.id);
        if (STATE_TIMEOUT.equals(state)) Bubble.hide(session.id);
        if (snapshot.isEmpty() && session.appContext != null) {
            notifyResult(session.appContext, session);
        }
        session.eviction = EXEC.schedule(() -> evict(session),
                RESULT_TTL_MS, TimeUnit.MILLISECONDS);
        refreshOrStop();
    }

    private static void publish(Session session, String state, String text) {
        if (Looper.myLooper() != Looper.getMainLooper()) {
            MAIN.post(() -> publish(session, state, text));
            return;
        }
        synchronized (session) {
            if (session.finished) return;
            if (state.equals(session.state) && text.equals(session.text)) return;
            session.state = state;
            session.text = text;
            for (Listener listener : new ArrayList<>(session.listeners)) {
                postUpdate(listener, state, text);
            }
        }
        refreshOrStop();
    }

    private static void deliverCurrent(Session session, Listener listener) {
        synchronized (session) {
            if (!session.listeners.contains(listener)) session.listeners.add(listener);
            postUpdate(listener, session.state, session.text);
        }
    }

    private static void postUpdate(Listener listener, String state, String text) {
        String safeText = text == null ? "" : text;
        if (Looper.myLooper() == Looper.getMainLooper()) listener.update(state, safeText);
        else MAIN.post(() -> listener.update(state, safeText));
    }

    private static void deleteAudio(Session session) {
        File file;
        synchronized (session) {
            file = session.audio;
            session.audio = null;
        }
        if (file != null) {
            try { file.delete(); } catch (Exception ignored) {}
        }
    }

    // ------------------------------------------------------------------ misc

    private static void evict(Session session) {
        synchronized (session) {
            if (session.finished && SESSIONS.remove(session.id, session)) deleteAudio(session);
        }
    }

    private static void purgeExpired() {
        long now = SystemClock.elapsedRealtime();
        for (Session session : SESSIONS.values()) {
            if (session.finished && session.finishedAt > 0 && now - session.finishedAt > RESULT_TTL_MS) {
                evict(session);
            }
        }
    }

    private static void evictOverflowLocked() {
        while (SESSIONS.size() > MAX_SESSIONS) {
            Session oldest = null;
            for (Session session : SESSIONS.values()) {
                if (session.finished && (oldest == null || session.finishedAt < oldest.finishedAt)) {
                    oldest = session;
                }
            }
            if (oldest == null) return;
            evict(oldest);
        }
    }

    private static boolean hasActiveSession() {
        for (Session session : SESSIONS.values()) {
            if (!session.finished) return true;
        }
        return false;
    }

    private static void refreshOrStop() {
        ReplyService service = instance;
        if (service == null) return;
        try {
            if (hasActiveSession() || Recorder.isActive()) {
                service.startForegroundCompat(service.buildForeground());
            } else {
                service.stopForeground(true);
                service.stopSelf();
            }
        } catch (Exception ignored) {}
    }

    private static void startServiceQuietly(Context app, String session) {
        try {
            Intent intent = new Intent(app, ReplyService.class).putExtra(EXTRA_SESSION, session);
            app.startForegroundService(intent);
        } catch (Exception ignored) {
            // Background FGS start restrictions (API 31+) or a stopped state:
            // the in-process engine still runs the session to completion.
        }
    }

    private static void ensureChannel(Context context) {
        if (Build.VERSION.SDK_INT < 26) return;
        NotificationManager manager = (NotificationManager)
                context.getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager == null) return;
        manager.createNotificationChannel(new NotificationChannel(
                PROGRESS, "Ожидание ответа", NotificationManager.IMPORTANCE_LOW));
        manager.createNotificationChannel(new NotificationChannel(
                CHANNEL, "Ответы Slava Companion", NotificationManager.IMPORTANCE_HIGH));
    }

    private static void notifyResult(Context app, Session session) {
        try {
            ensureChannel(app);
            Intent intent = new Intent(ACTION_RESULT);
            intent.setClass(app, MainActivity.class);
            intent.putExtra(EXTRA_SESSION, session.id);
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
            int requestCode = session.id.hashCode() & 0x0fffffff;
            PendingIntent pending = PendingIntent.getActivity(app, requestCode, intent,
                    PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
            String title = STATE_REPLY.equals(session.state) ? "Ответ агента"
                    : STATE_TIMEOUT.equals(session.state) ? "Нет ответа" : "Ошибка отправки";
            String text = session.text != null && !session.text.isEmpty() ? session.text : title;
            Notification notification = new Notification.Builder(app, CHANNEL)
                    .setSmallIcon(R.drawable.ic_reply)
                    .setContentTitle(title)
                    .setContentText(text)
                    .setStyle(new Notification.BigTextStyle().bigText(text))
                    .setContentIntent(pending)
                    .setAutoCancel(true)
                    .build();
            NotificationManager manager = (NotificationManager)
                    app.getSystemService(Context.NOTIFICATION_SERVICE);
            if (manager != null) {
                if (STATE_REPLY.equals(session.state) && manager.areNotificationsEnabled())
                    rememberNotification(app, session);
                manager.notify(0x20000000 | (session.id.hashCode() & 0x0fffffff), notification);
            }
        } catch (Exception ignored) {}
    }

}
