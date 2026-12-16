package dev.alive.voice;

import static dev.alive.voice.Endpoint.Decision.*;

public class EndpointTest {
    public static void main(String[] args) {
        Endpoint silent = new Endpoint();
        for (int t = 0; t < 12000; t += 80) {
            assert silent.sample(t, t % 2000 == 0 ? 9000 : 80) == LISTEN;
        }
        assert silent.sample(12000, 0) == DISCARD;
        Endpoint phrase = new Endpoint();
        for (int t = 0; t <= 4000; t += 80) {
            boolean speaking = t < 800 || (t > 2160 && t <= 4000);
            assert phrase.sample(t, speaking ? 5000 : 90) == LISTEN;
        }
        assert phrase.sample(5999, 0) == LISTEN;
        assert phrase.sample(6000, 0) == LISTEN;
        assert phrase.countdown(6000) == 3;
        assert phrase.countdown(8500) == 1;
        assert phrase.sample(8900, 6000) == LISTEN;
        assert phrase.countdown(8900) == 0;
        assert phrase.sample(13899, 0) == LISTEN;
        assert phrase.sample(13900, 0) == SEND;
        Endpoint continuous = new Endpoint();
        for (int t = 0; t < 120000; t += 80) {
            assert continuous.sample(t, 6000) == LISTEN;
        }
        assert continuous.sample(120000, 6000) == SEND;
    }
}
