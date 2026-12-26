//! Engine API - public interface for external consumers
//!
//! This is the single entry point every adapter (Tauri, HTTP, CLI) talks to.
//! Use [`EngineApi::build`] to wire a complete engine around one provider
//! registry; constructing the fields by hand risks ending up with several
//! disconnected registries.

use std::sync::Arc;

use crate::domain::{
    ChatCompletionRequest, ChatCompletionResponse, ErrorClassification, Provider, ProviderHealth,
    QuotaState,
};
use crate::providers::{ProviderRegistry, ProviderStream};
use crate::services::{
    FallbackConfig, FallbackOrchestrator, HealthConfig, HealthService, QuotaConfig, QuotaService,
    RateLimitConfig, RateLimitService, Router, RoutingStrategy,
};

/// Engine configuration
#[derive(Debug, Clone)]
pub struct EngineConfig {
    pub routing_strategy: RoutingStrategy,
    pub fallback_max_attempts: u32,
    pub rate_limit_rpm: u32,
    pub health_check_interval_seconds: u64,
}

impl Default for EngineConfig {
    fn default() -> Self {
        Self {
            routing_strategy: RoutingStrategy::default(),
            fallback_max_attempts: 3,
            rate_limit_rpm: 120,
            health_check_interval_seconds: 300,
        }
    }
}

/// Engine API - main public interface
pub struct EngineApi {
    registry: Arc<ProviderRegistry>,
    router: Arc<Router>,
    fallback: Arc<FallbackOrchestrator>,
    rate_limit: Arc<RateLimitService>,
    quota: Arc<QuotaService>,
    health: Arc<HealthService>,
}

impl EngineApi {
    /// Wire a complete engine around `registry`.
    ///
    /// The same `Arc<ProviderRegistry>` is shared by the router, the health
    /// service and this API, so registering a provider is immediately visible
    /// to every subsystem.
    pub fn build(registry: Arc<ProviderRegistry>, config: EngineConfig) -> Arc<Self> {
        let router = Arc::new(
            Router::new(registry.clone()).with_strategy(config.routing_strategy),
        );

        let fallback = Arc::new(FallbackOrchestrator::new(
            router.clone(),
            FallbackConfig {
                max_attempts: config.fallback_max_attempts,
                ..Default::default()
            },
        ));

        let rate_limit = Arc::new(RateLimitService::new(RateLimitConfig {
            requests_per_minute: config.rate_limit_rpm,
            ..Default::default()
        }));

        let quota = Arc::new(QuotaService::new(QuotaConfig::default()));

        let health = Arc::new(HealthService::new(
            registry.clone(),
            HealthConfig {
                check_interval_seconds: config.health_check_interval_seconds,
                ..Default::default()
            },
        ));

        Arc::new(Self {
            registry,
            router,
            fallback,
            rate_limit,
            quota,
            health,
        })
    }

    /// Access the underlying router.
    pub fn router(&self) -> &Arc<Router> {
        &self.router
    }

    /// Execute a chat completion request.
    ///
    /// The request's own [`crate::domain::RequestContext`] is honoured when
    /// present, so caller preferences survive the trip through the engine.
    pub async fn chat_completion(
        &self,
        request: ChatCompletionRequest,
    ) -> Result<ChatCompletionResponse, ErrorClassification> {
        let context = request.context.clone().unwrap_or_default();
        // The orchestrator returns the provider envelope; callers of EngineApi
        // want the normalized completion itself.
        self.fallback
            .execute(request, context)
            .await
            .map(|response| response.response)
    }

    /// Execute a streaming chat completion request.
    pub async fn stream_chat_completion(
        &self,
        request: ChatCompletionRequest,
    ) -> Result<ProviderStream, ErrorClassification> {
        let context = request.context.clone().unwrap_or_default();
        self.fallback.execute_stream(request, context).await
    }

    /// All registered providers.
    pub fn providers(&self) -> Vec<Provider> {
        self.registry
            .all_providers()
            .into_iter()
            .map(|p| p.provider().clone())
            .collect()
    }

    /// A single provider by id.
    pub fn get_provider(&self, provider_id: &str) -> Option<Provider> {
        self.registry
            .get(provider_id)
            .map(|p| p.provider().clone())
    }

    /// Quota state for a provider/model pair.
    pub async fn get_quota(&self, provider: &str, model: Option<&str>) -> QuotaState {
        self.quota.get_quota_state(provider, model).await
    }

    /// Record a quota observation reported by a provider.
    pub async fn record_quota(&self, observation: crate::domain::QuotaObservation) {
        self.quota.record_observation(observation).await;
    }

    /// Health status for one provider.
    pub async fn get_health(&self, provider_id: &str) -> Option<ProviderHealth> {
        self.health.get_health(provider_id).await
    }

    /// Health status for every provider.
    pub async fn get_all_health(&self) -> Vec<ProviderHealth> {
        self.health.get_all_health().await
    }

    /// Check a key against the configured rate limit.
    pub async fn check_rate_limit(&self, key_id: &str) -> Result<(), String> {
        self.rate_limit.check_rate_limit(key_id).await
    }

    /// Record a request against a key's rate-limit budget.
    pub async fn record_request(&self, key_id: &str, tokens: u32) {
        self.rate_limit.record_request(key_id, tokens).await
    }
}

#[cfg(test)]
mod tests {
    use crate::domain::{ChatMessage, ErrorCategory, QuotaMetric, QuotaObservation};
    use crate::providers::{ProviderAdapter, ProviderRequest, ProviderResponse};
    use super::*;

    struct EchoAdapter;

    #[async_trait::async_trait]
    impl ProviderAdapter for EchoAdapter {
        fn provider_id(&self) -> &str {
            "echo"
        }

        fn provider(&self) -> &Provider {
            static PROVIDER: std::sync::OnceLock<Provider> = std::sync::OnceLock::new();
            PROVIDER.get_or_init(|| {
                Provider::new(crate::domain::ProviderId::Custom("echo".to_string()), "Echo")
                    .with_capabilities(crate::domain::ProviderCapabilities {
                        chat: true,
                        streaming: true,
                        ..Default::default()
                    })
                    .with_base_url("https://example.invalid/v1")
            })
        }

        async fn validate_key(
            &self,
            _api_key: &str,
        ) -> Result<crate::domain::KeyValidationResult, ErrorClassification> {
            Ok(crate::domain::KeyValidationResult::valid())
        }

        async fn chat_completion(
            &self,
            request: ProviderRequest,
        ) -> Result<ProviderResponse, ErrorClassification> {
            Ok(ProviderResponse {
                response: ChatCompletionResponse {
                    id: "echo-1".to_string(),
                    object: "chat.completion".to_string(),
                    created: 0,
                    model: request.model_id.clone(),
                    choices: vec![crate::domain::Choice {
                        index: 0,
                        message: ChatMessage::assistant("pong"),
                        finish_reason: Some("stop".to_string()),
                    }],
                    usage: None,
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
        ) -> Result<ProviderStream, ErrorClassification> {
            Err(ErrorClassification::new(
                ErrorCategory::InternalError,
                "streaming not implemented in the test double",
            ))
        }
    }

    fn engine() -> Arc<EngineApi> {
        let mut registry = ProviderRegistry::new();
        registry.register(Arc::new(EchoAdapter));
        EngineApi::build(Arc::new(registry), EngineConfig::default())
    }

    #[tokio::test]
    async fn engine_routes_to_the_registered_provider() {
        let api = engine();
        let request = ChatCompletionRequest::new("any-model", vec![ChatMessage::user("ping")]);

        let response = api.chat_completion(request).await.expect("completes");
        assert_eq!(response.choices.len(), 1);
        assert_eq!(response.model, "any-model");
    }

    #[tokio::test]
    async fn engine_exposes_registered_providers() {
        let api = engine();
        let providers = api.providers();
        assert_eq!(providers.len(), 1);
        assert_eq!(providers[0].id.as_str(), "echo");
    }

    #[tokio::test]
    async fn engine_errors_when_no_provider_is_registered() {
        let api = EngineApi::build(Arc::new(ProviderRegistry::new()), EngineConfig::default());
        let request = ChatCompletionRequest::new("m", vec![ChatMessage::user("x")]);

        let err = api.chat_completion(request).await.expect_err("fails");
        assert_eq!(err.category, ErrorCategory::NotFound);
    }

    #[tokio::test]
    async fn engine_records_and_reads_quota() {
        let api = engine();
        let observation = QuotaObservation::new("echo", QuotaMetric::RequestsPerMinute)
            .with_limit(100)
            .with_remaining(75);

        api.record_quota(observation).await;

        let quota = api.get_quota("echo", None).await;
        assert_eq!(quota.limit, Some(100));
        assert_eq!(quota.remaining, Some(75));
    }

    #[tokio::test]
    async fn engine_enforces_rate_limit_budget() {
        let api = EngineApi::build(
            Arc::new(ProviderRegistry::new()),
            EngineConfig {
                rate_limit_rpm: 1,
                ..Default::default()
            },
        );

        api.check_rate_limit("k1").await.expect("first request allowed");
        api.record_request("k1", 10).await;
        assert!(api.check_rate_limit("k1").await.is_err(), "second request blocked");
    }
}
