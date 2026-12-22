package com.freellmapi.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.net.wifi.WifiManager;
import android.os.Binder;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.util.Log;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.NetworkInterface;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CopyOnWriteArraySet;

public class FreeLLMService extends Service {
    private static final String TAG = "FreeLLMService";
    private static final String CHANNEL_ID = "freellmapi_router";
    private static final int NOTIFICATION_ID = 1001;
    private static final int START_TIMEOUT_MS = 45_000;

    static final String ACTION_STOP = "com.freellmapi.app.action.STOP_SERVER";
    static final String EXTRA_OPEN_REMOTE_HOST = "open_remote_host";

    private static final String PREFS_NAME = "freellmapi_service_prefs";
    private static final String PREF_REMOTE_ENABLED = "remote_host_enabled";
    private static final String PREF_REMOTE_PORT = "remote_host_port";
    private static final String PREF_PUBLIC_URL = "remote_public_url";
    static final int DEFAULT_REMOTE_PORT = 31416;

    public enum State {
        IDLE,
        STARTING,
        RUNNING,
        ERROR
    }

    public static final class RemoteStatus {
        public final boolean enabled;
        public final int port;
        public final String unifiedApiKey;
        public final String error;

        RemoteStatus(boolean enabled, int port, String unifiedApiKey, String error) {
            this.enabled = enabled;
            this.port = port;
            this.unifiedApiKey = unifiedApiKey;
            this.error = error;
        }
    }

    public interface Listener {
        void onServerStateChanged(State state, int port, String errorMessage);
        default void onRemoteHostChanged(boolean enabled, int remotePort) {}
    }

    public interface RemoteStatusCallback {
        void onResult(RemoteStatus status);
    }

    public class LocalBinder extends Binder {
        FreeLLMService getService() {
            return FreeLLMService.this;
        }
    }

    private final IBinder binder = new LocalBinder();
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final CopyOnWriteArraySet<Listener> listeners = new CopyOnWriteArraySet<>();
    private final String controlToken = generateRandomHex(32);

    private volatile State currentState = State.IDLE;
    private volatile int serverPort = 0;
    private volatile String lastError = null;
    private volatile boolean startupLaunched = false;
    private volatile boolean remoteEnabled = false;
    private volatile int remotePort = DEFAULT_REMOTE_PORT;

    private PowerManager.WakeLock wakeLock;
    private WifiManager.WifiLock wifiLock;

    @Override
    public void onCreate() {
        super.onCreate();
        ensureNotificationChannel();
        SharedPreferences prefs = getPrefs();
        remoteEnabled = prefs.getBoolean(PREF_REMOTE_ENABLED, false);
        remotePort = prefs.getInt(PREF_REMOTE_PORT, DEFAULT_REMOTE_PORT);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && ACTION_STOP.equals(intent.getAction())) {
            releaseRemoteLocks();
            stopForegroundCompat();
            stopSelf();
            mainHandler.postDelayed(() -> android.os.Process.killProcess(android.os.Process.myPid()), 150);
            return START_NOT_STICKY;
        }

        startForegroundCompat(buildNotification("Starting local LLM router..."));
        ensureServerStarted();
        return START_NOT_STICKY;
    }

    @Override
    public void onDestroy() {
        releaseRemoteLocks();
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return binder;
    }

    public void addListener(Listener listener) {
        listeners.add(listener);
        listener.onServerStateChanged(currentState, serverPort, lastError);
        listener.onRemoteHostChanged(remoteEnabled, remotePort);
    }

    public void removeListener(Listener listener) {
        listeners.remove(listener);
    }

    public State getCurrentState() {
        return currentState;
    }

    public int getServerPort() {
        return serverPort;
    }

    public boolean isRemoteEnabled() {
        return remoteEnabled;
    }

    public int getRemotePort() {
        return remotePort;
    }

    public String getSavedPublicUrl() {
        return getPrefs().getString(PREF_PUBLIC_URL, "");
    }

    public void savePublicUrl(String url) {
        getPrefs().edit().putString(PREF_PUBLIC_URL, url != null ? url.trim() : "").apply();
    }

    public void retryStart() {
        if (currentState == State.ERROR) {
            startupLaunched = false;
            ensureServerStarted();
        }
    }

    public void fetchRemoteStatus(RemoteStatusCallback callback) {
        new Thread(() -> {
            RemoteStatus result = queryInternalRemoteHost("GET", false, remotePort);
            mainHandler.post(() -> callback.onResult(result));
        }, "FreeLLMRemoteQuery").start();
    }

    public void setRemoteHosting(boolean enabled, int port, RemoteStatusCallback callback) {
        final int targetPort = (port >= 1024 && port <= 65535) ? port : DEFAULT_REMOTE_PORT;
        new Thread(() -> {
            RemoteStatus result = queryInternalRemoteHost("POST", enabled, targetPort);
            if (result.error == null) {
                remoteEnabled = result.enabled;
                remotePort = result.enabled ? result.port : targetPort;
                getPrefs().edit()
                    .putBoolean(PREF_REMOTE_ENABLED, remoteEnabled)
                    .putInt(PREF_REMOTE_PORT, remotePort)
                    .apply();
                if (remoteEnabled) {
                    acquireRemoteLocks();
                } else {
                    releaseRemoteLocks();
                }
                refreshRunningNotification();
                mainHandler.post(() -> {
                    for (Listener listener : listeners) {
                        listener.onRemoteHostChanged(remoteEnabled, remotePort);
                    }
                });
            }
            mainHandler.post(() -> callback.onResult(result));
        }, "FreeLLMRemoteToggle").start();
    }

    public static List<String> getDeviceIpAddresses() {
        List<String> tailscale = new ArrayList<>();
        List<String> lan = new ArrayList<>();
        try {
            for (NetworkInterface nif : Collections.list(NetworkInterface.getNetworkInterfaces())) {
                if (!nif.isUp() || nif.isLoopback()) continue;
                for (InetAddress addr : Collections.list(nif.getInetAddresses())) {
                    if (!(addr instanceof Inet4Address)) continue;
                    String ip = addr.getHostAddress();
                    if (ip == null) continue;
                    if (ip.startsWith("100.")) {
                        tailscale.add(ip + " (Tailscale/VPN)");
                    } else {
                        lan.add(ip + " (" + nif.getDisplayName() + ")");
                    }
                }
            }
        } catch (Exception ignored) {
            // Best-effort network enumeration.
        }
        List<String> all = new ArrayList<>(tailscale.size() + lan.size());
        all.addAll(tailscale);
        all.addAll(lan);
        return all;
    }

    private SharedPreferences getPrefs() {
        return getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
    }

    private synchronized void ensureServerStarted() {
        if (startupLaunched || currentState == State.RUNNING) {
            return;
        }
        startupLaunched = true;
        updateState(State.STARTING, 0, null);

        Thread bootThread = new Thread(this::runServerLifecycle, "FreeLLMServerBoot");
        bootThread.start();
    }

    private void runServerLifecycle() {
        try {
            File runtimeDir = RuntimeExtractor.ensureExtracted(this);
            File bootFile = new File(runtimeDir, "boot.cjs");
            File clientDir = new File(runtimeDir, "client");
            File dataDir = new File(getFilesDir(), "data");
            if (!dataDir.exists() && !dataDir.mkdirs()) {
                throw new IOException("Could not create database directory: " + dataDir);
            }

            File dbFile = new File(dataDir, "freeapi.db");
            File readyFile = new File(getCacheDir(), "server-port");
            File errorFile = new File(getCacheDir(), "server-error");
            if (readyFile.exists()) readyFile.delete();
            if (errorFile.exists()) errorFile.delete();

            String encryptionKey = KeyStoreSecretManager.getOrCreateEncryptionKeyHex(this);
            String nativeSqlitePath = new File(getApplicationInfo().nativeLibraryDir, "libandroid_sqlite.so").getAbsolutePath();

            Map<String, String> env = new LinkedHashMap<>();
            env.put("NODE_ENV", "production");
            env.put("HOST", "127.0.0.1");
            env.put("PORT", "31415");
            env.put("FREEAPI_DB_PATH", dbFile.getAbsolutePath());
            env.put("CLIENT_DIST", clientDir.getAbsolutePath());
            env.put("ENCRYPTION_KEY", encryptionKey);
            env.put("FREEAPI_DESKTOP", "1");
            env.put("FREEAPI_VERSION", resolveVersionName());
            env.put("FREELLM_SQLITE_NATIVE_PATH", nativeSqlitePath);
            env.put("FREELLM_READY_FILE", readyFile.getAbsolutePath());
            env.put("FREELLM_ERROR_FILE", errorFile.getAbsolutePath());
            env.put("FREELLM_CONTROL_TOKEN", controlToken);
            env.put("FREELLM_REMOTE_ENABLED", remoteEnabled ? "1" : "0");
            env.put("FREELLM_REMOTE_PORT", String.valueOf(remotePort));
            env.put("HOME", getFilesDir().getAbsolutePath());
            env.put("TMPDIR", getCacheDir().getAbsolutePath());

            String[] envKeys = env.keySet().toArray(new String[0]);
            String[] envVals = env.values().toArray(new String[0]);
            String[] nodeArgs = new String[]{"node", bootFile.getAbsolutePath()};

            Thread nodeThread = new Thread(() -> {
                int code = NodeServerBridge.nativeStartNode(nodeArgs, envKeys, envVals);
                if (code != 0 && currentState != State.ERROR) {
                    String err = readSmallFile(errorFile);
                    updateState(State.ERROR, 0, err.isEmpty() ? "Node runtime exited with code " + code : err);
                }
            }, "FreeLLMNodeRuntime");
            nodeThread.start();

            long deadline = System.currentTimeMillis() + START_TIMEOUT_MS;
            while (System.currentTimeMillis() < deadline) {
                if (errorFile.isFile()) {
                    String err = readSmallFile(errorFile);
                    throw new IOException(err.isEmpty() ? "Embedded server failed to boot" : err);
                }
                if (readyFile.isFile()) {
                    String rawPort = readSmallFile(readyFile).trim();
                    int port = parsePort(rawPort);
                    if (port > 0 && probeLocalHealth(port)) {
                        if (remoteEnabled) {
                            acquireRemoteLocks();
                        }
                        serverPort = port;
                        refreshRunningNotification();
                        updateState(State.RUNNING, port, null);
                        return;
                    }
                }
                if (!nodeThread.isAlive()) {
                    String err = readSmallFile(errorFile);
                    throw new IOException(err.isEmpty() ? "Node server stopped during startup" : err);
                }
                Thread.sleep(120);
            }

            throw new IOException("Timed out waiting for local FreeLLMAPI server to listen");
        } catch (Throwable t) {
            Log.e(TAG, "Failed to start embedded FreeLLMAPI server", t);
            String msg = t.getMessage() != null ? t.getMessage() : t.getClass().getSimpleName();
            releaseRemoteLocks();
            updateNotification("Failed to start local server");
            updateState(State.ERROR, 0, msg);
        }
    }

    private RemoteStatus queryInternalRemoteHost(String method, boolean enabled, int port) {
        if (serverPort <= 0) {
            return new RemoteStatus(false, remotePort, "", "Local server is still starting");
        }
        HttpURLConnection conn = null;
        try {
            URL url = new URL("http://127.0.0.1:" + serverPort + "/__internal/remote-host");
            conn = (HttpURLConnection) url.openConnection();
            conn.setConnectTimeout(1500);
            conn.setReadTimeout(3000);
            conn.setRequestMethod(method);
            conn.setRequestProperty("x-freellm-control", controlToken);
            if ("POST".equals(method)) {
                conn.setDoOutput(true);
                conn.setRequestProperty("Content-Type", "application/json");
                JSONObject payload = new JSONObject();
                payload.put("enabled", enabled);
                payload.put("port", port);
                byte[] body = payload.toString().getBytes(StandardCharsets.UTF_8);
                try (OutputStream out = conn.getOutputStream()) {
                    out.write(body);
                }
            }
            int status = conn.getResponseCode();
            InputStream stream = status >= 400 ? conn.getErrorStream() : conn.getInputStream();
            String raw = readStream(stream);
            JSONObject json = new JSONObject(raw);
            if (status >= 400) {
                String msg = json.has("error") ? json.getJSONObject("error").optString("message", "HTTP " + status) : "HTTP " + status;
                return new RemoteStatus(remoteEnabled, remotePort, "", msg);
            }
            return new RemoteStatus(
                json.optBoolean("enabled", false),
                json.optInt("port", port),
                json.optString("unifiedApiKey", ""),
                null
            );
        } catch (Exception e) {
            return new RemoteStatus(remoteEnabled, remotePort, "", e.getMessage() != null ? e.getMessage() : "Request failed");
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private void refreshRunningNotification() {
        if (remoteEnabled) {
            updateNotification("Remote /v1 ON - 0.0.0.0:" + remotePort);
        } else {
            updateNotification("Running locally on 127.0.0.1:" + serverPort);
        }
    }

    private synchronized void acquireRemoteLocks() {
        try {
            if (wakeLock == null) {
                PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
                if (pm != null) {
                    wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "FreeLLMAPI:RemoteHostWakeLock");
                    wakeLock.setReferenceCounted(false);
                }
            }
            if (wakeLock != null && !wakeLock.isHeld()) {
                wakeLock.acquire();
            }
            if (wifiLock == null) {
                WifiManager wm = (WifiManager) getApplicationContext().getSystemService(WIFI_SERVICE);
                if (wm != null) {
                    int mode = Build.VERSION.SDK_INT >= 29
                        ? WifiManager.WIFI_MODE_FULL_LOW_LATENCY
                        : WifiManager.WIFI_MODE_FULL_HIGH_PERF;
                    wifiLock = wm.createWifiLock(mode, "FreeLLMAPI:RemoteHostWifiLock");
                    wifiLock.setReferenceCounted(false);
                }
            }
            if (wifiLock != null && !wifiLock.isHeld()) {
                wifiLock.acquire();
            }
        } catch (Exception e) {
            Log.w(TAG, "Could not acquire wake/wifi lock: " + e.getMessage());
        }
    }

    private synchronized void releaseRemoteLocks() {
        try {
            if (wakeLock != null && wakeLock.isHeld()) {
                wakeLock.release();
            }
        } catch (Exception ignored) {
        }
        try {
            if (wifiLock != null && wifiLock.isHeld()) {
                wifiLock.release();
            }
        } catch (Exception ignored) {
        }
    }

    private boolean probeLocalHealth(int port) {
        HttpURLConnection conn = null;
        try {
            URL url = new URL("http://127.0.0.1:" + port + "/livez");
            conn = (HttpURLConnection) url.openConnection();
            conn.setConnectTimeout(400);
            conn.setReadTimeout(400);
            conn.setRequestMethod("GET");
            return conn.getResponseCode() == 200;
        } catch (IOException ignored) {
            return false;
        } finally {
            if (conn != null) {
                conn.disconnect();
            }
        }
    }

    private int parsePort(String raw) {
        try {
            int p = Integer.parseInt(raw);
            return (p >= 1 && p <= 65535) ? p : 0;
        } catch (NumberFormatException ignored) {
            return 0;
        }
    }

    private String resolveVersionName() {
        try {
            PackageInfo info = getPackageManager().getPackageInfo(getPackageName(), 0);
            return info.versionName != null ? info.versionName : "2.0.3";
        } catch (PackageManager.NameNotFoundException ignored) {
            return "2.0.3";
        }
    }

    private static String readSmallFile(File file) {
        if (!file.isFile()) return "";
        try (FileInputStream in = new FileInputStream(file)) {
            byte[] buf = new byte[(int) Math.min(file.length(), 32768)];
            int read = in.read(buf);
            if (read <= 0) return "";
            return new String(buf, 0, read, StandardCharsets.UTF_8);
        } catch (IOException ignored) {
            return "";
        }
    }

    private static String readStream(InputStream in) throws IOException {
        if (in == null) return "";
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buf = new byte[4096];
        int n;
        while ((n = in.read(buf)) != -1) {
            out.write(buf, 0, n);
        }
        return new String(out.toByteArray(), StandardCharsets.UTF_8);
    }

    private static String generateRandomHex(int bytes) {
        byte[] raw = new byte[bytes];
        new SecureRandom().nextBytes(raw);
        char[] out = new char[bytes * 2];
        final char[] alphabet = "0123456789abcdef".toCharArray();
        for (int i = 0; i < bytes; i++) {
            int v = raw[i] & 0xFF;
            out[i * 2] = alphabet[v >>> 4];
            out[i * 2 + 1] = alphabet[v & 0x0F];
        }
        return new String(out);
    }

    private void updateState(State nextState, int nextPort, String errorMsg) {
        currentState = nextState;
        serverPort = nextPort;
        lastError = errorMsg;
        mainHandler.post(() -> {
            for (Listener listener : listeners) {
                listener.onServerStateChanged(nextState, nextPort, errorMsg);
            }
        });
    }

    private void ensureNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID,
                "FreeLLMAPI Local Router",
                NotificationManager.IMPORTANCE_LOW
            );
            channel.setDescription("Keeps the local FreeLLMAPI router running on localhost");
            NotificationManager nm = getSystemService(NotificationManager.class);
            if (nm != null) {
                nm.createNotificationChannel(channel);
            }
        }
    }

    private Notification buildNotification(String statusText) {
        int flags = PendingIntent.FLAG_UPDATE_CURRENT | (Build.VERSION.SDK_INT >= 23 ? PendingIntent.FLAG_IMMUTABLE : 0);

        Intent openIntent = new Intent(this, MainActivity.class);
        openIntent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent openPending = PendingIntent.getActivity(this, 0, openIntent, flags);

        Intent remoteIntent = new Intent(this, MainActivity.class);
        remoteIntent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        remoteIntent.putExtra(EXTRA_OPEN_REMOTE_HOST, true);
        PendingIntent remotePending = PendingIntent.getActivity(this, 2, remoteIntent, flags);

        Intent stopIntent = new Intent(this, FreeLLMService.class);
        stopIntent.setAction(ACTION_STOP);
        PendingIntent stopPending = PendingIntent.getService(this, 1, stopIntent, flags);

        Notification.Builder builder = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
            ? new Notification.Builder(this, CHANNEL_ID)
            : new Notification.Builder(this);

        builder.setSmallIcon(android.R.drawable.stat_notify_sync)
            .setContentTitle("FreeLLMAPI")
            .setContentText(statusText)
            .setOngoing(true)
            .setContentIntent(openPending)
            .addAction(new Notification.Action.Builder(null, "Remote Host", remotePending).build())
            .addAction(new Notification.Action.Builder(null, "Stop", stopPending).build());

        return builder.build();
    }

    private void updateNotification(String statusText) {
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        if (nm != null) {
            nm.notify(NOTIFICATION_ID, buildNotification(statusText));
        }
    }

    private void startForegroundCompat(Notification notification) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
        } else {
            startForeground(NOTIFICATION_ID, notification);
        }
    }

    private void stopForegroundCompat() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            stopForeground(STOP_FOREGROUND_REMOVE);
        } else {
            stopForeground(true);
        }
    }
}
