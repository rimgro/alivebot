package dev.alive.voice;

import android.Manifest;
import android.content.*;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Bundle;
import android.os.Build;
import android.app.NotificationManager;
import android.provider.Settings;
import android.text.InputType;
import android.view.*;
import android.widget.*;
import org.json.*;
import java.util.HashSet;

public final class HomeActivity extends Companion {
    private LinearLayout list;
    private TextView sync;
    private boolean settings;
    private final HashSet<String> expanded = new HashSet<>();
    private String previous;
    private TextView alerts, floating;
    private static final String NOTIFY = "android.permission.POST_NOTIFICATIONS";

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        getWindow().getDecorView().setSystemUiVisibility(
                View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR);
        getWindow().setStatusBarColor(PAPER);
        getWindow().setNavigationBarColor(PAPER);
        if (configured()) dashboard();
        else preferences();
    }

    @Override protected void onResume() {
        super.onResume();
        if (!settings) {
            refresh();
            if (Build.VERSION.SDK_INT >= 33 && !prefs.getBoolean("askedAlerts", false)
                    && checkSelfPermission(NOTIFY) != PackageManager.PERMISSION_GRANTED) askAlerts();
        } else updateAccess();
    }

    @Override protected void onPause() {
        reset();
        super.onPause();
    }

    @Override public void onBackPressed() {
        if (settings && configured()) {
            dashboard();
            refresh();
        } else super.onBackPressed();
    }

    private LinearLayout page(boolean edit) {
        reset();
        settings = edit;
        LinearLayout root = box(false);
        root.setFitsSystemWindows(true);
        root.setBackgroundColor(PAPER);
        LinearLayout content = box(false);
        content.setPadding(dp(20),dp(20),dp(20),dp(20));
        ScrollView scroll = new ScrollView(this);
        scroll.addView(content);
        root.addView(scroll, new LinearLayout.LayoutParams(FILL, 0, 1));
        if (!edit) {
            LinearLayout bottom = box(false);
            bottom.setPadding(dp(20), dp(12), dp(20), dp(18));
            bottom.addView(action("Надиктовать", true, v -> {
                Intent intent = new Intent(this, MainActivity.class).setAction(Intent.ACTION_ASSIST);
                startActivity(intent);
            }), FILL, dp(54));
            root.addView(bottom);
        }
        setContentView(root);
        Motion.enter(content, dp(12));
        return content;
    }

    private void askAlerts() {
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(NOTIFY) != PackageManager.PERMISSION_GRANTED
                && (!prefs.getBoolean("askedAlerts", false) || shouldShowRequestPermissionRationale(NOTIFY))) {
            prefs.edit().putBoolean("askedAlerts", true).apply();
            requestPermissions(new String[]{NOTIFY}, 2);
        } else startActivity(new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                .putExtra(Settings.EXTRA_APP_PACKAGE, getPackageName()));
    }

    private void updateAccess() {
        alerts.setText(getSystemService(NotificationManager.class).areNotificationsEnabled()
                ? "Уведомления включены" : "Разрешить уведомления");
        floating.setText(Settings.canDrawOverlays(this) ? "Пчёлка включена" : "Разрешить поверх окон");
    }

    private void dashboard() {
        LinearLayout content = page(false);
        LinearLayout header = box(true);
        header.addView(text("Slava Companion", 18, INK, true), flex());
        header.addView(action("Настройки", false, v -> preferences()));
        content.addView(header);
        content.addView(text("Агенты", 32, INK, true), space(34));
        sync = text("Подключаюсь…", 14, MUTED, false);
        content.addView(sync, space(6));
        list = box(false);
        content.addView(list, space(16));
        previous = null;
    }

    private void refresh() {
        request("?agents=1", null, (data, error) -> {
            JSONArray agents = data == null ? null : data.optJSONArray("agents");
            if (agents == null) {
                sync.setText((error == null ? "Обновите сервер" : error)
                        + (previous == null ? "" : ". Данные устарели"));
                sync.setTextColor(0xffb44331);
            } else {
                sync.setText(agents.length() == 0 ? "Пока нет агентов"
                        : "Обновлено " + android.text.format.DateFormat.format("HH:mm", System.currentTimeMillis()));
                sync.setTextColor(GREEN);
                if (!agents.toString().equals(previous)) {
                    previous = agents.toString();
                    list.removeAllViews();
                    for (int i = 0; i < agents.length(); i++) {
                        JSONObject agent = agents.optJSONObject(i);
                        if (agent != null) agentRow(agent, i);
                    }
                }
            }
            ui.postDelayed(this::refresh, 8000);
        });
    }

    private void agentRow(JSONObject agent, int index) {
        String id = agent.optString("id");
        String status = agent.optString("status");
        boolean active = "running".equals(status) || "busy".equals(status) || "working".equals(status);
        switch (status) {
            case "busy": case "working": case "running": status = "В работе"; break;
            case "idle": case "waiting": status = "Ожидает"; break;
            case "offline": case "stopped": status = "Не в сети"; break;
            case "error": status = "Ошибка"; break;
            case "done": case "completed": status = "Готово"; break;
        }
        LinearLayout row = box(true);
        row.setPadding(0, dp(18), 0, dp(18));
        row.addView(new Bee(this, "main".equals(id) ? 0 : 1 + index%7, active || index == 0), dp(58), dp(58));
        LinearLayout body = box(false);
        body.setPadding(dp(14),0,0,0);
        LinearLayout heading = box(true);
        heading.addView(text(agent.optString("name", id), 17, INK, true), flex());
        TextView tag = text(status, 12, active ? GREEN : MUTED, true);
        tag.setPadding(dp(9), dp(4), dp(9), dp(4));
        tag.setBackground(shape(active ? 0xffe6f7f0 : SOFT, 12));
        heading.addView(tag);
        body.addView(heading);
        String activity = agent.isNull("activity") ? "" : agent.optString("activity");
        TextView detail = text(activity.isEmpty() ? id : activity, 14, MUTED, false);
        detail.setLineSpacing(dp(2), 1);
        detail.setMaxLines(expanded.contains(id) ? Integer.MAX_VALUE : 2);
        detail.setEllipsize(android.text.TextUtils.TruncateAt.END);
        body.addView(detail, space(6));
        row.addView(body, flex());
        row.setOnClickListener(v -> {
            if (expanded.add(id)) detail.setMaxLines(Integer.MAX_VALUE);
            else {
                expanded.remove(id);
                detail.setMaxLines(2);
            }
        });
        list.addView(row);
        View divider = new View(this);
        divider.setBackgroundColor(LINE);
        list.addView(divider, FILL, 1);
    }

    private EditText field(LinearLayout content, String label, String key, int variation) {
        content.addView(text(label, 14, MUTED, true), space(20));
        EditText v = new EditText(this);
        v.setTextSize(15);
        v.setSingleLine(true);
        v.setInputType(InputType.TYPE_CLASS_TEXT | variation);
        v.setBackground(shape(SOFT, 12));
        v.setPadding(dp(14), dp(15), dp(14), dp(15));
        v.setTextColor(INK);
        v.setText(prefs.getString(key, key.equals("url") ? "https://tungnetwork.ftp.sh:4338/voice" : ""));
        content.addView(v, space(7));
        return v;
    }

    private void preferences() {
        LinearLayout content = page(true);
        if (configured()) content.addView(action("‹  Агенты", false, v -> onBackPressed()), WRAP, WRAP);
        LinearLayout swarm = box(true);
        for (int i = 0; i < 8; i++) swarm.addView(new Bee(this, i, true),
                new LinearLayout.LayoutParams(0, dp(54), 1));
        content.addView(swarm, space(configured() ? 18 : 0));
        content.addView(text(configured() ? "Настройки" : "Slava Companion", 29, INK, true), space(22));
        EditText address = field(content, "Сервер", "url", InputType.TYPE_TEXT_VARIATION_URI);
        EditText token = field(content, "Токен доступа", "token", InputType.TYPE_TEXT_VARIATION_PASSWORD);
        TextView error = text("", 14, 0xffb44331, false);
        content.addView(action("Сохранить", true, v -> {
            String url = address.getText().toString().trim();
            String key = token.getText().toString().trim();
            if (!validUrl(url) || key.isEmpty()) {
                error.setText("Укажите HTTPS-адрес и токен");
                return;
            }
            prefs.edit().putString("url", url).putString("token", key).apply();
            dashboard();
            refresh();
        }), space(18));
        content.addView(error, space(6));
        content.addView(text("Диктовка", 21, INK, true), space(15));
        TextView explanation = text("Запись уйдёт после 5 секунд тишины. ↑ отправит сразу, × отменит.", 15, MUTED, false);
        explanation.setLineSpacing(dp(3), 1);
        content.addView(explanation, space(9));
        content.addView(text("Ответы в фоне", 21, INK, true), space(22));
        TextView help = text("Свайп в любую сторону свернёт окно в пчёлку, запись продолжится. Удержание пчёлки выбирает агента, тап открывает диалог.", 15, MUTED, false);
        help.setLineSpacing(dp(3), 1);
        content.addView(help, space(9));
        alerts = action("", false, v -> askAlerts());
        floating = action("", false, v -> {
            try { startActivity(new Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                    Uri.parse("package:" + getPackageName()))); }
            catch (ActivityNotFoundException e) { startActivity(new Intent(Settings.ACTION_SETTINGS)); }
        });
        updateAccess();
        content.addView(alerts, space(14));
        content.addView(floating, space(8));
        content.addView(text("Система", 21, INK, true), space(24));
        content.addView(action("Выбрать ассистентом", false, v -> {
            try { startActivity(new Intent(Settings.ACTION_MANAGE_DEFAULT_APPS_SETTINGS)); }
            catch (ActivityNotFoundException e) { startActivity(new Intent(Settings.ACTION_SETTINGS)); }
        }), space(16));
        content.addView(action("Доступ к микрофону", false, v -> {
            if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED
                    && !prefs.getBoolean("asked", false)) {
                prefs.edit().putBoolean("asked", true).apply();
                requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, 1);
            } else startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                    Uri.parse("package:" + getPackageName())));
        }), space(8));
    }
}
