package dev.alive.voice;

import android.view.View;
import android.view.animation.PathInterpolator;

final class Motion {
    static final PathInterpolator EASE = new PathInterpolator(.2f, .8f, .2f, 1);

    static void enter(View view, float offset) {
        view.setTranslationY(offset);
        view.setAlpha(0);
        view.animate().translationY(0).alpha(1).setDuration(340).setInterpolator(EASE).start();
    }
}
