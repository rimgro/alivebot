package dev.alive.voice;

import android.Manifest;
import android.app.AlertDialog;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.*;
import android.media.projection.MediaProjectionManager;
import android.net.Uri;
import android.os.*;
import android.provider.Settings;
import android.view.*;
import android.widget.*;
import org.json.JSONArray;
import org.json.JSONObject;
import java.io.File;
import java.io.IOException;
import java.util.*;

/** ACTION_ASSIST opens a new turn; a notification or floating bee restores an existing one. */
public final class MainActivity extends Companion {
    static final String RESULT = "dev.alive.voice.RESULT";
    private static final Map<String, List<Turn>> conversations = new LinkedHashMap<>();
    private static final class Turn {
        final String question, answer;
        Turn(String question, String answer) { this.question = question; this.answer = answer; }
    }

    private File audio;
    private File image;
    private static final int SCREEN = 21, CAMERA = 22;
    private boolean capturing;
    private LinearLayout attachments;
    private String session, state = "", transcript = "", answer = "";
    private String agentId = "", agentName = "Slava";
    private boolean visible, folding;
    private Bee bee;
    private FrameLayout backdrop, root;
    private LinearLayout history, controls;
    private ScrollView scroll;
    private TextView title, hint, close, sendNow;
    private Wave wave;
    private float downX, downY, dragX, dragY;
    private boolean dragging, eligible;
    private File previewImage;
    private final ReplyService.Listener listener = this::update;
    private final Recorder.Listener recordListener = this::onRecord;

    @Override protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        agentId = prefs.getString("agent", "");
        agentName = prefs.getString("agentName", "Slava");
        if (Build.VERSION.SDK_INT >= 30) getWindow().setDecorFitsSystemWindows(false);
        buildChat();
        if (saved != null && saved.containsKey("session")) restore(saved.getString("session"));
        else if (saved != null) finish();
        else launch(getIntent());
    }

    @Override protected void onSaveInstanceState(Bundle out) {
        super.onSaveInstanceState(out);
        if (session != null && !folding) out.putString("session", session);
    }

    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        if (folding || capturing || image != null) return;
        setIntent(intent);
        launch(intent);
    }

    private void launch(Intent intent) {
        if (RESULT.equals(intent.getAction())) {
            restore(intent.getStringExtra("session"));
            if (intent.getBooleanExtra("chooseAgent", false)) root.post(this::chooseAgent);
        } else if (Intent.ACTION_ASSIST.equals(intent.getAction())) begin(false);
        else finish();
    }

    private void buildChat() {
        backdrop = new FrameLayout(this);
        backdrop.setBackgroundColor(0x21000000);
        backdrop.setOnClickListener(v -> closeOverlay());
        if (Build.VERSION.SDK_INT >= 30) {
            backdrop.setOnApplyWindowInsetsListener((v, insets) -> {
                Insets bars = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
                v.setPadding(bars.left, bars.top, bars.right, bars.bottom);
                return insets;
            });
        }
        root = new FrameLayout(this) {
            @Override protected void onMeasure(int width, int height) {
                int px = Math.min(dp(475), MeasureSpec.getSize(width));
                super.onMeasure(MeasureSpec.makeMeasureSpec(px, MeasureSpec.EXACTLY), height);
            }
        };
        FrameLayout.LayoutParams panel = new FrameLayout.LayoutParams(FILL, WRAP, Gravity.BOTTOM | Gravity.CENTER_HORIZONTAL);
        panel.setMargins(dp(12), dp(8), dp(12), dp(21));
        backdrop.addView(root, panel);
        root.setClickable(true);
        root.setClipChildren(false);
        bee = new Bee(this, 0, true);
        bee.setBackground(null);
        bee.setContentDescription("Свернуть в пчёлку. Удержание открывает выбор агента");
        bee.setOnClickListener(v -> fold());
        bee.setOnLongClickListener(v -> { chooseAgent(); return true; });
        root.addView(bee, new FrameLayout.LayoutParams(dp(62), dp(62), Gravity.BOTTOM | Gravity.LEFT));

        LinearLayout cloud = new LinearLayout(this) {
            private final Paint fill = new Paint(Paint.ANTI_ALIAS_FLAG);
            private final Path tail = new Path();
            @Override protected void onDraw(Canvas c) {
                int h = getHeight();
                fill.setColor(PAPER);
                c.drawRoundRect(dp(13), 0, getWidth(), h, dp(24), dp(24), fill);
                tail.rewind();
                tail.moveTo(dp(15), h-dp(40));
                tail.quadTo(dp(14), h-dp(22), dp(1), h-dp(15));
                tail.quadTo(dp(12), h-dp(13), dp(28), h-dp(20));
                tail.close();
                c.drawPath(tail, fill);
            }
        };
        cloud.setWillNotDraw(false);
        cloud.setOrientation(LinearLayout.VERTICAL);
        cloud.setPadding(dp(27), dp(9), dp(12), dp(13));
        FrameLayout.LayoutParams body = new FrameLayout.LayoutParams(FILL, WRAP, Gravity.BOTTOM | Gravity.LEFT);
        body.leftMargin = dp(62);
        root.addView(cloud, body);
        View handle = new View(this);
        handle.setBackground(shape(0xffdedee2, 4));
        LinearLayout.LayoutParams grip = new LinearLayout.LayoutParams(dp(34), dp(4));
        grip.gravity = Gravity.CENTER_HORIZONTAL;
        cloud.addView(handle, grip);
        LinearLayout row = box(true);
        row.setBaselineAligned(false);
        LinearLayout labels = box(false);
        title = text("Slava", 17, INK, true);
        title.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        title.setOnLongClickListener(v -> { chooseAgent(); return true; });
        hint = text("", 13, MUTED, false);
        title.setMaxLines(1);
        hint.setMaxLines(2);
        title.setEllipsize(android.text.TextUtils.TruncateAt.END);
        hint.setEllipsize(android.text.TextUtils.TruncateAt.END);
        labels.addView(title);
        labels.addView(hint, space(3));
        row.addView(labels, flex());
        sendNow = action("↑", true, v -> send());
        sendNow.setContentDescription("Отправить сейчас");
        sendNow.setTextSize(22);
        sendNow.setBackground(shape(INK, 22));
        sendNow.setPadding(0,0,0,0);
        sendNow.setVisibility(View.GONE);
        row.addView(sendNow, dp(42), dp(42));
        close = action("×", false, v -> closeOverlay());
        close.setBackground(null);
        close.setTextSize(23);
        close.setTextColor(MUTED);
        close.setPadding(0,0,0,0);
        close.setContentDescription("Закрыть");
        row.addView(close, dp(42), dp(46));
        cloud.addView(row, space(4));
        scroll = new ScrollView(this) {
            @Override protected void onMeasure(int width, int height) {
                int cap = dp(getResources().getConfiguration().screenHeightDp * .38f);
                if (MeasureSpec.getMode(height) != MeasureSpec.UNSPECIFIED)
                    cap = Math.min(cap, MeasureSpec.getSize(height));
                super.onMeasure(width, MeasureSpec.makeMeasureSpec(cap, MeasureSpec.AT_MOST));
            }
        };
        history = box(false);
        scroll.addView(history);
        cloud.addView(scroll, new LinearLayout.LayoutParams(FILL, WRAP, 1));
        wave = new Wave();
        cloud.addView(wave, FILL, dp(32));
        attachments = box(true);
        attachments.addView(attachment("Скриншот", SCREEN), flex());
        attachments.addView(new View(this), dp(6), 1);
        attachments.addView(attachment("Камера", CAMERA), flex());
        cloud.addView(attachments, space(6));
        controls = box(false);
        cloud.addView(controls);
        setContentView(backdrop, new ViewGroup.LayoutParams(FILL, FILL));
        Motion.enter(root, dp(24));
    }

    private TextView attachment(String label, int kind) {
        TextView button = action(label, false, v -> capture(kind));
        button.setPadding(dp(4), 0, dp(4), 0);
        button.setSingleLine();
        button.setAutoSizeTextTypeUniformWithConfiguration(10, 15, 1, android.util.TypedValue.COMPLEX_UNIT_SP);
        return button;
    }

    private void detach() {
        if (session != null) {
            ReplyService.unwatch(session, listener);
            Recorder.unwatch(recordListener);
        }
    }

    private void select(String id) {
        detach();
        reset();
        discard();
        previewImage = null;
        session = id;
        state = transcript = answer = "";
        bee.happy = false;
        controls.removeAllViews();
        renderHistory();
    }

    private void newTurn(boolean followUp) {
        List<Turn> past = new ArrayList<>();
        if (followUp) {
            past.addAll(conversations.getOrDefault(session, Collections.emptyList()));
            if (!answer.isEmpty()) past.add(new Turn(transcript, answer));
            if (past.size() > 6) past.remove(0);
        }
        select(UUID.randomUUID().toString());
        if (conversations.size() >= 16) conversations.remove(conversations.keySet().iterator().next());
        conversations.put(session, past);
        renderHistory();
    }

    private void begin(boolean followUp) {
        if (!configured()) {
            startActivity(new Intent(this, HomeActivity.class));
            finish();
            return;
        }
        if (Recorder.isActive()) Recorder.cancel(null);
        newTurn(followUp);
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            status("Нужен микрофон", "Разрешите запись");
            requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, 1);
        } else record();
    }

    private void restore(String id) {
        if (id == null || id.isEmpty()) { finish(); return; }
        select(id);
        File bubbleDraft = Bubble.take(id);
        if (Recorder.activeFor(id)) {
            if (bubbleDraft != null) bubbleDraft.delete();
            enterRecording();
            return;
        }
        audio = bubbleDraft;
        String[] cached = ReplyService.openNotification(this, id);
        if (audio != null) {
            state = "draft";
            status("Черновик", "Запись не отправлена");
            attachments.setVisibility(View.VISIBLE);
            button("Отправить", v -> send());
        } else if (cached != null) {
            transcript = cached[0];
            display("reply", cached[1]);
        } else {
            state = "restore";
            status(agentName, "Открываю диалог…");
            if (visible) restoreFromServer(id);
        }
    }

    private void restoreFromServer(String id) {
        request("?history=1&session=" + Uri.encode(id), null, (data, error) -> {
            if (!id.equals(session) || !"restore".equals(state) || !visible) return;
            JSONArray messages = data == null ? null : data.optJSONArray("messages");
            if (messages != null && messages.length() > 0) {
                List<Turn> past = new ArrayList<>();
                for (int i = 0; i < messages.length(); i++) {
                    JSONObject item = messages.optJSONObject(i);
                    if (item == null) continue;
                    String question = item.optString("transcript", "");
                    String reply = item.isNull("reply") ? "" : item.optString("reply", "");
                    if (i < messages.length() - 1) {
                        if (!question.isEmpty()) past.add(new Turn(question, reply));
                    } else {
                        conversations.put(id, past);
                        transcript = question;
                        if (!reply.isEmpty()) {
                            answer = reply;
                            display("reply", reply);
                            return;
                        }
                        status("Жду ответа…", "Ответа пока нет");
                        attachments.setVisibility(View.VISIBLE);
                        button("Проверить ещё раз", v -> {
                            state = "restore";
                            restoreFromServer(id);
                        });
                        renderHistory();
                        return;
                    }
                }
            }
            ReplyService.watch(id, listener);
        });
    }

    private void enterRecording() {
        state = "record";
        root.setKeepScreenOn(true);
        title.setText("Слушаю");
        close.setContentDescription("Отменить запись");
        attachments.setVisibility(View.VISIBLE);
        if (wave.getVisibility() != View.VISIBLE) {
            wave.clear();
            wave.setVisibility(View.VISIBLE);
            Motion.enter(wave, dp(6));
        }
        ReplyService.follow(session, listener);
        Recorder.watch(recordListener);
        renderRecord(Recorder.snapshot());
    }

    @Override public void onRequestPermissionsResult(int code, String[] permissions, int[] results) {
        if (code == CAMERA) {
            if (results.length > 0 && results[0] == PackageManager.PERMISSION_GRANTED) openCapture(CAMERA);
            else captured(null, "Камера недоступна");
            return;
        }
        if (results.length > 0 && results[0] == PackageManager.PERMISSION_GRANTED) record();
        else {
            state = "draft";
            status("Микрофон выключен", "Разрешите доступ в настройках");
            attachments.setVisibility(View.VISIBLE);
            button("Настройки", v -> startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                    Uri.parse("package:" + getPackageName()))));
        }
    }

    private void capture(int kind) {
        if (capturing || folding) return;
        if (!Recorder.activeFor(session) && ("reply".equals(state) || "waiting".equals(state)
                || "timeout".equals(state) || "error".equals(state) || "restore".equals(state))) newTurn(true);
        capturing = true;
        if (!Recorder.activeFor(session)) {
            state = "capture";
            status("Снимок", "Подготовка…");
        } else {
            Recorder.hold(true);
        }
        if (kind == CAMERA && checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED)
            requestPermissions(new String[]{Manifest.permission.CAMERA}, CAMERA);
        else openCapture(kind);
    }

    private void conceal(boolean hide) {
        Bubble.conceal(hide);
        backdrop.setVisibility(hide ? View.INVISIBLE : View.VISIBLE);
        WindowManager.LayoutParams p = getWindow().getAttributes();
        p.alpha = hide ? 0 : 1;
        getWindow().setAttributes(p);
    }

    private Intent screenConsent() {
        MediaProjectionManager manager = getSystemService(MediaProjectionManager.class);
        // API 34+ defaults to an app picker. Keep builds with the API 31 jar working.
        if (Build.VERSION.SDK_INT >= 34) {
            try {
                Class<?> config = Class.forName("android.media.projection.MediaProjectionConfig");
                Object full = config.getMethod("createConfigForDefaultDisplay").invoke(null);
                return (Intent) MediaProjectionManager.class.getMethod("createScreenCaptureIntent", config)
                        .invoke(manager, full);
            } catch (ReflectiveOperationException ignored) {}
        }
        return manager.createScreenCaptureIntent();
    }

    private void openCapture(int kind) {
        try {
            if (kind == SCREEN) conceal(true);
            Intent intent = kind == SCREEN ? screenConsent() : new Intent(this, RearCamera.class);
            startActivityForResult(intent, kind);
        } catch (RuntimeException e) { captured(null, "Захват недоступен"); }
    }

    @Override protected void onActivityResult(int code, int result, Intent data) {
        super.onActivityResult(code, result, data);
        if (!capturing) return;
        if (result != RESULT_OK || data == null) { captured(null, "Съёмка отменена"); return; }
        if (code == CAMERA) {
            captured(new File(data.getStringExtra("file")), "");
            return;
        }
        ResultReceiver receiver = new ResultReceiver(ui) {
            @Override protected void onReceiveResult(int result, Bundle extras) {
                File file = result == RESULT_OK ? new File(extras.getString("file")) : null;
                if (isDestroyed() || isFinishing()) {
                    if (file != null) file.delete();
                } else captured(file, "Не удалось снять экран");
            }
        };
        try {
            startForegroundService(new Intent(this, ScreenShot.class)
                    .putExtra("grant", data).putExtra("receiver", receiver));
        } catch (RuntimeException e) { captured(null, "Захват недоступен"); }
    }

    private void captured(File file, String error) {
        conceal(false);
        capturing = false;
        if (file != null) {
            if (image != null) {
                Recorder.detachImage(image);
                image.delete();
            }
            image = file;
            if (Recorder.activeFor(session)) Recorder.attachImage(file);
        }
        if (Recorder.activeFor(session)) {
            state = "record";
            Recorder.hold(false);
            if (file == null && error != null && !error.isEmpty())
                Toast.makeText(this, error, Toast.LENGTH_SHORT).show();
            renderRecord(Recorder.snapshot());
            return;
        }
        previewImage = null;
        state = "draft";
        status(image == null ? (error == null || error.isEmpty() ? "Снимок не готов" : error)
                : "Снимок готов", audio != null ? "С голосовой записью" : "Без записи");
        attachments.setVisibility(View.VISIBLE);
        if (image != null) showImagePreview();
        if (image != null || audio != null) button("Отправить", v -> send());
        else button("Новая диктовка", v -> begin(true));
    }

    private void showImagePreview() {
        if (image == null) return;
        ImageView preview = new ImageView(this);
        BitmapFactory.Options options = new BitmapFactory.Options();
        options.inSampleSize = 4;
        preview.setImageBitmap(BitmapFactory.decodeFile(image.getPath(), options));
        preview.setContentDescription("Убрать снимок");
        preview.setOnClickListener(v -> removeImage());
        controls.addView(preview, FILL, Math.min(dp(116), getResources().getDisplayMetrics().heightPixels / 6));
        previewImage = image;
    }

    private void syncPreview() {
        if (previewImage == image) return;
        controls.removeAllViews();
        previewImage = null;
        if (image != null) showImagePreview();
    }

    private void removeImage() {
        File old = image;
        image = null;
        previewImage = null;
        if (old != null) {
            Recorder.detachImage(old);
            old.delete();
        }
        if (Recorder.activeFor(session)) {
            controls.removeAllViews();
            renderRecord(Recorder.snapshot());
        } else if (audio != null) {
            state = "draft";
            status("Снимок убран", "С голосовой записью");
            attachments.setVisibility(View.VISIBLE);
            button("Отправить", v -> send());
        } else {
            state = "draft";
            status("Снимок убран", "Прикрепите другой или начните диктовку");
            attachments.setVisibility(View.VISIBLE);
            button("Новая диктовка", v -> begin(true));
        }
    }

    private void record() {
        if (!Recorder.start(this, session, agentId)) {
            state = "draft";
            status("Нет записи", "Попробуйте ещё раз");
            attachments.setVisibility(View.VISIBLE);
            button("Ещё раз", v -> begin(true));
            return;
        }
        state = "record";
        root.setKeepScreenOn(true);
        title.setText("Слушаю");
        close.setContentDescription("Отменить запись");
        attachments.setVisibility(View.VISIBLE);
        wave.clear();
        wave.setVisibility(View.VISIBLE);
        Motion.enter(wave, dp(6));
        ReplyService.follow(session, listener);
        Recorder.watch(recordListener);
    }

    private void onRecord(Recorder.State snapshot) {
        if (!visible || isFinishing() || folding || session == null || !session.equals(snapshot.session)) return;
        if (!snapshot.active) {
            root.setKeepScreenOn(false);
            if (snapshot.error != null) {
                state = "draft";
                status("Запись прервана", snapshot.error);
                attachments.setVisibility(View.VISIBLE);
                button("Ещё раз", v -> begin(true));
                return;
            }
            if (snapshot.discarded) {
                image = Recorder.takeImage();
                previewImage = null;
                state = "draft";
                status("Не расслышал", image != null ? "Снимок сохранён" : "Запись удалена");
                attachments.setVisibility(View.VISIBLE);
                if (image != null) {
                    showImagePreview();
                    button("Отправить", v -> send());
                } else {
                    button("Ещё раз", v -> begin(true));
                }
            }
            return;
        }
        renderRecord(snapshot);
    }

    private void renderRecord(Recorder.State snapshot) {
        state = "record";
        root.setKeepScreenOn(true);
        title.setText("Слушаю");
        close.setContentDescription("Отменить запись");
        attachments.setVisibility(View.VISIBLE);
        wave.setVisibility(View.VISIBLE);
        if (snapshot.heard && sendNow.getVisibility() != View.VISIBLE) {
            sendNow.setVisibility(View.VISIBLE);
            Motion.enter(sendNow, dp(5));
        } else if (!snapshot.heard && sendNow.getVisibility() == View.VISIBLE) {
            sendNow.setVisibility(View.GONE);
        }
        bee.level = snapshot.level;
        wave.push(snapshot.level);
        int left = snapshot.countdown;
        String label = left > 0 ? "Отправка через " + left + " с"
                : String.format(Locale.ROOT, "%d:%02d, пауза 5 с", snapshot.elapsed / 60000, snapshot.elapsed / 1000 % 60);
        if (!label.contentEquals(hint.getText())) hint.setText(label);
        syncPreview();
    }

    private void status(String heading, String detail) {
        root.setKeepScreenOn(false);
        attachments.setVisibility(View.GONE);
        wave.setVisibility(View.GONE);
        sendNow.setVisibility(View.GONE);
        controls.removeAllViews();
        previewImage = null;
        title.setText(heading);
        hint.setText(detail);
        Motion.enter(hint, dp(4));
        bee.level = 0;
        close.setContentDescription("Закрыть");
    }

    private void button(String label, View.OnClickListener click) {
        TextView b = action(label, true, click);
        controls.addView(b, space(9));
        Motion.enter(b, dp(6));
    }

    private void send() {
        if (capturing || folding || isFinishing()) return;
        if (Recorder.activeFor(session)) {
            if (image != null) Recorder.attachImage(image);
            image = null;
            previewImage = null;
            Recorder.sendNow();
            return;
        }
        if (audio == null && image == null) return;
        try {
            state = "upload";
            status("Отправляю…", "Свайп сворачивает окно");
            File payload = audio;
            if (image != null) {
                payload = VoiceHttp.pack(image, audio);
                if (audio != null) audio.delete();
                image.delete();
                audio = null;
                image = null;
            }
            ReplyService.send(this, session, payload, agentId);
            audio = null;
            if (visible) ReplyService.watch(session, listener);
        } catch (RuntimeException | IOException unavailable) {
            status("Не удалось отправить", "Попробуйте ещё раз");
            button("Повторить", v -> send());
        }
    }

    private void update(String next, String text) {
        if (!visible || isFinishing() || folding || next.equals(state)) return;
        display(next, text);
    }

    private void display(String next, String text) {
        state = next;
        if (transcript.isEmpty()) transcript = ReplyService.transcript(session);
        switch (next) {
            case "sending":
                audio = null; image = null; previewImage = null;
                status("Отправляю…", "Свайп сворачивает окно");
                break;
            case "waiting":
                audio = null; image = null; previewImage = null;
                status("Жду ответа…", "Свайп сворачивает окно");
                break;
            case "reply":
                audio = null; image = null; previewImage = null;
                bee.happy = true;
                bee.invalidate();
                answer = text;
                status(agentName, "Ответ агента");
                attachments.setVisibility(View.VISIBLE);
                button("Ответить голосом", v -> begin(true));
                break;
            case "error":
                audio = null; image = null; previewImage = null;
                if ("Сессия не найдена".equals(text)) {
                    status("Диалог завершён", "История недоступна");
                    button("Новая диктовка", v -> begin(false));
                } else {
                    status("Сбой отправки", text);
                    button("Повторить", v -> retry());
                }
                break;
            case "timeout":
                audio = null; image = null; previewImage = null;
                status("Пока без ответа", "Запись доставлена");
                button("Проверить ещё раз", v -> retry());
                break;
        }
        renderHistory();
    }

    private void retry() {
        if (ReplyService.retry(this, session)) ReplyService.watch(session, listener);
        else {
            status("Диалог завершён", "Запись недоступна");
            button("Новая диктовка", v -> begin(false));
        }
    }

    private void chooseAgent() {
        request("?agents=1", null, (data, error) -> {
            JSONArray agents = data == null ? null : data.optJSONArray("agents");
            if (agents == null || agents.length() == 0) {
                Toast.makeText(this, error != null ? error : "Нет доступных агентов", Toast.LENGTH_SHORT).show();
                return;
            }
            int count = agents.length();
            String[] ids = new String[count];
            String[] names = new String[count];
            int checked = 0;
            for (int i = 0; i < count; i++) {
                JSONObject agent = agents.optJSONObject(i);
                if (agent == null) continue;
                ids[i] = agent.optString("id", "");
                names[i] = agent.optString("name", ids[i]);
                if (!agentId.isEmpty() && agentId.equals(ids[i])) checked = i;
            }
            AlertDialog dialog = new AlertDialog.Builder(this)
                    .setTitle("Кому отправить")
                    .setSingleChoiceItems(names, checked, null)
                    .setNegativeButton("Отмена", null)
                    .create();
            dialog.setOnShowListener(ignored -> {
                dialog.getListView().setOnItemClickListener((parent, view, which, id) -> {
                    agentId = ids[which] == null ? "" : ids[which];
                    agentName = names[which] == null || names[which].isEmpty() ? "Slava" : names[which];
                    prefs.edit().putString("agent", agentId).putString("agentName", agentName).apply();
                    Recorder.setAgent(agentId);
                    Toast.makeText(this, "Агент: " + agentName, Toast.LENGTH_SHORT).show();
                    dialog.dismiss();
                });
            });
            dialog.show();
        });
    }

    private void message(String value, boolean mine) {
        if (value.isEmpty()) return;
        TextView line = text(value, mine ? 14 : 16, INK, false);
        line.setLineSpacing(dp(2), 1);
        line.setTextIsSelectable(true);
        line.setMaxWidth(dp(mine ? 260 : 335));
        if (mine) {
            line.setBackground(shape(SOFT, 16));
            line.setPadding(dp(12), dp(9), dp(12), dp(9));
        } else line.setPadding(dp(2), dp(1), dp(7), dp(4));
        LinearLayout.LayoutParams p = new LinearLayout.LayoutParams(WRAP, WRAP);
        p.gravity = mine ? Gravity.END : Gravity.START;
        p.topMargin = dp(8);
        history.addView(line, p);
    }

    private void renderHistory() {
        history.removeAllViews();
        for (Turn turn : conversations.getOrDefault(session, Collections.emptyList())) {
            message(turn.question, true);
            message(turn.answer, false);
        }
        message(transcript, true);
        message(answer, false);
        int count = history.getChildCount();
        if (count == 0) return;
        View last = history.getChildAt(count-1);
        Motion.enter(last, dp(8));
        scroll.post(() -> scroll.scrollTo(0, last.getTop()));
    }

    private void fold() {
        if (folding || session == null || isFinishing()) return;
        if (capturing) { rebound(); return; }
        boolean recording = Recorder.activeFor(session);
        if (!recording && "draft".equals(state) && audio == null && image == null) { rebound(); return; }
        if (!Settings.canDrawOverlays(this)) {
            Toast.makeText(this, "Включите «Поверх окон» в настройках Slava Companion", Toast.LENGTH_LONG).show();
            if (!recording && audio == null && image == null) finish();
            else rebound();
            return;
        }
        File draft = null;
        if (recording) {
            if (image != null) {
                Recorder.attachImage(image);
                image = null;
                previewImage = null;
            }
            audio = null;
        } else if (audio != null || image != null) {
            try {
                if (image != null) {
                    File packed = VoiceHttp.pack(image, audio);
                    if (audio != null) audio.delete();
                    image.delete();
                    audio = packed;
                    image = null;
                }
                draft = audio;
                audio = null;
            } catch (IOException packFailed) {
                rebound();
                Toast.makeText(this, "Не удалось сохранить черновик", Toast.LENGTH_SHORT).show();
                return;
            }
        }
        if (!Bubble.show(this, session, draft, !answer.isEmpty())) {
            if (draft != null) audio = draft;
            rebound();
            Toast.makeText(this, "Не удалось показать пчёлку", Toast.LENGTH_SHORT).show();
            return;
        }
        folding = true;
        detach();
        float outX = Math.abs(dragX) > 1 ? dragX : 0;
        float outY = Math.abs(dragY) > 1 ? dragY : dp(60);
        root.animate().alpha(0)
                .translationX(root.getTranslationX() + outX * .8f)
                .translationY(root.getTranslationY() + outY * .8f)
                .scaleX(.88f).scaleY(.88f)
                .setDuration(210).setInterpolator(Motion.EASE).withEndAction(this::finish).start();
    }

    private void rebound() {
        root.animate().translationX(0).translationY(0).alpha(1)
                .setDuration(260).setInterpolator(Motion.EASE).start();
    }

    private void closeOverlay() {
        if (Recorder.activeFor(session)) Recorder.cancel(session);
        discard();
        finish();
    }

    @Override public boolean dispatchTouchEvent(MotionEvent e) {
        if (folding || capturing) return true;
        float dx = e.getRawX() - downX;
        float dy = e.getRawY() - downY;
        float distance = (float)Math.hypot(dx, dy);
        switch (e.getActionMasked()) {
            case MotionEvent.ACTION_DOWN:
                downX = e.getRawX();
                downY = e.getRawY();
                dragX = dragY = 0;
                dragging = false;
                Rect bounds = new Rect();
                root.getGlobalVisibleRect(bounds);
                eligible = bounds.contains((int) downX, (int) downY)
                        && (!scroll.canScrollVertically(-1) || downY < bounds.top + dp(68));
                break;
            case MotionEvent.ACTION_MOVE:
                boolean allowed = eligible || Math.abs(dx) > Math.abs(dy) * 1.2f;
                if (allowed && !dragging && distance > dp(10)) {
                    dragging = true;
                    root.animate().cancel();
                    MotionEvent cancel = MotionEvent.obtain(e);
                    cancel.setAction(MotionEvent.ACTION_CANCEL);
                    super.dispatchTouchEvent(cancel);
                    cancel.recycle();
                }
                if (dragging) {
                    dragX = dx;
                    dragY = dy;
                    root.setTranslationX(dx * .65f);
                    root.setTranslationY(dy * .65f);
                    root.setAlpha(1 - Math.min(.45f, distance / dp(240)));
                    return true;
                }
                break;
            case MotionEvent.ACTION_CANCEL:
            case MotionEvent.ACTION_UP:
                if (dragging) {
                    dragging = false;
                    dragX = dx;
                    dragY = dy;
                    if (e.getActionMasked() == MotionEvent.ACTION_UP && distance > dp(44)) fold();
                    else rebound();
                    return true;
                }
                break;
        }
        return super.dispatchTouchEvent(e);
    }

    private void discard() {
        if (image != null) image.delete();
        image = null;
        if (audio != null) audio.delete();
        audio = null;
        previewImage = null;
    }

    @Override protected void onResume() {
        super.onResume();
        visible = true;
        if (session == null || folding) return;
        if (Recorder.activeFor(session)) {
            enterRecording();
        } else if ("restore".equals(state)) {
            restoreFromServer(session);
        } else if (audio == null && !capturing && !"draft".equals(state)
                && !state.isEmpty() && !"reply".equals(state)) {
            ReplyService.watch(session, listener);
        }
    }

    @Override protected void onPause() {
        visible = false;
        detach();
        root.setKeepScreenOn(false);
        super.onPause();
    }

    @Override public void onBackPressed() {
        if (!folding) closeOverlay();
    }

    @Override protected void onDestroy() {
        if (capturing) Bubble.conceal(false);
        detach();
        if (Recorder.activeFor(session)) {
            audio = null;
            image = null;
            previewImage = null;
        } else {
            discard();
        }
        super.onDestroy();
    }

    private final class Wave extends View {
        final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
        final float[] samples = new float[33];
        long changed;
        Wave() { super(MainActivity.this); }
        void clear() { Arrays.fill(samples, 0); }
        void push(float sample) {
            System.arraycopy(samples, 1, samples, 0, samples.length - 1);
            samples[samples.length - 1] = sample;
            changed = SystemClock.uptimeMillis();
            invalidate();
        }
        @Override protected void onDraw(Canvas c) {
            float t = Math.min(1, (SystemClock.uptimeMillis()-changed)/80f);
            float step = (getWidth()-dp(12)) / (samples.length - 2f);
            float mid = getHeight()/2f;
            for (int i = 0; i < samples.length-1; i++) {
                float a = samples[i] + t*(samples[i+1]-samples[i]);
                float x = dp(6) + i*step, h = dp(1.5f) + dp(11)*a;
                paint.setColor(INK);
                paint.setAlpha(Math.min(255, 54 + (int)(345*a)));
                c.drawRoundRect(x-dp(1.5f), mid-h, x+dp(1.5f), mid+h, dp(2), dp(2), paint);
            }
            if (t < 1) postInvalidateOnAnimation();
        }
    }
}
