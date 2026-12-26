//! Provider adapter interface

use async_trait::async_trait;
use futures::Stream;
use std::pin::Pin;

use crate::domain::{
    ChatCompletionChunk, ChatCompletionRequest, ChatCompletionResponse, ErrorClassification,
    KeyValidationResult, Provider, QuotaObservation,
};

/// Provider request wrapper
#[derive(Debug, Clone)]
pub struct ProviderRequest {
    pub request: ChatCompletionRequest,
    pub api_key: String,
    pub provider_id: String,
    pub model_id: String,
}

/// Provider response wrapper
#[derive(Debug, Clone)]
pub struct ProviderResponse {
    pub response: ChatCompletionResponse,
    pub provider_id: String,
    pub model_id: String,
    pub quota_observations: Vec<QuotaObservation>,
}

/// Streaming response type.
///
/// Yields already-normalized [`ChatCompletionChunk`] values, so every adapter
/// is responsible for translating its own wire format into the common shape.
pub type ProviderStream =
    Pin<Box<dyn Stream<Item = Result<ChatCompletionChunk, ErrorClassification>> + Send>>;

/// Provider adapter trait
#[async_trait]
pub trait ProviderAdapter: Send + Sync {
    /// Get the provider identifier
    fn provider_id(&self) -> &str;

    /// Get the provider metadata
    fn provider(&self) -> &Provider;

    /// Validate an API key
    async fn validate_key(&self, api_key: &str) -> Result<KeyValidationResult, ErrorClassification>;

    /// Execute a chat completion request
    async fn chat_completion(
        &self,
        request: ProviderRequest,
    ) -> Result<ProviderResponse, ErrorClassification>;

    /// Execute a streaming chat completion request
    async fn stream_chat_completion(
        &self,
        request: ProviderRequest,
    ) -> Result<ProviderStream, ErrorClassification>;

    /// Fetch quota information
    async fn fetch_quota(
        &self,
        _api_key: &str,
    ) -> Result<Vec<QuotaObservation>, ErrorClassification> {
        Ok(vec![])
    }

    /// Get available models
    async fn list_models(
        &self,
        _api_key: &str,
    ) -> Result<Vec<String>, ErrorClassification> {
        Ok(vec![])
    }

    /// Get provider capabilities
    fn capabilities(&self) -> &crate::domain::ProviderCapabilities {
        &self.provider().capabilities
    }

    /// Check if provider supports chat
    fn supports_chat(&self) -> bool {
        self.capabilities().chat
    }

    /// Check if provider supports streaming
    fn supports_streaming(&self) -> bool {
        self.capabilities().streaming
    }

    /// Check if provider supports tools
    fn supports_tools(&self) -> bool {
        self.capabilities().tools
    }

    /// Check if provider is keyless
    fn is_keyless(&self) -> bool {
        self.capabilities().keyless
    }
}

/// Builder for [`ProviderRequest`]
pub struct ProviderRequestBuilder {
    request: ProviderRequest,
}

impl ProviderRequestBuilder {
    pub fn new(
        request: ChatCompletionRequest,
        api_key: impl Into<String>,
        provider_id: impl Into<String>,
        model_id: impl Into<String>,
    ) -> Self {
        Self {
            request: ProviderRequest {
                request,
                api_key: api_key.into(),
                provider_id: provider_id.into(),
                model_id: model_id.into(),
            },
        }
    }

    pub fn build(self) -> ProviderRequest {
        self.request
    }
}
