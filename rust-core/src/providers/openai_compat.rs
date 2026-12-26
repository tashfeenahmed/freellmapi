//! OpenAI-compatible provider adapter
//!
//! Implements the `/chat/completions` and `/models` endpoints that the majority
//! of FreeLLMAPI's providers expose in OpenAI's wire format. Provider-specific
//! quirks are layered on top by subclasses in the TypeScript implementation;
//! this adapter covers the shared behaviour only.

use async_trait::async_trait;
use bytes::Bytes;
use chrono::{DateTime, Utc};
use futures::stream::{self, Stream, StreamExt};
use reqwest::{Client, StatusCode};
use std::collections::HashMap;
use std::time::Duration;

use crate::domain::{
    AuthType, ChatCompletionChunk, ChatCompletionResponse, ErrorCategory, ErrorClassification,
    KeyValidationResult, Provider, ProviderCapabilities, ProviderId, QuotaMetric, QuotaObservation,
    QuotaSource,
};
use crate::providers::{ProviderAdapter, ProviderRequest, ProviderResponse, ProviderStream};
use crate::providers::spec::{AuthStyle, ProviderSpec};

/// OpenAI-compatible provider adapter
pub struct OpenAiCompatAdapter {
    provider: Provider,
    client: Client,
    base_url: String,
    extra_headers: HashMap<String, String>,
}

impl OpenAiCompatAdapter {
    /// Build an adapter.
    ///
    /// Returns an error rather than panicking: `Client::builder().build()` can
    /// fail on a broken TLS configuration or an invalid proxy environment, and a
    /// library must not take the process down for that.
    pub fn new(
        provider_id: ProviderId,
        name: impl Into<String>,
        base_url: impl Into<String>,
    ) -> Result<Self, Box<dyn std::error::Error>> {
        let name = name.into();
        let base_url = base_url.into();

        let provider = Provider::new(provider_id, name)
            .with_capabilities(ProviderCapabilities {
                chat: true,
                streaming: true,
                tools: true,
                vision: false,
                embeddings: false,
                media: false,
                keyless: false,
                quota_probe: false,
                key_validation: true,
                key_polling: true,
            })
            .with_base_url(base_url.clone())
            .with_timeout(60000);

        let client = Client::builder()
            .timeout(Duration::from_millis(provider.timeout_ms))
            .build()
            .map_err(|e| format!("failed to build HTTP client for {base_url}: {e}"))?;

        Ok(Self { provider, client, base_url, extra_headers: HashMap::new() })
    }

    /// Build an adapter from a catalog entry.
    ///
    /// Everything the adapter needs comes from the spec: capabilities, timeout,
    /// static headers and authentication style. Nothing is hardcoded here, so a
    /// provider cannot silently acquire capabilities its protocol does not have.
    pub fn from_spec(spec: &ProviderSpec) -> Result<Self, Box<dyn std::error::Error>> {
        let auth = match spec.auth {
            AuthStyle::Keyless => AuthenticationRequirements {
                auth_type: AuthType::None,
                required: false,
                header_name: None,
                key_format: None,
            },
            AuthStyle::ApiKeyHeader => AuthenticationRequirements {
                auth_type: AuthType::ApiKey,
                required: true,
                header_name: Some("x-api-key".to_string()),
                key_format: None,
            },
            AuthStyle::XGoogApiKey => AuthenticationRequirements {
                auth_type: AuthType::ApiKey,
                required: true,
                header_name: Some("x-goog-api-key".to_string()),
                key_format: None,
            },
            AuthStyle::Bearer | AuthStyle::Custom => AuthenticationRequirements {
                auth_type: AuthType::Bearer,
                required: !spec.keyless,
                header_name: None,
                key_format: None,
            },
        };

        let provider = Provider::new(ProviderId::Custom(spec.id.to_string()), spec.name)
            .with_capabilities(spec.capabilities)
            .with_base_url(spec.base_url.to_string())
            .with_timeout(spec.timeout_ms)
            .with_auth(auth);

        let client = Client::builder()
            .timeout(Duration::from_millis(provider.timeout_ms))
            .build()
            .map_err(|e| format!("failed to build HTTP client for {}: {e}", spec.base_url))?;

        let extra_headers = spec
            .extra_headers
            .iter()
            .map(|(k, v)| ((*k).to_string(), (*v).to_string()))
            .collect();

        Ok(Self {
            provider,
            client,
            base_url: spec.base_url.to_string(),
            extra_headers,
        })
    }

    /// Add a static header sent on every request (e.g. `HTTP-Referer` for OpenRouter).
    pub fn with_extra_header(mut self, key: impl Into<String>, value: impl Into<String>) -> Self {
        self.extra_headers.insert(key.into(), value.into());
        self
    }

    /// Override the request timeout.
    pub fn with_timeout(mut self, timeout_ms: u64) -> Self {
        self.provider = self.provider.with_timeout(timeout_ms);
        self
    }

    fn completions_url(&self) -> String {
        format!("{}/chat/completions", self.base_url.trim_end_matches('/'))
    }

    fn models_url(&self) -> String {
        format!("{}/models", self.base_url.trim_end_matches('/'))
    }

    /// Build the JSON request body for `/chat/completions`.
    fn build_body(&self, request: &ProviderRequest) -> serde_json::Value {
        let mut body = serde_json::json!({
            "model": request.model_id,
            "messages": request.request.messages,
            "stream": request.request.stream.unwrap_or(false),
        });

        // Optional sampling parameters are only emitted when the caller set
        // them, so providers do not receive nulls they may reject.
        if let Some(v) = request.request.temperature {
            body["temperature"] = serde_json::json!(v);
        }
        if let Some(v) = request.request.max_tokens {
            body["max_tokens"] = serde_json::json!(v);
        }
        if let Some(v) = request.request.top_p {
            body["top_p"] = serde_json::json!(v);
        }
        // `request` is a shared reference here, so these are serialized by
        // reference rather than moved out.
        if let Some(v) = &request.request.stop {
            body["stop"] = serde_json::to_value(v).unwrap_or(serde_json::Value::Null);
        }
        if let Some(v) = &request.request.tools {
            body["tools"] = serde_json::to_value(v).unwrap_or(serde_json::Value::Null);
        }
        if let Some(v) = &request.request.tool_choice {
            body["tool_choice"] = serde_json::to_value(v).unwrap_or(serde_json::Value::Null);
        }
        if let Some(v) = request.request.parallel_tool_calls {
            body["parallel_tool_calls"] = serde_json::json!(v);
        }

        // Provider-specific options are merged last so they win.
        if let serde_json::Value::Object(obj) = &mut body {
            for (key, value) in &request.request.provider_options {
                obj.insert(key.clone(), value.clone());
            }
        }

        body
    }

    fn apply_auth(
        &self,
        mut builder: reqwest::RequestBuilder,
        api_key: &str,
    ) -> reqwest::RequestBuilder {
        match self.provider.auth.auth_type {
            AuthType::Bearer => {
                builder = builder.header("Authorization", format!("Bearer {}", api_key));
            }
            // Both place the raw key in a single header. `header_name` is set
            // by the provider definition; the fallback covers providers that
            // did not declare one.
            AuthType::ApiKey | AuthType::Custom => {
                let header = self
                    .provider
                    .auth
                    .header_name
                    .clone()
                    .unwrap_or_else(|| "Authorization".to_string());
                builder = builder.header(header.as_str(), api_key);
            }
            AuthType::None => {}
        }

        for (key, value) in &self.extra_headers {
            builder = builder.header(key.as_str(), value.as_str());
        }

        builder
    }

    async fn post_completions(
        &self,
        request: &ProviderRequest,
    ) -> Result<reqwest::Response, ErrorClassification> {
        let body = self.build_body(request);

        let builder = self
            .client
            .post(self.completions_url())
            .header("Content-Type", "application/json")
            .json(&body);

        let builder = self.apply_auth(builder, &request.api_key);

        builder.send().await.map_err(|e| {
            ErrorClassification::new(
                ErrorCategory::NetworkError,
                format!("Request to {} failed: {}", self.provider.name, e),
            )
        })
    }

    /// Map an HTTP status + body onto the shared error taxonomy.
    fn classify_http_error(&self, status: StatusCode, body: &str) -> ErrorClassification {
        let code = status.as_u16();
        let category = match code {
            401 | 403 => ErrorCategory::AuthenticationFailed,
            402 => ErrorCategory::QuotaExhausted,
            404 => ErrorCategory::NotFound,
            409 => ErrorCategory::Conflict,
            429 => ErrorCategory::RateLimit,
            400..=499 => ErrorCategory::ClientError,
            _ => ErrorCategory::ServerError,
        };

        let mut error = ErrorClassification::new(
            category,
            format!("{} returned HTTP {}: {}", self.provider.name, status, body),
        )
        .with_status_code(code);

        // Rate limits are retryable but must respect the provider's cooldown.
        if code == 429 {
            error = error.with_retryable(true).with_cooldown(60000);
        }

        error
    }

    /// Read OpenAI-style rate-limit headers into quota observations.
    ///
    /// Takes the response rather than a header map so the concrete header type
    /// never has to be named here.
    fn extract_quota(
        response: &reqwest::Response,
        request: &ProviderRequest,
    ) -> Vec<QuotaObservation> {
        let headers = response.headers();

        let read_u64 = |name: &str| -> Option<u64> {
            headers
                .get(name)
                .and_then(|v| v.to_str().ok())
                .and_then(|s| s.trim().parse::<u64>().ok())
        };

        let limit = read_u64("x-ratelimit-limit-requests");
        let remaining = read_u64("x-ratelimit-remaining-requests");

        // Without at least one of the two there is nothing meaningful to record.
        if limit.is_none() && remaining.is_none() {
            return vec![];
        }

        let reset_at = headers
            .get("x-ratelimit-reset-requests")
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.trim().parse::<DateTime<Utc>>().ok());

        let mut observation =
            QuotaObservation::new(request.provider_id.clone(), QuotaMetric::RequestsPerMinute)
                .with_source(QuotaSource::ProviderReported)
                .with_status_code(200);

        if !request.model_id.is_empty() {
            observation = observation.with_model(request.model_id.clone());
        }
        if let Some(limit) = limit {
            observation = observation.with_limit(limit);
        }
        if let Some(remaining) = remaining {
            observation = observation.with_remaining(remaining);
        }
        if let Some(reset_at) = reset_at {
            observation = observation.with_reset_at(reset_at);
        }

        vec![observation]
    }
}

#[async_trait]
impl ProviderAdapter for OpenAiCompatAdapter {
    fn provider_id(&self) -> &str {
        self.provider.id.as_str()
    }

    fn provider(&self) -> &Provider {
        &self.provider
    }

    async fn validate_key(
        &self,
        api_key: &str,
    ) -> Result<KeyValidationResult, ErrorClassification> {
        let builder = self.client.get(self.models_url()).header("Content-Type", "application/json");
        let builder = self.apply_auth(builder, api_key);

        let response = builder.send().await.map_err(|e| {
            ErrorClassification::new(
                ErrorCategory::NetworkError,
                format!("Key validation request failed: {}", e),
            )
        })?;

        let status = response.status();
        if status.is_success() {
            return Ok(KeyValidationResult::valid());
        }

        // A non-2xx from /models means the key itself was rejected.
        let body = response.text().await.unwrap_or_default();
        Ok(KeyValidationResult::invalid(format!("Key rejected (HTTP {}): {}", status, body)))
    }

    async fn chat_completion(
        &self,
        request: ProviderRequest,
    ) -> Result<ProviderResponse, ErrorClassification> {
        let response = self.post_completions(&request).await?;

        let status = response.status();

        if !status.is_success() {
            let body = response.text().await.unwrap_or_default();
            return Err(self.classify_http_error(status, &body));
        }

        let quota_observations = Self::extract_quota(&response, &request);

        let parsed: ChatCompletionResponse = response.json().await.map_err(|e| {
            ErrorClassification::new(
                ErrorCategory::ParseError,
                format!("Failed to parse completion response: {}", e),
            )
        })?;

        Ok(ProviderResponse {
            response: parsed,
            provider_id: request.provider_id.clone(),
            model_id: request.model_id.clone(),
            quota_observations,
        })
    }

    async fn stream_chat_completion(
        &self,
        request: ProviderRequest,
    ) -> Result<ProviderStream, ErrorClassification> {
        let response = self.post_completions(&request).await?;

        let status = response.status();
        if !status.is_success() {
            let body = response.text().await.unwrap_or_default();
            return Err(self.classify_http_error(status, &body));
        }

        let decoder = SseDecoder::new(response.bytes_stream());
        let stream = stream::unfold(decoder, |mut decoder| async move {
            let item = decoder.next_chunk().await;
            item.map(|chunk| (chunk, decoder))
        });

        Ok(Box::pin(stream))
    }

    async fn list_models(&self, api_key: &str) -> Result<Vec<String>, ErrorClassification> {
        let builder = self.client.get(self.models_url());
        let builder = self.apply_auth(builder, api_key);

        let response = builder.send().await.map_err(|e| {
            ErrorClassification::new(
                ErrorCategory::NetworkError,
                format!("Model listing request failed: {}", e),
            )
        })?;

        let status = response.status();
        if !status.is_success() {
            let body = response.text().await.unwrap_or_default();
            return Err(self.classify_http_error(status, &body));
        }

        let json: serde_json::Value = response.json().await.map_err(|e| {
            ErrorClassification::new(
                ErrorCategory::ParseError,
                format!("Failed to parse model list: {}", e),
            )
        })?;

        let models = json
            .get("data")
            .and_then(|d| d.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|m| m.get("id").and_then(|id| id.as_str()).map(String::from))
                    .collect()
            })
            .unwrap_or_default();

        Ok(models)
    }
}

// ---------------------------------------------------------------------------
// Server-sent events decoding
// ---------------------------------------------------------------------------

/// One classified SSE line.
enum SseLine {
    Data(String),
    Ignore,
}

fn classify_sse_line(line: &str) -> SseLine {
    match line.strip_prefix("data:") {
        Some(rest) => SseLine::Data(rest.trim().to_string()),
        None => SseLine::Ignore,
    }
}

fn parse_sse_chunk(payload: &str) -> Result<ChatCompletionChunk, ErrorClassification> {
    serde_json::from_str::<ChatCompletionChunk>(payload).map_err(|e| {
        ErrorClassification::new(ErrorCategory::ParseError, format!("Invalid SSE chunk: {}", e))
    })
}

/// Incremental SSE decoder.
///
/// Providers flush at arbitrary byte boundaries, so a single `data:` payload can
/// span several network chunks. The decoder keeps a pending buffer and only
/// emits once it has seen a full line.
struct SseDecoder<S> {
    inner: S,
    pending: String,
}

impl<S> SseDecoder<S>
where
    S: Stream<Item = Result<Bytes, reqwest::Error>> + Unpin,
{
    fn new(inner: S) -> Self {
        Self { inner, pending: String::new() }
    }

    async fn next_chunk(&mut self) -> Option<Result<ChatCompletionChunk, ErrorClassification>> {
        loop {
            // Emit any complete line already buffered.
            if let Some(idx) = self.pending.find('\n') {
                let raw: String = self.pending.drain(..=idx).collect();
                let line = raw.trim_end().to_string();
                match classify_sse_line(&line) {
                    SseLine::Ignore => continue,
                    SseLine::Data(payload) => {
                        if payload == "[DONE]" {
                            return None;
                        }
                        return Some(parse_sse_chunk(&payload));
                    }
                }
            }

            match self.inner.next().await {
                Some(Ok(bytes)) => {
                    self.pending.push_str(&String::from_utf8_lossy(&bytes));
                }
                Some(Err(e)) => {
                    return Some(Err(ErrorClassification::new(
                        ErrorCategory::NetworkError,
                        format!("Stream read failed: {}", e),
                    )));
                }
                None => {
                    // Flush a trailing line that had no terminating newline.
                    if self.pending.is_empty() {
                        return None;
                    }
                    let raw = std::mem::take(&mut self.pending);
                    let line = raw.trim_end().to_string();
                    return match classify_sse_line(&line) {
                        SseLine::Ignore => None,
                        SseLine::Data(payload) if payload == "[DONE]" => None,
                        SseLine::Data(payload) => Some(parse_sse_chunk(&payload)),
                    };
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures::stream;

    fn bytes_stream(
        chunks: Vec<String>,
    ) -> impl Stream<Item = Result<Bytes, reqwest::Error>> + Unpin {
        stream::iter(chunks.into_iter().map(|s| Ok(Bytes::from(s))))
    }

    fn sample_chunk(id: &str, content: &str) -> String {
        format!(
            r#"{{"id":"{}","object":"chat.completion.chunk","created":1,"model":"m","choices":[{{"index":0,"delta":{{"content":"{}"}},"finish_reason":null}}]}}"#,
            id, content
        )
    }

    #[tokio::test]
    async fn decodes_a_single_complete_line() {
        let payload = sample_chunk("c1", "hello");
        let raw = format!("data: {}\n\n", payload);
        let mut decoder = SseDecoder::new(bytes_stream(vec![raw]));

        let item = decoder.next_chunk().await.expect("one chunk");
        let chunk = item.expect("chunk parses");
        assert_eq!(chunk.id, "c1");
        assert_eq!(chunk.choices[0].delta.content.as_deref(), Some("hello"));
        assert!(decoder.next_chunk().await.is_none());
    }

    #[tokio::test]
    async fn decodes_a_payload_split_across_network_chunks() {
        let payload = sample_chunk("c2", "world");
        let raw = format!("data: {}\n\n", payload);
        let (first, second) = raw.split_at(raw.len() / 2);

        let mut decoder =
            SseDecoder::new(bytes_stream(vec![first.to_string(), second.to_string()]));

        let item = decoder.next_chunk().await.expect("one chunk");
        let chunk = item.expect("chunk parses");
        assert_eq!(chunk.id, "c2");
        assert_eq!(chunk.choices[0].delta.content.as_deref(), Some("world"));
    }

    #[tokio::test]
    async fn stops_at_done_sentinel() {
        let mut decoder = SseDecoder::new(bytes_stream(vec!["data: [DONE]\n\n".to_string()]));
        assert!(decoder.next_chunk().await.is_none());
    }

    #[tokio::test]
    async fn ignores_non_data_lines() {
        let payload = sample_chunk("c3", "x");
        let raw = format!(": comment\nevent: message\nretry: 100\ndata: {}\n\n", payload);
        let mut decoder = SseDecoder::new(bytes_stream(vec![raw]));
        let chunk = decoder.next_chunk().await.expect("chunk").expect("parses");
        assert_eq!(chunk.id, "c3");
    }

    #[tokio::test]
    async fn surfaces_a_parse_error_for_malformed_json() {
        let mut decoder = SseDecoder::new(bytes_stream(vec!["data: {not json}\n\n".to_string()]));
        let err = decoder.next_chunk().await.expect("an error").expect_err("is an error");
        assert_eq!(err.category, ErrorCategory::ParseError);
    }
}
