package com.freellmapi.app;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.SharedPreferences;
import android.os.Bundle;
import android.text.InputType;
import android.view.Gravity;
import android.widget.Button;
import android.widget.FrameLayout;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.EditText;

import java.net.URI;

public class MainActivity extends Activity {
    private static final String PREFS = "freellmapi";
    private static final String GATEWAY_URL = "gateway_url";

    private WebView webView;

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
    }

    @Override
    public void onBackPressed() {
        if (webView.canGoBack()) {
            webView.goBack();
        } else {
            super.onBackPressed();
        }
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
                && uri.getRawQuery() == null
                && uri.getRawFragment() == null;
        } catch (Exception exception) {
            return false;
        }
    }
}
