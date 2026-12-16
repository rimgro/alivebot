package dev.alive.voice;

import android.animation.ValueAnimator;
import android.content.Context;
import android.content.Intent;
import android.content.res.Configuration;
import android.graphics.*;
import android.os.*;
import android.provider.Settings;
import android.view.*;
import android.view.animation.DecelerateInterpolator;
import android.widget.FrameLayout;
import java.io.File;

/** One non-focusable, draggable window. Recording continues in Recorder/ReplyService. */
final class Bubble extends FrameLayout {
    private static Bubble current;

    static void conceal(boolean hidden) {
        if (current != null) current.setVisibility(hidden ? INVISIBLE : VISIBLE);
    }
    private final String session;
    private File draft;
    private final WindowManager wm;
    private final WindowManager.LayoutParams params;
    private final Bee bee;
    private final int size;
    private float downX, downY;
    private int x, y;
    private boolean dragged;
    private ValueAnimator snap;
    private final Runnable expire = () -> { if (this == current) remove(); };

    static boolean show(Context context, String session, File draft, boolean answered) {
        if (!Settings.canDrawOverlays(context)) return false;
        Bubble next = new Bubble(context.getApplicationContext(), session, draft);
        try { next.wm.addView(next, next.params); }
        catch (RuntimeException denied) { return false; }
        if (current != null) current.remove();
        current = next;
        next.bee.happy = answered;
        next.setScaleX(.55f);
        next.setScaleY(.55f);
        next.setAlpha(0);
        next.animate().scaleX(1).scaleY(1).alpha(1).setDuration(320)
                .setInterpolator(new android.view.animation.OvershootInterpolator(.9f)).start();
        next.postDelayed(next.expire, 600000);
        return true;
    }

    static void ready(String id) {
        if (current == null || !current.session.equals(id)) return;
        Bubble b = current;
        b.bee.happy = true;
        b.setContentDescription("Открыть ответ Slava");
        b.invalidate();
        b.animate().scaleX(1.12f).scaleY(1.12f).setDuration(170)
                .withEndAction(() -> b.animate().scaleX(1).scaleY(1).setDuration(260).start()).start();
    }

    static File take(String id) {
        if (current == null || !current.session.equals(id)) return null;
        File file = current.draft;
        current.draft = null;
        current.remove();
        return file;
    }

    static void hide(String id) {
        if (current != null && current.session.equals(id)) current.remove();
    }

    private void remove() {
        current = null;
        removeCallbacks(expire);
        if (snap != null) snap.cancel();
        if (draft != null) draft.delete();
        try { wm.removeView(this); } catch (IllegalArgumentException ignored) {}
    }

    private Bubble(Context context, String id, File file) {
        super(context);
        session = id;
        draft = file;
        wm = context.getSystemService(WindowManager.class);
        size = dp(70);
        params = new WindowManager.LayoutParams(size, size, WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
                WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE | WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL,
                PixelFormat.TRANSLUCENT);
        params.gravity = Gravity.TOP | Gravity.LEFT;
        params.x = right();
        params.y = bottom() * 2 / 3;
        bee = new Bee(context, 0, true);
        bee.setBackground(null);
        addView(bee, new FrameLayout.LayoutParams(dp(56), dp(56), Gravity.CENTER));
        setContentDescription(file != null ? "Открыть черновик"
                : Recorder.activeFor(id) ? "Открыть диктовку" : "Открыть Slava");
        setOnClickListener(v -> {
            Intent open = new Intent(context, MainActivity.class).setAction(MainActivity.RESULT)
                    .putExtra("session", session).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            context.startActivity(open);
        });
        setOnLongClickListener(v -> {
            Intent choose = new Intent(context, MainActivity.class).setAction(MainActivity.RESULT)
                    .putExtra("session", session).putExtra("chooseAgent", true)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            try { context.startActivity(choose); } catch (RuntimeException ignored) {}
            return true;
        });
    }

    private int dp(int n) { return Math.round(n * getResources().getDisplayMetrics().density); }
    private int right() { return Math.max(0, getResources().getDisplayMetrics().widthPixels - size); }
    private int bottom() { return Math.max(0, getResources().getDisplayMetrics().heightPixels - size - dp(64)); }

    private void move(int left, int top) {
        if (current != this) return;
        params.x = Math.min(right(), Math.max(0, left));
        params.y = Math.min(bottom(), Math.max(0, top));
        try { wm.updateViewLayout(this, params); } catch (IllegalArgumentException e) { remove(); }
    }

    @Override protected void onConfigurationChanged(Configuration config) {
        super.onConfigurationChanged(config);
        move(params.x == 0 ? 0 : right(), params.y);
    }

    @Override public boolean onTouchEvent(MotionEvent event) {
        float dx = event.getRawX() - downX, dy = event.getRawY() - downY;
        switch (event.getActionMasked()) {
            case MotionEvent.ACTION_DOWN:
                if (snap != null) snap.cancel();
                downX = event.getRawX(); downY = event.getRawY();
                x = params.x; y = params.y;
                dragged = false;
                break;
            case MotionEvent.ACTION_MOVE:
                if (!dragged && Math.hypot(dx, dy) > ViewConfiguration.get(getContext()).getScaledTouchSlop()) {
                    dragged = true;
                    cancelLongPress();
                    setPressed(false);
                }
                if (dragged) move(x + Math.round(dx), y + Math.round(dy));
                break;
            case MotionEvent.ACTION_UP:
            case MotionEvent.ACTION_CANCEL:
                if (dragged) {
                    snap = ValueAnimator.ofInt(params.x, params.x < right()/2 ? 0 : right());
                    snap.setInterpolator(new DecelerateInterpolator(2));
                    snap.setDuration(270);
                    snap.addUpdateListener(a -> move((int)a.getAnimatedValue(), params.y));
                    snap.start();
                }
                break;
        }
        return dragged || super.onTouchEvent(event);
    }
}
