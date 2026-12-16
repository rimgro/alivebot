package dev.alive.voice;

import android.animation.ValueAnimator;
import android.content.Context;
import android.graphics.*;
import android.os.SystemClock;
import android.view.View;

final class Bee extends View {
    private static final int[] COLORS = {0xffffe500, 0xffff325e, 0xffff8c00, 0xffb3fa00,
            0xff00e5e9, 0xff079fff, 0xffbc53ed, 0xfffa138f};
    private final Paint ink = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Path body = new Path(), band = new Path();
    private final int kind;
    private final boolean moving;
    float level;
    private float energy;
    boolean happy;

    Bee(Context context, int index, boolean moving) {
        super(context);
        kind = Math.floorMod(index, COLORS.length);
        this.moving = moving;
        switch (kind) {
            case 1:
                body.addRoundRect(19, 26, 92, 94, 24, 24, Path.Direction.CW);
                break;
            case 2: case 7:
                body.moveTo(16, 79);
                body.cubicTo(18, 60, 33, 23, 55, 23);
                body.cubicTo(80, 23, 94, 62, 96, 79);
                body.cubicTo(98, 99, 14, 99, 16, 79);
                break;
            case 3: case 6:
                body.addCircle(38, 48, 21, Path.Direction.CW);
                body.addCircle(70, 48, 21, Path.Direction.CW);
                body.addRoundRect(16, 45, 93, 88, 18, 18, Path.Direction.CW);
                body.addCircle(54, 75, 19, Path.Direction.CW);
                break;
            default:
                body.addOval(kind == 0 ? 20 : 26, 22, kind == 0 ? 92 : 87, 95, Path.Direction.CW);
        }
        for (int y : new int[]{48, 69, 89}) {
            band.moveTo(8, y);
            band.quadTo(52, y + 26, 100, y + 9);
            band.lineTo(100, y + 20);
            band.quadTo(52, y + 37, 8, y + 11);
            band.close();
        }
        ink.setStrokeCap(Paint.Cap.ROUND);
    }

    @Override protected void onDraw(Canvas c) {
        boolean animate = moving && ValueAnimator.areAnimatorsEnabled();
        double t = animate ? SystemClock.uptimeMillis() / 1000.0 + kind * .57 : 0;
        energy += ((animate ? level : 0) - energy) * .17f;
        float s = Math.min(getWidth(), getHeight()) / 108f;
        c.translate(getWidth()/2f, getHeight()/2f);
        c.scale(s, s);
        c.translate(-50, -52 + (float)Math.sin(t*2.7)*3 - energy*4);
        c.rotate((float)Math.sin(t*3)*3 - energy*7, 54, 60);
        c.save();
        c.rotate((float)Math.sin(t*22)*(13 + energy*17), 33, 46);
        ink.setColor(0xafa0dcff);
        c.drawOval(3, 26, 37, 46, ink);
        c.rotate(43, 33, 46);
        c.drawOval(0, 27, 35, 46, ink);
        c.restore();
        ink.setColor(0xff09090b);
        ink.setStrokeWidth(2.6f);
        for (int i : new int[]{-1, 1}) {
            c.drawLine(61+i*4, 30, 62+i*9, 11+i*2, ink);
            c.drawCircle(62+i*9, 11+i*2, 4.3f, ink);
        }
        c.save();
        c.clipPath(body);
        c.drawColor(kind == 3 ? ink.getColor() : COLORS[kind]);
        if (kind == 3) ink.setColor(COLORS[kind]);
        c.drawPath(band, ink);
        c.restore();
        ink.setColor(Color.WHITE);
        ink.setStrokeWidth(5);
        for (int x : new int[]{60, 73}) {
            if (happy || kind == 5) {
                c.drawLine(x-3, 46, x, 40, ink);
                c.drawLine(x, 40, x+3, 46, ink);
            } else {
                float blink = animate ? Math.min(1, (float)Math.abs(t%3.6 - .12) / .105f) : 1;
                float h = 1 + blink * (6 + energy);
                c.drawRoundRect(x-3.6f, 43-h, x+3.6f, 43+h, 4, 4, ink);
            }
        }
        if (animate) postInvalidateOnAnimation();
    }
}
