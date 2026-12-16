package dev.alive.voice;

/** Peak samples arrive every 80 ms. Require several hits so a tap alone can't send. */
final class Endpoint {
    static final int PAUSE_MS = 5000;
    enum Decision { LISTEN, SEND, DISCARD }
    private long lastVoice = -1;
    private int hits;
    private double floor = 180;

    Decision sample(long elapsed, int peak) {
        boolean loud = peak > Math.max(850, floor * 3);
        if (elapsed < 240 || !loud) {
            floor += .15 * (Math.min(peak, 1800) - floor);
        } else {
            if (lastVoice < elapsed - 500 && !heard()) hits = 0;
            hits++;
            lastVoice = elapsed;
        }
        if (!heard()) return elapsed >= 12000 ? Decision.DISCARD : Decision.LISTEN;
        return elapsed >= 120000 || elapsed - lastVoice >= PAUSE_MS ? Decision.SEND : Decision.LISTEN;
    }

    boolean heard() { return hits >= 3; }
    int countdown(long elapsed) {
        long remaining = PAUSE_MS - (elapsed - lastVoice);
        return heard() && remaining <= 3000 ? (int)Math.max(0, (remaining + 999)/1000) : 0;
    }
}
