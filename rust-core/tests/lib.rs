//! Public-API integration tests.
//!
//! These exercise the crate exactly as an external consumer would: through the
//! re-exported types and [`EngineApi`], with a stub provider standing in for a
//! real vendor so no network access or provider quota is consumed.

use std::sync::Arc;

use freellmapi_core::domain::{
    AuthType, ChatCompletionRequest, ChatMessage, ErrorCategory, ErrorClassification, MessageRole,
    ModelCapabilities, ModelId, ModelState, Provider, ProviderCapabilities, ProviderId,
    QuotaMetric, QuotaObservation, QuotaState, RetryPolicy,
};
use freellmapi_core::interfaces::{EngineApi, EngineConfig};
use freellmapi_core::providers::{
    OpenAiCompatAdapter, ProviderAdapter, ProviderRegistry, ProviderRequest, ProviderResponse,
};
use freellmapi_core::services::{
    FallbackConfig, FallbackOrchestrator, QuotaService, RateLimitConfig, RateLimitService, Router,
    RoutingStrategy,
};
use async_trait::async_trait;

/// A provider double that never touches the network.
struct StubProvider {
    id: &'static str,
    model: &'static str,
    calls: std::sync::atomic::AtomicU32,
}

impl StubProvider {
    fn new(id: &'static str, model: &'static str) -> Self {
        Self {
            id,
            model,
            calls: std::sync::atomic::AtomicU32::new(0),
        }
    }

    fn calls(&self) -> u32 {
        self.calls.load(std::sync::atomic::Ordering::SeqCst)
    }
}

#[async_trait]
impl ProviderAdapter for StubProvider {
    fn provider_id(&self) -> &str {
        self.id
    }

    fn provider(&self) -> &Provider {
        // The metadata is only read for capability checks in these tests.
        static METADATA: std::sync::OnceLock<Provider> = std::sync::OnceLock::new();
        METADATA.get_or_init(|| {
            Provider::new(ProviderId::Custom("stub".to_string()), "Stub")
                .with_capabilities(ProviderCapabilities {
                    chat: true,
                    streaming: true,
                    tools: true,
                    ..Default::default()
                })
                .with_base_url("https://stub.invalid/v1")
        })
    }

    async fn validate_key(
        &self,
        _api_key: &str,
    ) -> Result<freellmapi_core::domain::KeyValidationResult, ErrorClassification> {
        Ok(freellmapi_core::domain::KeyValidationResult::valid())
    }

    async fn chat_completion(
        &self,
        request: ProviderRequest,
    ) -> Result<ProviderResponse, ErrorClassification> {
        self.calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);

        Ok(ProviderResponse {
            response: freellmapi_core::domain::ChatCompletionResponse {
                id: format!("stub-{}", self.calls()),
                object: "chat.completion".to_string(),
                created: 0,
                model: request.model_id.clone(),
                choices: vec![freellmapi_core::domain::Choice {
                    index: 0,
                    message: ChatMessage::assistant(format!("echo: {}", self.model)),
                    finish_reason: Some("stop".to_string()),
                }],
                usage: Some(freellmapi_core::domain::Usage {
                    prompt_tokens: 1,
                    completion_tokens: 2,
                    total_tokens: 3,
                }),
                routed_via: None,
            },
            provider_id: request.provider_id.clone(),
            model_id: request.model_id.clone(),
            quota_observations: vec![],
        })
    }

    async fn stream_chat_completion(
        &self,
        _request: ProviderRequest,
    ) -> Result<freellmapi_core::providers::ProviderStream, ErrorClassification> {
        Err(ErrorClassification::new(
            ErrorCategory::InternalError,
            "stub does not stream",
        ))
    }
}

fn request(model: &str) -> ChatCompletionRequest {
    ChatCompletionRequest::new(model, vec![ChatMessage::user("hello")])
}

// ---------------------------------------------------------------------------
// Domain
// ---------------------------------------------------------------------------

#[test]
fn chat_message_constructors_set_the_role() {
    assert_eq!(ChatMessage::system("s").role, MessageRole::System);
    assert_eq!(ChatMessage::user("u").role, MessageRole::User);
    assert_eq!(ChatMessage::assistant("a").role, MessageRole::Assistant);
    assert_eq!(ChatMessage::tool("t", "call-1").role, MessageRole::Tool);
    assert_eq!(
        ChatMessage::tool("t", "call-1").tool_call_id.as_deref(),
        Some("call-1")
    );
}

#[test]
fn message_role_serializes_as_openai_wire_value() {
    let json = serde_json::to_value(MessageRole::Assistant).expect("serializes");
    assert_eq!(json, serde_json::Value::String("assistant".to_string()));
    assert_eq!(MessageRole::Assistant.as_str(), "assistant");
}

#[test]
fn request_builder_accumulates_messages_and_options() {
    let req = ChatCompletionRequest::new("gpt-4", vec![ChatMessage::system("be brief")])
        .add_message(ChatMessage::user("hi"))
        .with_temperature(0.7)
        .with_max_tokens(256)
        .with_top_p(0.9)
        .with_stream(true)
        .with_provider_option("reasoning_effort", serde_json::json!("low"));

    assert_eq!(req.model, "gpt-4");
    assert_eq!(req.messages.len(), 2);
    assert_eq!(req.temperature, Some(0.7));
    assert_eq!(req.max_tokens, Some(256));
    assert_eq!(req.top_p, Some(0.9));
    assert_eq!(req.stream, Some(true));
    assert_eq!(
        req.provider_options.get("reasoning_effort"),
        Some(&serde_json::json!("low"))
    );
}

#[test]
fn request_context_builders_are_chainable() {
    let context = freellmapi_core::domain::RequestContext::new()
        .with_client_ip("203.0.113.9")
        .with_user_agent("pytest/1.0")
        .with_api_key_id("key-abc")
        .with_provider_preference("stub")
        .with_model_preference("gpt-4");

    assert_eq!(context.client_ip.as_deref(), Some("203.0.113.9"));
    assert_eq!(context.client_user_agent.as_deref(), Some("pytest/1.0"));
    assert_eq!(context.api_key_id.as_deref(), Some("key-abc"));
    assert_eq!(context.provider_preference.as_deref(), Some("stub"));
    assert_eq!(context.model_preference.as_deref(), Some("gpt-4"));
}

#[test]
fn provider_id_display_is_stable() {
    assert_eq!(ProviderId::OpenAiCompat.to_string(), "openai-compat");
    assert_eq!(
        ProviderId::Custom("my-provider".to_string()).to_string(),
        "my-provider"
    );
}

#[test]
fn provider_capability_predicates_reflect_their_flags() {
    let provider = Provider::new(ProviderId::OpenAiCompat, "OpenAI")
        .with_capabilities(ProviderCapabilities {
            chat: true,
            streaming: true,
            tools: false,
            ..Default::default()
        })
        .with_base_url("https://api.openai.com/v1")
        .with_timeout(30_000);

    assert!(provider.supports_chat());
    assert!(provider.supports_streaming());
    assert!(!provider.supports_tools());
    assert!(!provider.is_keyless());
    assert_eq!(provider.base_url.as_deref(), Some("https://api.openai.com/v1"));
    assert_eq!(provider.timeout_ms, 30_000);
}

#[test]
fn model_state_drives_availability() {
    let active = freellmapi_core::domain::Model::new(
        ModelId::new("openai", "gpt-4"),
        "GPT-4",
    )
    .with_context_window(8192)
    .with_max_output_tokens(4096)
    .with_capabilities(ModelCapabilities {
        chat: true,
        streaming: true,
        ..Default::default()
    });

    assert_eq!(active.display_name(), "GPT-4");
    assert_eq!(active.context_window(), Some(8192));
    assert!(active.capabilities().chat);
    assert!(active.is_available());

    let retired = active.with_state(ModelState::Retired);
    assert!(!retired.is_available());
}

// ---------------------------------------------------------------------------
// Error classification and retry
// ---------------------------------------------------------------------------

#[test]
fn server_side_errors_are_retryable_by_default() {
    for category in [
        ErrorCategory::ServerError,
        ErrorCategory::Timeout,
        ErrorCategory::NetworkError,
    ] {
        let error = ErrorClassification::new(category.clone(), "boom");
        assert!(error.is_retryable(), "{:?} should be retryable", category);
    }
}

#[test]
fn client_side_errors_are_not_retryable_by_default() {
    for category in [
        ErrorCategory::AuthenticationFailed,
        ErrorCategory::NotFound,
        ErrorCategory::ClientError,
    ] {
        let error = ErrorClassification::new(category.clone(), "nope");
        assert!(!error.is_retryable(), "{:?} should not retry", category);
    }
}

#[test]
fn error_classification_carries_status_and_cooldown() {
    let error = ErrorClassification::new(ErrorCategory::RateLimit, "slow down")
        .with_status_code(429)
        .with_retryable(true)
        .with_cooldown(5_000);

    assert_eq!(error.status_code, Some(429));
    assert_eq!(
        error.cooldown_duration(),
        Some(std::time::Duration::from_millis(5_000))
    );
}

#[test]
fn retry_policy_backs_off_exponentially_without_jitter() {
    let policy = RetryPolicy::default().without_jitter();

    assert_eq!(policy.delay_for_attempt(1), 1_000);
    assert_eq!(policy.delay_for_attempt(2), 2_000);
    assert_eq!(policy.delay_for_attempt(3), 4_000);
    // Capped by max_delay_ms.
    assert_eq!(policy.delay_for_attempt(20), 30_000);
}

#[test]
fn retry_policy_stops_after_max_attempts() {
    let policy = RetryPolicy::new(3);
    assert!(policy.should_retry(0));
    assert!(policy.should_retry(2));
    assert!(!policy.should_retry(3));
}

// ---------------------------------------------------------------------------
// Quota
// ---------------------------------------------------------------------------

#[test]
fn quota_state_tracks_limit_and_headroom() {
    let quota = QuotaState::new(QuotaMetric::RequestsPerMinute)
        .with_limit(1_000)
        .with_remaining(250);

    assert_eq!(quota.limit, Some(1_000));
    assert_eq!(quota.remaining, Some(250));
    assert_eq!(quota.headroom(), Some(250));
    assert!(!quota.is_exhausted());
}

#[test]
fn quota_state_reports_exhaustion() {
    let quota = QuotaState::new(QuotaMetric::TokensPerDay).with_limit(10).with_remaining(0);
    assert!(quota.is_exhausted());
}

#[tokio::test]
async fn quota_service_returns_the_latest_observation() {
    let service = QuotaService::new(Default::default());

    let first = QuotaObservation::new("openai", QuotaMetric::RequestsPerMinute)
        .with_limit(100)
        .with_remaining(100);
    service.record_observation(first).await;

    let second = QuotaObservation::new("openai", QuotaMetric::RequestsPerMinute)
        .with_limit(100)
        .with_remaining(42);
    service.record_observation(second).await;

    let state = service.get_quota_state("openai", None).await;
    assert_eq!(state.remaining, Some(42));
}

// ---------------------------------------------------------------------------
// Rate limiting
// ---------------------------------------------------------------------------

#[tokio::test]
async fn rate_limiter_blocks_once_the_minute_budget_is_spent() {
    let service = RateLimitService::new(RateLimitConfig {
        requests_per_minute: 2,
        ..Default::default()
    });

    service.check_rate_limit("k").await.expect("1st allowed");
    service.record_request("k", 1).await;
    service.check_rate_limit("k").await.expect("2nd allowed");
    service.record_request("k", 1).await;

    assert!(
        service.check_rate_limit("k").await.is_err(),
        "3rd request must be rejected"
    );
}

#[tokio::test]
async fn rate_limiter_cooldown_blocks_independent_of_budget() {
    let service = RateLimitService::new(RateLimitConfig::default());
    service.check_rate_limit("k").await.expect("initially allowed");

    service.set_cooldown("k", 60_000).await;
    assert!(service.check_rate_limit("k").await.is_err());
}

// ---------------------------------------------------------------------------
// Registry and routing
// ---------------------------------------------------------------------------

#[test]
fn registry_tracks_registrations_by_provider_id() {
    let mut registry = ProviderRegistry::new();
    assert_eq!(registry.count(), 0);

    registry.register(Arc::new(StubProvider::new("stub", "m")));
    assert_eq!(registry.count(), 1);
    assert!(registry.has_provider("stub"));
    assert!(!registry.has_provider("other"));
    assert!(registry.get("stub").is_some());
    assert!(registry.get("other").is_none());

    assert!(registry.remove("stub").is_some());
    assert_eq!(registry.count(), 0);
}

#[tokio::test]
async fn router_fails_clearly_when_no_provider_is_registered() {
    let router = Router::new(Arc::new(ProviderRegistry::new()));
    let err = match router.route(request("m"), Default::default()).await {
        Ok(_) => panic!("expected routing to fail with no providers registered"),
        Err(e) => e,
    };

    assert_eq!(err.category, ErrorCategory::NotFound);
    assert!(err.message.contains("m"), "error should name the model");
}

#[tokio::test]
async fn router_round_robin_distributes_across_providers() {
    let mut registry = ProviderRegistry::new();
    registry.register(Arc::new(StubProvider::new("a", "m")));
    registry.register(Arc::new(StubProvider::new("b", "m")));

    let router = Router::new(Arc::new(registry)).with_strategy(RoutingStrategy::RoundRobin);

    let mut seen = Vec::new();
    for _ in 0..4 {
        let (provider, _) = router
            .route(request("m"), Default::default())
            .await
            .expect("routes");
        seen.push(provider.provider_id().to_string());
    }

    assert_eq!(seen, ["a", "b", "a", "b"]);
}

// ---------------------------------------------------------------------------
// Fallback orchestration
// ---------------------------------------------------------------------------

#[tokio::test]
async fn fallback_does_not_retry_a_non_retryable_error() {
    struct AlwaysFails;

    #[async_trait]
    impl ProviderAdapter for AlwaysFails {
        fn provider_id(&self) -> &str {
            "failing"
        }

        fn provider(&self) -> &Provider {
            static M: std::sync::OnceLock<Provider> = std::sync::OnceLock::new();
            M.get_or_init(|| {
                Provider::new(ProviderId::Custom("failing".to_string()), "Failing")
                    .with_capabilities(ProviderCapabilities {
                        chat: true,
                        ..Default::default()
                    })
            })
        }

        async fn validate_key(
            &self,
            _api_key: &str,
        ) -> Result<freellmapi_core::domain::KeyValidationResult, ErrorClassification> {
            Ok(freellmapi_core::domain::KeyValidationResult::valid())
        }

        async fn chat_completion(
            &self,
            _request: ProviderRequest,
        ) -> Result<ProviderResponse, ErrorClassification> {
            Err(ErrorClassification::new(
                ErrorCategory::AuthenticationFailed,
                "bad key",
            ))
        }

        async fn stream_chat_completion(
            &self,
            _request: ProviderRequest,
        ) -> Result<freellmapi_core::providers::ProviderStream, ErrorClassification> {
            Err(ErrorClassification::new(
                ErrorCategory::AuthenticationFailed,
                "bad key",
            ))
        }
    }

    let mut registry = ProviderRegistry::new();
    registry.register(Arc::new(AlwaysFails));

    let router = Arc::new(Router::new(Arc::new(registry)));
    let orchestrator = FallbackOrchestrator::new(
        router,
        FallbackConfig {
            max_attempts: 3,
            initial_delay_ms: 1,
            ..Default::default()
        },
    );

    let err = orchestrator
        .execute(request("m"), Default::default())
        .await
        .expect_err("fails");

    assert_eq!(err.category, ErrorCategory::AuthenticationFailed);
}

// ---------------------------------------------------------------------------
// Engine API
// ---------------------------------------------------------------------------

#[tokio::test]
async fn engine_completes_a_request_end_to_end() {
    let mut registry = ProviderRegistry::new();
    registry.register(Arc::new(StubProvider::new("stub", "echo-model")));

    let api = EngineApi::build(Arc::new(registry), EngineConfig::default());

    let response = api
        .chat_completion(request("any-model"))
        .await
        .expect("completes");

    assert_eq!(response.choices.len(), 1);
    assert_eq!(response.choices[0].message.role, MessageRole::Assistant);
    assert_eq!(response.usage.expect("usage").total_tokens, 3);
}

#[tokio::test]
async fn engine_exposes_provider_metadata() {
    let mut registry = ProviderRegistry::new();
    registry.register(Arc::new(StubProvider::new("stub", "m")));

    let api = EngineApi::build(Arc::new(registry), EngineConfig::default());

    let providers = api.providers();
    assert_eq!(providers.len(), 1);
    assert!(providers[0].supports_chat());
    assert!(api.get_provider("stub").is_some());
    assert!(api.get_provider("missing").is_none());
}

#[tokio::test]
async fn engine_shares_one_registry_across_subsystems() {
    let mut registry = ProviderRegistry::new();
    registry.register(Arc::new(StubProvider::new("stub", "m")));

    let api = EngineApi::build(Arc::new(registry), EngineConfig::default());

    // The router and the health service must see the same registration.
    assert_eq!(api.router().chat_provider_count(), 1);
    assert_eq!(api.providers().len(), 1);
}

#[tokio::test]
async fn engine_enforces_the_configured_rate_limit() {
    let api = EngineApi::build(
        Arc::new(ProviderRegistry::new()),
        EngineConfig {
            rate_limit_rpm: 1,
            ..Default::default()
        },
    );

    api.check_rate_limit("k").await.expect("first allowed");
    api.record_request("k", 5).await;
    assert!(api.check_rate_limit("k").await.is_err());
}

// ---------------------------------------------------------------------------
// Adapter construction
// ---------------------------------------------------------------------------

#[test]
fn openai_compat_adapter_exposes_chat_capabilities() {
    let adapter = OpenAiCompatAdapter::new(
        ProviderId::OpenAiCompat,
        "OpenAI Compatible",
        "https://api.openai.com/v1",
    );

    assert_eq!(adapter.provider_id(), "openai-compat");
    assert_eq!(adapter.provider().name, "OpenAI Compatible");
    assert!(adapter.supports_chat());
    assert!(adapter.supports_streaming());
    assert!(adapter.supports_tools());
    assert_eq!(adapter.provider().auth.auth_type, AuthType::Bearer);
    assert_eq!(
        adapter.provider().base_url.as_deref(),
        Some("https://api.openai.com/v1")
    );
}

#[test]
fn openai_compat_adapter_builder_options_apply() {
    let adapter = OpenAiCompatAdapter::new(
        ProviderId::Custom("openrouter".to_string()),
        "OpenRouter",
        "https://openrouter.ai/api/v1",
    )
    .with_timeout(180_000)
    .with_extra_header("HTTP-Referer", "https://example.com");

    assert_eq!(adapter.provider().timeout_ms, 180_000);
    assert_eq!(adapter.provider_id(), "openrouter");
}
