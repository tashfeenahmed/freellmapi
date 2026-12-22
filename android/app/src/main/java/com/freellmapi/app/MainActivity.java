package com.freellmapi.app;

import android.Manifest;
import android.animation.Animator;
import android.animation.AnimatorListenerAdapter;
import android.animation.ObjectAnimator;
import android.animation.ValueAnimator;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.ComponentName;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.ServiceConnection;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.ClipDrawable;
import android.graphics.drawable.Drawable;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.LayerDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.IBinder;
import android.provider.MediaStore;
import android.text.InputType;
import android.util.Base64;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.WindowInsets;
import android.view.animation.AccelerateDecelerateInterpolator;
import android.view.animation.DecelerateInterpolator;
import android.view.animation.LinearInterpolator;
import android.webkit.JavascriptInterface;
import android.webkit.URLUtil;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.ScrollView;
import android.widget.Switch;
import android.widget.TextView;
import android.widget.Toast;
import android.window.OnBackInvokedCallback;
import android.window.OnBackInvokedDispatcher;

import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.io.OutputStream;
import java.util.List;

public class MainActivity extends Activity implements FreeLLMService.Listener {
    private static final int FILE_CHOOSER_REQUEST = 1001;
    private static final int NOTIFICATION_PERM_REQUEST = 1002;
    private static final long SPLASH_DURATION_MS = 4000L;

    private static final int BG_COLOR = Color.parseColor("#09090B");
    private static final int SURFACE_COLOR = Color.parseColor("#18181B");
    private static final int BORDER_COLOR = Color.parseColor("#27272A");
    private static final int TEXT_PRIMARY = Color.parseColor("#FAFAFA");
    private static final int TEXT_MUTED = Color.parseColor("#A1A1AA");
    private static final int GREEN_ACTIVE = Color.parseColor("#22C55E");
    private static final int BRAND_CYAN = Color.parseColor("#38BDF8");

    private FrameLayout rootLayout;
    private WebView webView;
    private LinearLayout loadingView;
    private TextView loadingText;
    private ProgressBar progressBar;
    private LinearLayout errorView;
    private TextView errorText;
    private LinearLayout remotePill;
    private View remoteStatusDot;
    private TextView remotePillLabel;
    private OnBackInvokedCallback backCallback;

    // 4-Second Animated Splash Screen components
    private LinearLayout splashOverlay;
    private ImageView splashLogoView;
    private TextView splashStatusText;
    private ProgressBar splashProgressBar;
    private ValueAnimator splashAnimator;
    private boolean splashMinTimeReached = false;

    private FreeLLMService serverService;
    private boolean serviceBound = false;
    private int activePort = 0;
    private boolean dashboardLoaded = false;
    private boolean pendingOpenRemoteDialog = false;
    private ValueCallback<Uri[]> filePathCallback;

    private final ServiceConnection serviceConnection = new ServiceConnection() {
        @Override
        public void onServiceConnected(ComponentName name, IBinder binder) {
            FreeLLMService.LocalBinder localBinder = (FreeLLMService.LocalBinder) binder;
            serverService = localBinder.getService();
            serverService.addListener(MainActivity.this);
            if (pendingOpenRemoteDialog) {
                pendingOpenRemoteDialog = false;
                showRemoteHostingDialog();
            }
        }

        @Override
        public void onServiceDisconnected(ComponentName name) {
            if (serverService != null) {
                serverService.removeListener(MainActivity.this);
                serverService = null;
            }
        }
    };

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        rootLayout = new FrameLayout(this);
        rootLayout.setBackgroundColor(BG_COLOR);
        applySystemBarInsets(rootLayout);

        webView = buildWebView();
        rootLayout.addView(webView, new FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.MATCH_PARENT,
            FrameLayout.LayoutParams.MATCH_PARENT
        ));

        remotePill = buildRemotePill();
        FrameLayout.LayoutParams pillParams = new FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.WRAP_CONTENT,
            dp(32)
        );
        pillParams.gravity = Gravity.TOP | Gravity.END;
        pillParams.topMargin = dp(11);
        pillParams.rightMargin = dp(58);
        rootLayout.addView(remotePill, pillParams);

        progressBar = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
        progressBar.setIndeterminate(true);
        progressBar.setVisibility(View.GONE);
        FrameLayout.LayoutParams progressParams = new FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.MATCH_PARENT,
            dp(3)
        );
        progressParams.gravity = Gravity.TOP;
        rootLayout.addView(progressBar, progressParams);

        loadingView = buildLoadingView();
        rootLayout.addView(loadingView, new FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.MATCH_PARENT,
            FrameLayout.LayoutParams.MATCH_PARENT
        ));

        errorView = buildErrorView();
        rootLayout.addView(errorView, new FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.MATCH_PARENT,
            FrameLayout.LayoutParams.MATCH_PARENT
        ));

        // Create 4-second Splash Overlay layout at highest Z-order
        splashOverlay = buildSplashOverlay();
        rootLayout.addView(splashOverlay, new FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.MATCH_PARENT,
            FrameLayout.LayoutParams.MATCH_PARENT
        ));

        setContentView(rootLayout);
        registerBackNavigation();
        requestNotificationPermissionIfNeeded();
        handleIntentExtras(getIntent());
        startAndBindServerService();
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleIntentExtras(intent);
        if (pendingOpenRemoteDialog && serverService != null) {
            pendingOpenRemoteDialog = false;
            showRemoteHostingDialog();
        }
    }

    private void handleIntentExtras(Intent intent) {
        if (intent != null && intent.getBooleanExtra(FreeLLMService.EXTRA_OPEN_REMOTE_HOST, false)) {
            pendingOpenRemoteDialog = true;
        }
    }

    private LinearLayout buildSplashOverlay() {
        LinearLayout splash = new LinearLayout(this);
        splash.setOrientation(LinearLayout.VERTICAL);
        splash.setGravity(Gravity.CENTER);
        splash.setBackgroundColor(BG_COLOR);
        splash.setClickable(true);
        splash.setFocusable(true);

        int pad = dp(24);
        splash.setPadding(pad, pad, pad, pad);

        // Logo Container with Outer Glow Aura
        FrameLayout logoContainer = new FrameLayout(this);
        FrameLayout.LayoutParams containerParams = new FrameLayout.LayoutParams(
            dp(140),
            dp(140)
        );
        containerParams.gravity = Gravity.CENTER_HORIZONTAL;

        View auraView = new View(this);
        GradientDrawable auraBg = new GradientDrawable();
        auraBg.setShape(GradientDrawable.OVAL);
        auraBg.setColor(Color.parseColor("#1E293B"));
        auraView.setBackground(auraBg);
        auraView.setAlpha(0.4f);
        FrameLayout.LayoutParams auraParams = new FrameLayout.LayoutParams(dp(130), dp(130));
        auraParams.gravity = Gravity.CENTER;
        logoContainer.addView(auraView, auraParams);

        splashLogoView = new ImageView(this);
        splashLogoView.setImageResource(R.drawable.ic_splash_logo);
        splashLogoView.setScaleType(ImageView.ScaleType.FIT_CENTER);
        FrameLayout.LayoutParams logoParams = new FrameLayout.LayoutParams(dp(110), dp(110));
        logoParams.gravity = Gravity.CENTER;
        logoContainer.addView(splashLogoView, logoParams);

        splash.addView(logoContainer, containerParams);

        // Brand Title
        TextView titleView = new TextView(this);
        titleView.setText("FreeLLM API");
        titleView.setTextColor(TEXT_PRIMARY);
        titleView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 24);
        titleView.setTypeface(Typeface.create("sans-serif-medium", Typeface.BOLD));
        titleView.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams titleParams = new LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.WRAP_CONTENT,
            LinearLayout.LayoutParams.WRAP_CONTENT
        );
        titleParams.topMargin = dp(20);
        splash.addView(titleView, titleParams);

        // Subtitle
        TextView subtitleView = new TextView(this);
        subtitleView.setText("Local AI Router & Proxy");
        subtitleView.setTextColor(BRAND_CYAN);
        subtitleView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        subtitleView.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams subParams = new LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.WRAP_CONTENT,
            LinearLayout.LayoutParams.WRAP_CONTENT
        );
        subParams.topMargin = dp(4);
        splash.addView(subtitleView, subParams);

        // Dynamic Status Text
        splashStatusText = new TextView(this);
        splashStatusText.setText("Initializing Local Router...");
        splashStatusText.setTextColor(TEXT_MUTED);
        splashStatusText.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        splashStatusText.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams statusParams = new LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.WRAP_CONTENT,
            LinearLayout.LayoutParams.WRAP_CONTENT
        );
        statusParams.topMargin = dp(32);
        splash.addView(splashStatusText, statusParams);

        // 4-Second Animated Progress Bar
        splashProgressBar = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
        splashProgressBar.setMax(1000);
        splashProgressBar.setProgress(0);
        splashProgressBar.setProgressDrawable(createCustomProgressDrawable());
        LinearLayout.LayoutParams progressParams = new LinearLayout.LayoutParams(
            dp(200),
            dp(4)
        );
        progressParams.topMargin = dp(14);
        progressParams.gravity = Gravity.CENTER_HORIZONTAL;
        splash.addView(splashProgressBar, progressParams);

        start4SecondSplashAnimation(auraView, titleView, subtitleView);

        return splash;
    }

    private void start4SecondSplashAnimation(View auraView, View titleView, View subtitleView) {
        splashLogoView.setScaleX(0.7f);
        splashLogoView.setScaleY(0.7f);
        splashLogoView.setAlpha(0.0f);
        titleView.setAlpha(0.0f);
        subtitleView.setAlpha(0.0f);
        splashStatusText.setAlpha(0.0f);
        splashProgressBar.setAlpha(0.0f);

        splashLogoView.animate()
            .scaleX(1.0f)
            .scaleY(1.0f)
            .alpha(1.0f)
            .setDuration(750)
            .setInterpolator(new DecelerateInterpolator())
            .start();

        titleView.animate().alpha(1.0f).setDuration(600).setStartDelay(200).start();
        subtitleView.animate().alpha(1.0f).setDuration(600).setStartDelay(350).start();
        splashStatusText.animate().alpha(1.0f).setDuration(600).setStartDelay(450).start();
        splashProgressBar.animate().alpha(1.0f).setDuration(600).setStartDelay(450).start();

        ObjectAnimator auraPulse = ObjectAnimator.ofFloat(auraView, "scaleX", 0.9f, 1.25f, 0.9f);
        auraPulse.setRepeatCount(ObjectAnimator.INFINITE);
        auraPulse.setRepeatMode(ObjectAnimator.REVERSE);
        auraPulse.setDuration(1600);
        auraPulse.start();

        ObjectAnimator logoRotation = ObjectAnimator.ofFloat(splashLogoView, "rotation", 0f, 360f);
        logoRotation.setDuration(16000);
        logoRotation.setRepeatCount(ObjectAnimator.INFINITE);
        logoRotation.setInterpolator(new LinearInterpolator());
        logoRotation.start();

        splashAnimator = ValueAnimator.ofInt(0, 1000);
        splashAnimator.setDuration(SPLASH_DURATION_MS);
        splashAnimator.setInterpolator(new AccelerateDecelerateInterpolator());
        splashAnimator.addUpdateListener(anim -> {
            int progress = (int) anim.getAnimatedValue();
            if (splashProgressBar != null) {
                splashProgressBar.setProgress(progress);
            }
            if (progress > 300 && progress <= 700) {
                if (splashStatusText != null && "Initializing Local Router...".equals(splashStatusText.getText().toString())) {
                    splashStatusText.setText("Connecting Local AI Gateway...");
                }
            } else if (progress > 700) {
                if (splashStatusText != null && !"Ready".equals(splashStatusText.getText().toString())) {
                    splashStatusText.setText("Ready");
                }
            }
        });

        splashAnimator.addListener(new AnimatorListenerAdapter() {
            @Override
            public void onAnimationEnd(Animator animation) {
                splashMinTimeReached = true;
                checkAndDismissSplash();
            }
        });

        splashAnimator.start();
    }

    private void checkAndDismissSplash() {
        if (splashOverlay == null || splashOverlay.getVisibility() == View.GONE) {
            return;
        }
        if (splashMinTimeReached) {
            splashOverlay.animate()
                .alpha(0.0f)
                .scaleX(1.04f)
                .scaleY(1.04f)
                .setDuration(450)
                .setInterpolator(new AccelerateDecelerateInterpolator())
                .withEndAction(() -> {
                    if (splashOverlay != null) {
                        splashOverlay.setVisibility(View.GONE);
                    }
                })
                .start();
        }
    }

    private Drawable createCustomProgressDrawable() {
        GradientDrawable bgDrawable = new GradientDrawable();
        bgDrawable.setColor(Color.parseColor("#18181B"));
        bgDrawable.setCornerRadius(dp(2));

        GradientDrawable progressDrawable = new GradientDrawable();
        progressDrawable.setColor(BRAND_CYAN);
        progressDrawable.setCornerRadius(dp(2));

        ClipDrawable clipProgress = new ClipDrawable(
            progressDrawable,
            Gravity.START,
            ClipDrawable.HORIZONTAL
        );

        LayerDrawable layers = new LayerDrawable(
            new Drawable[]{ bgDrawable, clipProgress }
        );
        layers.setId(0, android.R.id.background);
        layers.setId(1, android.R.id.progress);
        return layers;
    }

    private LinearLayout buildRemotePill() {
        LinearLayout pill = new LinearLayout(this);
        pill.setOrientation(LinearLayout.HORIZONTAL);
        pill.setGravity(Gravity.CENTER_VERTICAL);
        pill.setPadding(dp(8), 0, dp(10), 0);
        pill.setClickable(true);
        pill.setFocusable(true);
        pill.setVisibility(View.GONE);

        GradientDrawable bg = new GradientDrawable();
        bg.setColor(SURFACE_COLOR);
        bg.setCornerRadius(dp(16));
        bg.setStroke(dp(1), BORDER_COLOR);
        pill.setBackground(bg);

        ImageView logoIcon = new ImageView(this);
        logoIcon.setImageResource(R.drawable.ic_logo);
        LinearLayout.LayoutParams logoParams = new LinearLayout.LayoutParams(dp(16), dp(16));
        logoParams.rightMargin = dp(6);
        pill.addView(logoIcon, logoParams);

        remoteStatusDot = new View(this);
        GradientDrawable dotBg = new GradientDrawable();
        dotBg.setShape(GradientDrawable.OVAL);
        dotBg.setColor(TEXT_MUTED);
        remoteStatusDot.setBackground(dotBg);
        LinearLayout.LayoutParams dotParams = new LinearLayout.LayoutParams(dp(6), dp(6));
        dotParams.rightMargin = dp(6);
        pill.addView(remoteStatusDot, dotParams);

        remotePillLabel = new TextView(this);
        remotePillLabel.setText("Remote");
        remotePillLabel.setTextColor(TEXT_PRIMARY);
        remotePillLabel.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        pill.addView(remotePillLabel);

        pill.setOnClickListener(v -> showRemoteHostingDialog());
        return pill;
    }

    private void updateRemotePill(boolean enabled, int remotePort) {
        if (remoteStatusDot == null || remotePillLabel == null) return;
        GradientDrawable dotBg = (GradientDrawable) remoteStatusDot.getBackground();
        dotBg.setColor(enabled ? GREEN_ACTIVE : TEXT_MUTED);
        remotePillLabel.setText(enabled ? ("Remote :" + remotePort) : "Remote");
    }

    private void showRemoteHostingDialog() {
        if (serverService == null || serverService.getCurrentState() != FreeLLMService.State.RUNNING) {
            Toast.makeText(this, "Local router is still starting...", Toast.LENGTH_SHORT).show();
            return;
        }

        serverService.fetchRemoteStatus(status -> {
            if (isFinishing() || isDestroyed()) return;
            presentRemoteHostingDialog(status);
        });
    }

    private void presentRemoteHostingDialog(FreeLLMService.RemoteStatus status) {
        ScrollView scroll = new ScrollView(this);
        LinearLayout container = new LinearLayout(this);
        container.setOrientation(LinearLayout.VERTICAL);
        int pad = dp(20);
        container.setPadding(pad, dp(12), pad, dp(8));
        scroll.addView(container);

        TextView securityNote = new TextView(this);
        securityNote.setText(
            "Exposes ONLY OpenAI-compatible inference routes (/v1, /v1beta, /mcp, /livez) "
            + "protected by your API key. The admin dashboard stays on 127.0.0.1."
        );
        securityNote.setTextColor(TEXT_MUTED);
        securityNote.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        container.addView(securityNote);

        Switch toggle = new Switch(this);
        toggle.setText("Host unified key remotely (0.0.0.0)");
        toggle.setChecked(status.enabled);
        LinearLayout.LayoutParams toggleParams = new LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT,
            LinearLayout.LayoutParams.WRAP_CONTENT
        );
        toggleParams.topMargin = dp(14);
        container.addView(toggle, toggleParams);

        TextView portLabel = new TextView(this);
        portLabel.setText("Remote port (1024-65535)");
        portLabel.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        portLabel.setTextColor(TEXT_MUTED);
        LinearLayout.LayoutParams labelParams = new LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT,
            LinearLayout.LayoutParams.WRAP_CONTENT
        );
        labelParams.topMargin = dp(12);
        container.addView(portLabel, labelParams);

        EditText portInput = new EditText(this);
        portInput.setInputType(InputType.TYPE_CLASS_NUMBER);
        int shownPort = status.port > 0 ? status.port : serverService.getRemotePort();
        portInput.setText(String.valueOf(shownPort));
        container.addView(portInput);

        TextView publicUrlLabel = new TextView(this);
        publicUrlLabel.setText("Public HTTPS URL (optional: Tailscale Funnel, Cloudflare Tunnel, DDNS)");
        publicUrlLabel.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        publicUrlLabel.setTextColor(TEXT_MUTED);
        container.addView(publicUrlLabel, labelParams);

        EditText publicUrlInput = new EditText(this);
        publicUrlInput.setInputType(InputType.TYPE_TEXT_VARIATION_URI);
        publicUrlInput.setHint("https://llm.example.com");
        publicUrlInput.setText(serverService.getSavedPublicUrl());
        container.addView(publicUrlInput);

        List<String> ips = FreeLLMService.getDeviceIpAddresses();
        TextView endpointsView = new TextView(this);
        StringBuilder endpoints = new StringBuilder();
        endpoints.append("Reachable device addresses:\n");
        if (ips.isEmpty()) {
            endpoints.append("- No active LAN/VPN IPv4 interface detected");
        } else {
            for (String ip : ips) {
                String bareIp = ip.split(" ")[0];
                endpoints.append("- http://").append(bareIp).append(":").append(shownPort).append("/v1  ")
                    .append(ip.substring(bareIp.length())).append("\n");
            }
        }
        endpoints.append("\nFor internet access behind mobile/Wi-Fi NAT, run Tailscale Funnel, Cloudflare Tunnel, or router port-forwarding to port ")
            .append(shownPort).append(".");
        endpointsView.setText(endpoints.toString());
        endpointsView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        endpointsView.setTextColor(TEXT_MUTED);
        endpointsView.setPadding(0, dp(10), 0, dp(10));
        container.addView(endpointsView);

        String apiKey = status.unifiedApiKey != null ? status.unifiedApiKey : "";
        TextView keyPreview = new TextView(this);
        keyPreview.setText("Unified Key: " + maskKey(apiKey));
        keyPreview.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        container.addView(keyPreview);

        LinearLayout actionRow = new LinearLayout(this);
        actionRow.setOrientation(LinearLayout.HORIZONTAL);
        LinearLayout.LayoutParams rowParams = new LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT,
            LinearLayout.LayoutParams.WRAP_CONTENT
        );
        rowParams.topMargin = dp(8);

        Button copyKeyBtn = new Button(this);
        copyKeyBtn.setText("Copy Key");
        copyKeyBtn.setEnabled(!apiKey.isEmpty());
        copyKeyBtn.setOnClickListener(v -> copyToClipboard("FreeLLMAPI Unified Key", apiKey));
        actionRow.addView(copyKeyBtn);

        Button copyConfigBtn = new Button(this);
        copyConfigBtn.setText("Copy OpenAI Setup");
        copyConfigBtn.setEnabled(!apiKey.isEmpty());
        copyConfigBtn.setOnClickListener(v -> {
            String baseUrl = resolveBestBaseUrl(publicUrlInput.getText().toString().trim(), ips, parsePortOrDefault(portInput.getText().toString(), shownPort));
            String snippet = "OPENAI_BASE_URL=" + baseUrl + "\nOPENAI_API_KEY=" + apiKey;
            copyToClipboard("FreeLLMAPI OpenAI Config", snippet);
        });
        actionRow.addView(copyConfigBtn);
        container.addView(actionRow, rowParams);

        new AlertDialog.Builder(this)
            .setTitle("Remote Internet Hosting")
            .setView(scroll)
            .setNegativeButton("Cancel", null)
            .setPositiveButton("Apply", (dialog, which) -> {
                boolean enable = toggle.isChecked();
                int targetPort = parsePortOrDefault(portInput.getText().toString(), FreeLLMService.DEFAULT_REMOTE_PORT);
                serverService.savePublicUrl(publicUrlInput.getText().toString());
                serverService.setRemoteHosting(enable, targetPort, updated -> {
                    if (updated.error != null) {
                        Toast.makeText(this, "Remote host error: " + updated.error, Toast.LENGTH_LONG).show();
                    } else {
                        Toast.makeText(
                            this,
                            updated.enabled ? ("Remote /v1 hosting ON (port " + updated.port + ")") : "Remote hosting turned OFF",
                            Toast.LENGTH_SHORT
                        ).show();
                    }
                });
            })
            .show();
    }

    private String resolveBestBaseUrl(String publicUrl, List<String> ips, int port) {
        if (publicUrl != null && !publicUrl.isEmpty()) {
            String clean = publicUrl.endsWith("/") ? publicUrl.substring(0, publicUrl.length() - 1) : publicUrl;
            return clean.endsWith("/v1") ? clean : clean + "/v1";
        }
        if (!ips.isEmpty()) {
            String bareIp = ips.get(0).split(" ")[0];
            return "http://" + bareIp + ":" + port + "/v1";
        }
        return "http://127.0.0.1:" + port + "/v1";
    }

    private static int parsePortOrDefault(String raw, int fallback) {
        try {
            int p = Integer.parseInt(raw.trim());
            return (p >= 1024 && p <= 65535) ? p : fallback;
        } catch (Exception ignored) {
            return fallback;
        }
    }

    private static String maskKey(String key) {
        if (key == null || key.length() < 16) return "(unavailable)";
        return key.substring(0, 14) + "----" + key.substring(key.length() - 4);
    }

    private void copyToClipboard(String label, String text) {
        ClipboardManager clipboard = (ClipboardManager) getSystemService(CLIPBOARD_SERVICE);
        if (clipboard != null) {
            clipboard.setPrimaryClip(ClipData.newPlainText(label, text));
            Toast.makeText(this, label + " copied", Toast.LENGTH_SHORT).show();
        }
    }

    private WebView buildWebView() {
        WebView view = new WebView(this);
        view.setBackgroundColor(BG_COLOR);
        view.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView wv, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (isLocalDashboardUri(uri)) {
                    return false;
                }
                openExternalUri(uri);
                return true;
            }

            @Override
            public void onPageStarted(WebView wv, String url, android.graphics.Bitmap favicon) {
                progressBar.setVisibility(View.VISIBLE);
                errorView.setVisibility(View.GONE);
            }

            @Override
            public void onPageFinished(WebView wv, String url) {
                progressBar.setVisibility(View.GONE);
                loadingView.setVisibility(View.GONE);
                remotePill.setVisibility(View.VISIBLE);
                checkAndDismissSplash();
            }

            @Override
            public void onReceivedError(WebView wv, WebResourceRequest request, WebResourceError error) {
                if (request.isForMainFrame()) {
                    showError("Unable to load dashboard.\n" + error.getDescription());
                }
            }

            @Override
            public void onReceivedHttpError(WebView wv, WebResourceRequest request, WebResourceResponse errorResponse) {
                if (request.isForMainFrame() && errorResponse.getStatusCode() >= 500) {
                    showError("Dashboard returned HTTP " + errorResponse.getStatusCode());
                }
            }
        });

        view.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(
                WebView wv,
                ValueCallback<Uri[]> callback,
                FileChooserParams fileChooserParams
            ) {
                if (filePathCallback != null) {
                    filePathCallback.onReceiveValue(null);
                }
                filePathCallback = callback;
                try {
                    Intent picker = new Intent(Intent.ACTION_GET_CONTENT);
                    picker.addCategory(Intent.CATEGORY_OPENABLE);
                    picker.setType("*/*");
                    if (fileChooserParams.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE) {
                        picker.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                    }
                    startActivityForResult(Intent.createChooser(picker, "Select key files"), FILE_CHOOSER_REQUEST);
                } catch (Exception ex) {
                    filePathCallback = null;
                    return false;
                }
                return true;
            }
        });

        view.addJavascriptInterface(new AndroidExportBridge(), "AndroidExportBridge");
        view.setDownloadListener((url, userAgent, contentDisposition, mimetype, contentLength) -> {
            if (url == null) return;
            String fileName = URLUtil.guessFileName(url, contentDisposition, mimetype);
            if (url.startsWith("blob:")) {
                String safeUrl = JSONObject.quote(url);
                String safeName = JSONObject.quote(fileName);
                String safeMime = JSONObject.quote(mimetype != null ? mimetype : "application/octet-stream");
                String js = "(function(){fetch(" + safeUrl + ").then(function(r){return r.blob();}).then(function(b){"
                    + "var fr=new FileReader();fr.onloadend=function(){var res=String(fr.result||'');"
                    + "var idx=res.indexOf(',');if(idx>=0&&window.AndroidExportBridge){"
                    + "window.AndroidExportBridge.saveDownloadedFile(" + safeName + "," + safeMime + ",res.slice(idx+1));}};"
                    + "fr.readAsDataURL(b);}).catch(function(){});})();";
                view.evaluateJavascript(js, null);
                return;
            }
            openExternalUri(Uri.parse(url));
        });

        WebSettings settings = view.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(true);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        return view;
    }

    public final class AndroidExportBridge {
        @JavascriptInterface
        public void saveDownloadedFile(String rawName, String mimeType, String base64Data) {
            try {
                String fileName = new File(rawName != null ? rawName : "freellmapi-export.json").getName();
                if (fileName.isEmpty() || ".".equals(fileName) || "..".equals(fileName)) {
                    fileName = "freellmapi-export.json";
                }
                byte[] bytes = Base64.decode(base64Data, Base64.DEFAULT);
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    ContentValues values = new ContentValues();
                    values.put(MediaStore.Downloads.DISPLAY_NAME, fileName);
                    values.put(MediaStore.Downloads.MIME_TYPE, mimeType != null ? mimeType : "application/octet-stream");
                    values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS);
                    Uri uri = getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                    if (uri == null) throw new IllegalStateException("Could not create Download entry");
                    try (OutputStream out = getContentResolver().openOutputStream(uri)) {
                        if (out != null) out.write(bytes);
                    }
                } else {
                    File downloads = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS);
                    if (!downloads.exists()) downloads.mkdirs();
                    File outFile = new File(downloads, fileName);
                    try (FileOutputStream out = new FileOutputStream(outFile)) {
                        out.write(bytes);
                    }
                }
                String savedName = fileName;
                runOnUiThread(() -> Toast.makeText(MainActivity.this, "Saved " + savedName + " to Downloads", Toast.LENGTH_LONG).show());
            } catch (Exception e) {
                runOnUiThread(() -> Toast.makeText(MainActivity.this, "Export save failed: " + e.getMessage(), Toast.LENGTH_LONG).show());
            }
        }
    }

    private LinearLayout buildLoadingView() {
        LinearLayout layout = new LinearLayout(this);
        layout.setOrientation(LinearLayout.VERTICAL);
        layout.setGravity(Gravity.CENTER);
        layout.setBackgroundColor(BG_COLOR);
        int pad = dp(24);
        layout.setPadding(pad, pad, pad, pad);

        ImageView logoView = new ImageView(this);
        logoView.setImageResource(R.drawable.ic_logo);
        LinearLayout.LayoutParams logoParams = new LinearLayout.LayoutParams(dp(64), dp(64));
        logoParams.bottomMargin = dp(20);
        layout.addView(logoView, logoParams);

        ProgressBar spinner = new ProgressBar(this);
        spinner.setIndeterminate(true);
        layout.addView(spinner);

        TextView title = new TextView(this);
        title.setText("FreeLLMAPI");
        title.setTextColor(TEXT_PRIMARY);
        title.setTextSize(TypedValue.COMPLEX_UNIT_SP, 20);
        title.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams titleParams = new LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.WRAP_CONTENT,
            LinearLayout.LayoutParams.WRAP_CONTENT
        );
        titleParams.topMargin = dp(16);
        layout.addView(title, titleParams);

        loadingText = new TextView(this);
        loadingText.setText("Starting local LLM router...");
        loadingText.setTextColor(TEXT_MUTED);
        loadingText.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        loadingText.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams subParams = new LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.WRAP_CONTENT,
            LinearLayout.LayoutParams.WRAP_CONTENT
        );
        subParams.topMargin = dp(6);
        layout.addView(loadingText, subParams);

        return layout;
    }

    private LinearLayout buildErrorView() {
        LinearLayout layout = new LinearLayout(this);
        layout.setOrientation(LinearLayout.VERTICAL);
        layout.setGravity(Gravity.CENTER);
        layout.setBackgroundColor(BG_COLOR);
        layout.setVisibility(View.GONE);
        int pad = dp(24);
        layout.setPadding(pad, pad, pad, pad);

        ImageView logoView = new ImageView(this);
        logoView.setImageResource(R.drawable.ic_logo);
        LinearLayout.LayoutParams logoParams = new LinearLayout.LayoutParams(dp(64), dp(64));
        logoParams.bottomMargin = dp(20);
        layout.addView(logoView, logoParams);

        errorText = new TextView(this);
        errorText.setText("Unable to start FreeLLMAPI.");
        errorText.setTextColor(TEXT_PRIMARY);
        errorText.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        errorText.setGravity(Gravity.CENTER);
        layout.addView(errorText, new LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.WRAP_CONTENT,
            LinearLayout.LayoutParams.WRAP_CONTENT
        ));

        Button retryButton = new Button(this);
        retryButton.setText("Retry");
        retryButton.setOnClickListener(v -> handleRetry());
        LinearLayout.LayoutParams btnParams = new LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.WRAP_CONTENT,
            LinearLayout.LayoutParams.WRAP_CONTENT
        );
        btnParams.topMargin = dp(16);
        layout.addView(retryButton, btnParams);

        return layout;
    }

    private void handleRetry() {
        errorView.setVisibility(View.GONE);
        loadingView.setVisibility(View.VISIBLE);
        if (activePort > 0) {
            webView.reload();
        } else if (serverService != null) {
            serverService.retryStart();
        } else {
            startAndBindServerService();
        }
    }

    private void startAndBindServerService() {
        Intent intent = new Intent(this, FreeLLMService.class);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            startForegroundService(intent);
        } else {
            startService(intent);
        }
        serviceBound = bindService(intent, serviceConnection, Context.BIND_AUTO_CREATE);
    }

    @Override
    public void onServerStateChanged(FreeLLMService.State state, int port, String errorMessage) {
        if (isFinishing() || isDestroyed()) return;

        switch (state) {
            case IDLE:
            case STARTING:
                if (!dashboardLoaded) {
                    errorView.setVisibility(View.GONE);
                    loadingView.setVisibility(View.VISIBLE);
                    loadingText.setText("Starting local LLM router...");
                }
                break;
            case RUNNING:
                if (port > 0) {
                    boolean shouldLoad = !dashboardLoaded || activePort != port;
                    activePort = port;
                    if (shouldLoad) {
                        dashboardLoaded = true;
                        loadingText.setText("Loading dashboard...");
                        webView.loadUrl("http://127.0.0.1:" + port + "/models/chat");
                    }
                    if (pendingOpenRemoteDialog) {
                        pendingOpenRemoteDialog = false;
                        showRemoteHostingDialog();
                    }
                }
                break;
            case ERROR:
                dashboardLoaded = false;
                remotePill.setVisibility(View.GONE);
                showError("Unable to start local FreeLLMAPI router.\n\n" + (errorMessage != null ? errorMessage : "Unknown error"));
                break;
        }
    }

    @Override
    public void onRemoteHostChanged(boolean enabled, int remotePort) {
        updateRemotePill(enabled, remotePort);
    }

    private void showError(String message) {
        progressBar.setVisibility(View.GONE);
        loadingView.setVisibility(View.GONE);
        errorText.setText(message);
        errorView.setVisibility(View.VISIBLE);
    }

    private boolean isLocalDashboardUri(Uri uri) {
        if (uri == null) return false;
        String scheme = uri.getScheme();
        String host = uri.getHost();
        if (!"http".equalsIgnoreCase(scheme) || host == null) {
            return false;
        }
        boolean localHost = "127.0.0.1".equals(host) || "localhost".equalsIgnoreCase(host);
        return localHost && (activePort <= 0 || uri.getPort() == activePort);
    }

    private void openExternalUri(Uri uri) {
        if (uri == null) return;
        String scheme = uri.getScheme();
        if (!"https".equalsIgnoreCase(scheme) && !"http".equalsIgnoreCase(scheme)) {
            return;
        }
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, uri));
        } catch (Exception ignored) {
            // No browser available on device.
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == FILE_CHOOSER_REQUEST && filePathCallback != null) {
            Uri[] results = null;
            if (resultCode == RESULT_OK && data != null) {
                if (data.getClipData() != null && data.getClipData().getItemCount() > 0) {
                    int count = data.getClipData().getItemCount();
                    results = new Uri[count];
                    for (int i = 0; i < count; i++) {
                        results[i] = data.getClipData().getItemAt(i).getUri();
                    }
                } else if (data.getData() != null) {
                    results = new Uri[]{data.getData()};
                } else {
                    results = WebChromeClient.FileChooserParams.parseResult(resultCode, data);
                }
            }
            filePathCallback.onReceiveValue(results);
            filePathCallback = null;
            return;
        }
        super.onActivityResult(requestCode, resultCode, data);
    }

    private void applySystemBarInsets(View target) {
        target.setOnApplyWindowInsetsListener((view, insets) -> {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                android.graphics.Insets bars = insets.getInsets(
                    WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout()
                );
                view.setPadding(bars.left, bars.top, bars.right, bars.bottom);
            } else {
                view.setPadding(
                    insets.getSystemWindowInsetLeft(),
                    insets.getSystemWindowInsetTop(),
                    insets.getSystemWindowInsetRight(),
                    insets.getSystemWindowInsetBottom()
                );
            }
            return insets;
        });
    }

    private void registerBackNavigation() {
        if (Build.VERSION.SDK_INT >= 33) {
            backCallback = this::navigateBack;
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                OnBackInvokedDispatcher.PRIORITY_DEFAULT,
                backCallback
            );
        }
    }

    @Override
    public void onBackPressed() {
        if (Build.VERSION.SDK_INT < 33) {
            navigateBack();
        }
    }

    private void navigateBack() {
        if (webView != null && webView.canGoBack()) {
            webView.goBack();
        } else if (Build.VERSION.SDK_INT >= 33) {
            finish();
        } else {
            super.onBackPressed();
        }
    }

    private void requestNotificationPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT >= 33) {
            if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, NOTIFICATION_PERM_REQUEST);
            }
        }
    }

    private int dp(int value) {
        return Math.round(TypedValue.applyDimension(
            TypedValue.COMPLEX_UNIT_DIP,
            value,
            getResources().getDisplayMetrics()
        ));
    }

    @Override
    protected void onDestroy() {
        if (splashAnimator != null) {
            splashAnimator.cancel();
            splashAnimator = null;
        }
        if (Build.VERSION.SDK_INT >= 33 && backCallback != null) {
            getOnBackInvokedDispatcher().unregisterOnBackInvokedCallback(backCallback);
        }
        if (serverService != null) {
            serverService.removeListener(this);
            serverService = null;
        }
        if (serviceBound) {
            unbindService(serviceConnection);
            serviceBound = false;
        }
        if (filePathCallback != null) {
            filePathCallback.onReceiveValue(null);
            filePathCallback = null;
        }
        if (webView != null) {
            webView.destroy();
        }
        super.onDestroy();
    }
}
