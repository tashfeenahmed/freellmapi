//! Request routing service

use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use crate::domain::{ChatCompletionRequest, ErrorCategory, ErrorClassification, RequestContext};
use crate::providers::{ProviderAdapter, ProviderRegistry, ProviderRequest, ProviderResponse, ProviderStream};
use crate::services::FallbackOrchestrator;

/// Routing strategy used when several providers can serve a request.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum RoutingStrategy {
    /// Always use the first candidate in registry order.
    #[default]
    FirstAvailable,
    /// Rotate through candidates, one per request.
    RoundRobin,
}

/// Router service
pub struct Router {
    registry: Arc<ProviderRegistry>,
    strategy: RoutingStrategy,
    model_routes: HashMap<String, Vec<String>>,
    round_robin_counter: AtomicUsize,
}

impl Router {
    pub fn new(registry: Arc<ProviderRegistry>) -> Self {
        Self {
            registry,
            strategy: RoutingStrategy::default(),
            model_routes: HashMap::new(),
            round_robin_counter: AtomicUsize::new(0),
        }
    }

    pub fn with_strategy(mut self, strategy: RoutingStrategy) -> Self {
        self.strategy = strategy;
        self
    }

    /// Pin a model to an explicit ordered list of provider ids.
    pub fn add_route(&mut self, model: impl Into<String>, providers: Vec<String>) {
        self.model_routes.insert(model.into(), providers);
    }

    /// Number of providers able to serve chat requests.
    pub fn chat_provider_count(&self) -> usize {
        self.registry
            .all_providers()
            .into_iter()
            .filter(|p| p.supports_chat())
            .count()
    }

    /// Resolve which provider should serve this request.
    pub async fn route(
        &self,
        request: ChatCompletionRequest,
        context: RequestContext,
    ) -> Result<(Arc<dyn ProviderAdapter>, ProviderRequest), ErrorClassification> {
        let model_id = request.model.clone();

        let candidates = self.get_candidate_providers(&model_id);

        if candidates.is_empty() {
            return Err(ErrorClassification::new(
                ErrorCategory::NotFound,
                format!("No providers available for model: {}", model_id),
            ));
        }

        let selected = self.select_provider(&candidates, &context)?;

        let provider_request = ProviderRequest {
            request,
            api_key: context.api_key_id.clone().unwrap_or_default(),
            provider_id: selected.provider_id().to_string(),
            model_id,
        };

        Ok((selected, provider_request))
    }

    /// Providers that can serve `model_id`, in priority order.
    fn get_candidate_providers(&self, model_id: &str) -> Vec<Arc<dyn ProviderAdapter>> {
        if let Some(providers) = self.model_routes.get(model_id) {
            return providers
                .iter()
                .filter_map(|p| self.registry.get(p))
                .collect();
        }

        self.registry
            .all_providers()
            .into_iter()
            .filter(|p| p.supports_chat())
            .collect()
    }

    fn select_provider(
        &self,
        candidates: &[Arc<dyn ProviderAdapter>],
        context: &RequestContext,
    ) -> Result<Arc<dyn ProviderAdapter>, ErrorClassification> {
        if candidates.is_empty() {
            return Err(ErrorClassification::new(
                ErrorCategory::NotFound,
                "No candidate providers",
            ));
        }

        // An explicit caller preference always wins when it is a valid candidate.
        if let Some(preferred) = &context.provider_preference {
            if let Some(found) = candidates
                .iter()
                .find(|p| p.provider_id() == preferred.as_str())
            {
                return Ok(found.clone());
            }
        }

        match self.strategy {
            RoutingStrategy::FirstAvailable => Ok(candidates[0].clone()),
            RoutingStrategy::RoundRobin => {
                let idx = self.round_robin_counter.fetch_add(1, Ordering::Relaxed) % candidates.len();
                Ok(candidates[idx].clone())
            }
        }
    }

    /// Execute a request through the router.
    pub async fn execute(
        &self,
        request: ChatCompletionRequest,
        context: RequestContext,
    ) -> Result<ProviderResponse, ErrorClassification> {
        let (provider, provider_request) = self.route(request, context).await?;
        provider.chat_completion(provider_request).await
    }

    /// Execute a streaming request through the router.
    pub async fn execute_stream(
        &self,
        request: ChatCompletionRequest,
        context: RequestContext,
    ) -> Result<ProviderStream, ErrorClassification> {
        let (provider, provider_request) = self.route(request, context).await?;
        provider.stream_chat_completion(provider_request).await
    }
}

/// Convenience constructor: registry -> router -> fallback orchestrator.
pub fn build_orchestrator(
    registry: Arc<ProviderRegistry>,
    strategy: RoutingStrategy,
) -> Arc<FallbackOrchestrator> {
    let router = Arc::new(Router::new(registry).with_strategy(strategy));
    Arc::new(FallbackOrchestrator::new(router, Default::default()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::{
        ChatCompletionRequest, ChatMessage, ErrorCategory, ProviderCapabilities, ProviderId,
        RequestContext,
    };
    use async_trait::async_trait;

    /// Minimal adapter used to exercise routing without any network access.
    struct StubAdapter {
        id: &'static str,
    }

    #[async_trait]
    impl ProviderAdapter for StubAdapter {
        fn provider_id(&self) -> &str {
            self.id
        }

        fn provider(&self) -> crate::domain::Provider {
            unimplemented!("routing tests never inspect provider metadata")
        }

        async fn validate_key(
            &self,
            _api_key: &str,
        ) -> Result<crate::domain::KeyValidationResult, ErrorClassification> {
            Ok(crate::domain::KeyValidationResult::valid())
        }

        async fn chat_completion(
            &self,
            _request: ProviderRequest,
        ) -> Result<ProviderResponse, ErrorClassification> {
            Err(ErrorClassification::new(
                ErrorCategory::InternalError,
                "stub",
            ))
        }

        async fn stream_chat_completion(
            &self,
            _request: ProviderRequest,
        ) -> Result<ProviderStream, ErrorClassification> {
            Err(ErrorClassification::new(
                ErrorCategory::InternalError,
                "stub",
            ))
        }

        fn supports_chat(&self) -> bool {
            true
        }
    }

    fn stub(id: &'static str) -> Arc<dyn ProviderAdapter> {
        Arc::new(StubAdapter { id })
    }

    fn request(model: &str) -> ChatCompletionRequest {
        ChatCompletionRequest::new(model, vec![ChatMessage::user("hi")])
    }

    fn registry_with(ids: &[&'static str]) -> Arc<ProviderRegistry> {
        let mut registry = ProviderRegistry::new();
        for id in ids {
            registry.register(stub(id));
        }
        Arc::new(registry)
    }

    #[tokio::test]
    async fn routes_to_first_candidate_by_default() {
        let router = Router::new(registry_with(&["a", "b"]));
        let (provider, req) = router
            .route(request("m"), RequestContext::new())
            .await
            .expect("routes");
        assert_eq!(provider.provider_id(), "a");
        assert_eq!(req.model_id, "m");
    }

    #[tokio::test]
    async fn errors_when_no_provider_can_serve_chat() {
        let mut registry = ProviderRegistry::new();
        registry.register(Arc::new(NoChatAdapter));
        let router = Router::new(Arc::new(registry));
        let err = router
            .route(request("m"), RequestContext::new())
            .await
            .expect_err("no candidates");
        assert_eq!(err.category, ErrorCategory::NotFound);
    }

    #[tokio::test]
    async fn honours_explicit_model_route() {
        let mut registry = ProviderRegistry::new();
        registry.register(stub("a"));
        registry.register(stub("b"));

        let mut router = Router::new(Arc::new(registry));
        router.add_route("special", vec!["b".to_string()]);

        let (provider, _) = router
            .route(request("special"), RequestContext::new())
            .await
            .expect("routes");
        assert_eq!(provider.provider_id(), "b");
    }

    #[tokio::test]
    async fn round_robin_rotates() {
        let router = Router::new(registry_with(&["a", "b"])).with_strategy(RoutingStrategy::RoundRobin);

        let mut seen = Vec::new();
        for _ in 0..4 {
            let (provider, _) = router
                .route(request("m"), RequestContext::new())
                .await
                .expect("routes");
            seen.push(provider.provider_id().to_string());
        }
        assert_eq!(seen, ["a", "b", "a", "b"]);
    }

    #[tokio::test]
    async fn caller_preference_overrides_strategy() {
        let router = Router::new(registry_with(&["a", "b"]));
        let context = RequestContext::new().with_provider_preference("b");
        let (provider, _) = router
            .route(request("m"), context)
            .await
            .expect("routes");
        assert_eq!(provider.provider_id(), "b");
    }

    struct NoChatAdapter;

    #[async_trait]
    impl ProviderAdapter for NoChatAdapter {
        fn provider_id(&self) -> &str {
            "nochat"
        }

        fn provider(&self) -> crate::domain::Provider {
            unimplemented!()
        }

        async fn validate_key(
            &self,
            _api_key: &str,
        ) -> Result<crate::domain::KeyValidationResult, ErrorClassification> {
            Ok(crate::domain::KeyValidationResult::valid())
        }

        async fn chat_completion(
            &self,
            _request: ProviderRequest,
        ) -> Result<ProviderResponse, ErrorClassification> {
            Err(ErrorClassification::new(ErrorCategory::InternalError, "stub"))
        }

        async fn stream_chat_completion(
            &self,
            _request: ProviderRequest,
        ) -> Result<ProviderStream, ErrorClassification> {
            Err(ErrorClassification::new(ErrorCategory::InternalError, "stub"))
        }

        fn capabilities(&self) -> &ProviderCapabilities {
            static CAPS: ProviderCapabilities = ProviderCapabilities {
                chat: false,
                streaming: false,
                tools: false,
                vision: false,
                embeddings: false,
                media: false,
                keyless: false,
                quota_probe: false,
                key_validation: false,
                key_polling: false,
            };
            &CAPS
        }
    }

    #[test]
    fn provider_id_display_matches_as_str() {
        let id = ProviderId::OpenAiCompat;
        assert_eq!(id.to_string(), id.as_str());
    }
}
