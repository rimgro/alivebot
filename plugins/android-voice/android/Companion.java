package dev.alive.voice;

import android.app.Activity;
import android.content.SharedPreferences;
import android.content.res.ColorStateList;
import android.graphics.Typeface;
import android.graphics.drawable.*;
import android.os.*;
import android.view.*;
import android.widget.*;
import org.json.JSONObject;
import java.io.*;
import java.net.*;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

abstract class Companion extends Activity {
    static final int PAPER = 0xffffffff, INK = 0xff202024, MUTED = 0xff696970,
            SOFT = 0xfff4f4f6, LINE = 0xffe4e4e7, GREEN = 0xff127652;
    static final int FILL = -1, WRAP = -2;
    final Handler ui = new Handler(Looper.getMainLooper());
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    SharedPreferences prefs;
    int generation;

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        prefs = getSharedPreferences("voice_settings", MODE_PRIVATE);
    }

    void reset() {
        generation++;
        ui.removeCallbacksAndMessages(null);
    }

    @Override protected void onDestroy() {
        reset();
        worker.shutdown();
        super.onDestroy();
    }

    boolean configured() {
        return validUrl(prefs.getString("url", "")) && !prefs.getString("token", "").isEmpty();
    }

    boolean validUrl(String address) {
        return VoiceHttp.validUrl(address);
    }

    interface Result { void accept(JSONObject data, String error); }

    void request(String query, File audio, Result callback) {
        int current = generation;
        String address = prefs.getString("url", "") + query;
        String token = prefs.getString("token", "");
        worker.execute(() -> {
            VoiceHttp.Result result = VoiceHttp.request(address, token, audio);
            deliver(current, callback, result.data, result.error);
            if (audio != null) ui.post(() -> {
                if (current != generation || isFinishing()) audio.delete();
            });
        });
    }

    private void deliver(int current, Result callback, JSONObject data, String error) {
        ui.post(() -> {
            if (current == generation && !isFinishing()) callback.accept(data, error);
        });
    }

    int dp(float v) { return Math.round(v * getResources().getDisplayMetrics().density); }
    LinearLayout.LayoutParams space(int top) {
        LinearLayout.LayoutParams p = new LinearLayout.LayoutParams(FILL, WRAP);
        p.topMargin = dp(top);
        return p;
    }
    LinearLayout.LayoutParams flex() { return new LinearLayout.LayoutParams(0, WRAP, 1); }
    LinearLayout box(boolean row) {
        LinearLayout v = new LinearLayout(this);
        v.setOrientation(row ? LinearLayout.HORIZONTAL : LinearLayout.VERTICAL);
        if (row) v.setGravity(Gravity.CENTER_VERTICAL);
        return v;
    }
    GradientDrawable shape(int color, int radius) {
        GradientDrawable bg = new GradientDrawable();
        bg.setColor(color);
        bg.setCornerRadius(dp(radius));
        return bg;
    }
    TextView text(String value, int size, int color, boolean medium) {
        TextView v = new TextView(this);
        v.setText(value);
        v.setTextSize(size);
        v.setTextColor(color);
        v.setIncludeFontPadding(false);
        if (medium) v.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        if (size >= 20) v.setLetterSpacing(-.035f);
        return v;
    }
    TextView action(String label, boolean primary, View.OnClickListener listener) {
        TextView b = text(label, 15, primary ? PAPER : INK, true);
        b.setGravity(Gravity.CENTER);
        b.setMinHeight(dp(48));
        b.setPadding(dp(13), dp(8), dp(13), dp(8));
        b.setBackground(new RippleDrawable(ColorStateList.valueOf(0x33777777),
                shape(primary ? INK : SOFT, 13), null));
        b.setOnClickListener(listener);
        b.setFocusable(true);
        return b;
    }
}
