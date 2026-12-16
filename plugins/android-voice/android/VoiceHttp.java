package dev.alive.voice;

import org.json.JSONObject;
import java.io.*;
import java.net.*;

/**
 * Shared blocking HTTP client for the voice bridge, used by Companion (Activities)
 * and ReplyService (background). Callers must invoke it off the main thread.
 *
 * A non-null {@link Result#error} means no usable JSON body came back; {@code code}
 * is the HTTP status when one was received (0 for a network-level failure), so
 * callers can tell fatal answers (401/403/400/413/415) from retryable ones
 * (429/5xx/network loss, where the server may already have accepted a POST).
 */
final class VoiceHttp {
    private VoiceHttp() {}

    static final class Result {
        final JSONObject data;
        final String error;
        final int code;

        Result(JSONObject data, String error, int code) {
            this.data = data;
            this.error = error;
            this.code = code;
        }
    }

    static boolean validUrl(String address) {
        try {
            URI u = new URI(address);
            return "https".equals(u.getScheme()) && u.getHost() != null
                    && u.getUserInfo() == null && u.getQuery() == null && u.getFragment() == null;
        } catch (Exception e) { return false; }
    }

    static final String BOUNDARY = "Slava-6ea839a901d8477ebd37";

    static File pack(File image, File audio) throws IOException {
        File form = File.createTempFile("note-", ".form", image.getParentFile());
        try (DataOutputStream out = new DataOutputStream(new FileOutputStream(form))) {
            out.writeBytes("--" + BOUNDARY + "\r\nContent-Disposition: form-data; name=\"image\"; filename=\""
                    + (image.getName().startsWith("screen") ? "screen" : "photo")
                    + ".jpg\"\r\nContent-Type: image/jpeg\r\n\r\n");
            java.nio.file.Files.copy(image.toPath(), out);
            if (audio != null) {
                out.writeBytes("\r\n--" + BOUNDARY + "\r\nContent-Disposition: form-data; name=\"audio\"; filename=\"voice.m4a\"\r\nContent-Type: audio/mp4\r\n\r\n");
                java.nio.file.Files.copy(audio.toPath(), out);
            }
            out.writeBytes("\r\n--" + BOUNDARY + "--\r\n");
            return form;
        } catch (IOException e) {
            form.delete();
            throw e;
        }
    }

    static Result request(String address, String token, File audio) {
        return request(address, token, audio, null, null);
    }

    static Result request(String address, String token, File audio, String agent, String sessionId) {
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL(address).openConnection();
            conn.setInstanceFollowRedirects(false);
            conn.setUseCaches(false);
            conn.setConnectTimeout(8000);
            conn.setReadTimeout(audio == null ? 8000 : 60000);
            conn.setRequestProperty("Authorization", "Bearer " + token);
            if (agent != null && !agent.isEmpty()) conn.setRequestProperty("X-Alive-Agent", agent);
            if (sessionId != null && !sessionId.isEmpty()) conn.setRequestProperty("X-Alive-Session", sessionId);
            if (audio != null) {
                conn.setRequestMethod("POST");
                conn.setDoOutput(true);
                conn.setRequestProperty("Content-Type", audio.getName().endsWith(".form")
                        ? "multipart/form-data; boundary=" + BOUNDARY : "audio/mp4");
                conn.setFixedLengthStreamingMode(audio.length());
                try (InputStream in = new FileInputStream(audio); OutputStream out = conn.getOutputStream()) {
                    copy(in, out);
                }
            }
            int code = conn.getResponseCode();
            if (code < 200 || code >= 300) {
                String message = code == 401 || code == 403 ? "Проверьте токен доступа"
                        : code == 404 ? "Агент не найден"
                        : code == 429 ? "Слишком много запросов" : "Ошибка сервера: " + code;
                return new Result(null, message, code);
            }
            try (InputStream in = conn.getInputStream()) {
                ByteArrayOutputStream bytes = new ByteArrayOutputStream();
                copy(in, bytes);
                return new Result(new JSONObject(bytes.toString("UTF-8")), null, code);
            }
        } catch (Exception e) {
            return new Result(null, audio == null ? "Нет связи с сервером"
                    : "Нет подтверждения доставки", 0);
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private static void copy(InputStream in, OutputStream out) throws IOException {
        byte[] buf = new byte[8192];
        int total = 0, n;
        while ((n = in.read(buf)) != -1) {
            total += n;
            if (total > 4194304) throw new IOException();
            out.write(buf, 0, n);
        }
    }
}
