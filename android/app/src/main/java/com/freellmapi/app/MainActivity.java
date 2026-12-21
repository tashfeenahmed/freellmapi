package com.freellmapi.app;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.SharedPreferences;
import android.os.Build;
import android.os.Bundle;
import android.text.InputType;
import android.view.Gravity;
import android.view.View;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.EditText;
import android.window.OnBackInvokedCallback;

import java.net.URI;

public class MainActivity extends Activity {
    private static final String GATEWAY_URL = "gateway_url";

    private WebView webView;
    private ProgressBar progressBar;
    private LinearLayout errorView;
    private TextView errorText;
    private OnBackInvokedCallback backCallback;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        webView = new WebView(this);
        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                view.loadUrl(request.getUrl().toString());
                return true;
            }

            @Override
            public void onPageStarted(WebView view, String url, android.graphics.Bitmap favicon) {
                progressBar.setVisibility(View.VISIBLE);
                errorView.setVisibility(View.GONE);
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                progressBar.setVisibility(View.GONE);
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request,
                                        android.webkit.WebResourceError error) {
                if (request.isForMainFrame()) {
                    showPageError(error.getDescription());
                }
            }

            @Override
            public void onReceivedHttpError(WebView view, WebResourceRequest request,
                                            android.webkit.WebResourceResponse errorResponse) {
                if (request.isForMainFrame()) {
                    showPageError("HTTP " + errorResponse.getStatusCode());
                }
            }
        });

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);

        FrameLayout frameLayout = new FrameLayout(this);
        frameLayout.addView(webView, new FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.MATCH_PARENT,
            FrameLayout.LayoutParams.MATCH_PARENT
        ));

        progressBar = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
        progressBar.setIndeterminate(true);
        progressBar.setVisibility(View.GONE);
        FrameLayout.LayoutParams progressParams = new FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.MATCH_PARENT,
            12
        );
        progressParams.gravity = Gravity.TOP;
        frameLayout.addView(progressBar, progressParams);

        errorView = new LinearLayout(this);
        errorView.setOrientation(LinearLayout.VERTICAL);
        errorView.setGravity(Gravity.CENTER);
        errorView.setVisibility(View.GONE);
        errorText = new TextView(this);
        errorText.setText("Unable to load the gateway.");
        errorText.setGravity(Gravity.CENTER);
        Button retryButton = new Button(this);
        retryButton.setText("Retry");
        retryButton.setOnClickListener(view -> webView.reload());
        errorView.addView(errorText);
        errorView.addView(retryButton);
        frameLayout.addView(errorView, new FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.MATCH_PARENT,
            FrameLayout.LayoutParams.MATCH_PARENT
        ));

        Button gatewayButton = new Button(this);
        gatewayButton.setText("Gateway");
        gatewayButton.setTextSize(12);
        gatewayButton.setOnClickListener(view -> showGatewayDialog());
        FrameLayout.LayoutParams buttonParams = new FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.WRAP_CONTENT,
            FrameLayout.LayoutParams.WRAP_CONTENT
        );
        buttonParams.gravity = Gravity.TOP | Gravity.END;
        buttonParams.topMargin = 24;
        buttonParams.rightMargin = 24;
        frameLayout.addView(gatewayButton, buttonParams);
        setContentView(frameLayout);

        String gatewayUrl = getPreferences(MODE_PRIVATE).getString(GATEWAY_URL, "");
        if (gatewayUrl.isEmpty()) {
            showGatewayDialog();
        } else {
            webView.loadUrl(gatewayUrl);
        }

        if (Build.VERSION.SDK_INT >= 33) {
            backCallback = this::navigateBack;
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                android.window.OnBackInvokedDispatcher.PRIORITY_DEFAULT,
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

    @Override
    protected void onDestroy() {
        if (Build.VERSION.SDK_INT >= 33 && backCallback != null) {
            getOnBackInvokedDispatcher().unregisterOnBackInvokedCallback(backCallback);
        }
        webView.destroy();
        super.onDestroy();
    }

    private void navigateBack() {
        if (webView.canGoBack()) {
            webView.goBack();
        } else if (Build.VERSION.SDK_INT >= 33) {
            finish();
        } else {
            super.onBackPressed();
        }
    }

    private void showPageError(CharSequence description) {
        progressBar.setVisibility(View.GONE);
        errorText.setText("Unable to load the gateway.\n" + description);
        errorView.setVisibility(View.VISIBLE);
    }

    private void showGatewayDialog() {
        final EditText input = new EditText(this);
        input.setInputType(InputType.TYPE_TEXT_VARIATION_URI);
        input.setHint("https://gateway.example.com");

        SharedPreferences prefs = getPreferences(MODE_PRIVATE);
        input.setText(prefs.getString(GATEWAY_URL, ""));

        new AlertDialog.Builder(this)
            .setTitle("FreeLLMAPI gateway")
            .setMessage("Enter the HTTPS URL of the gateway you control.")
            .setView(input)
            .setCancelable(false)
            .setPositiveButton("Open", (dialog, which) -> {
                String value = input.getText().toString().trim();
                if (!isValidHttpsUrl(value)) {
                    showGatewayDialog();
                    return;
                }
                prefs.edit().putString(GATEWAY_URL, value).apply();
                webView.loadUrl(value);
            })
            .show();
    }

    private boolean isValidHttpsUrl(String value) {
        try {
            URI uri = URI.create(value);
            return "https".equalsIgnoreCase(uri.getScheme())
                && uri.getHost() != null
                && uri.getUserInfo() == null;
        } catch (Exception exception) {
            return false;
        }
    }
}
