//! Fallback orchestration service

use std::sync::Arc;
use std::time::Duration;
use tokio::time::sleep;

use crate::domain::{
    ChatCompletionRequest, ErrorCategory, ErrorClassification, RequestContext, RetryPolicy,
};
use crate::providers::{ProviderResponse, ProviderStream};
use crate::services::Router;

/// Fallback configuration
#[derive(Debug, Clone)]
pub struct FallbackConfig {
    pub max_attempts: u32,
    pub initial_delay_ms: u64,
    pub max_delay_ms: u64,
    pub backoff_multiplier: f64,
    pub retry_on_server_error: bool,
    pub retry_on_timeout: bool,
    pub retry_on_network_error: bool,
    pub retry_on_rate_limit: bool,
}

impl Default for FallbackConfig {
    fn default() -> Self {
        Self {
            max_attempts: 3,
            initial_delay_ms: 1000,
            max_delay_ms: 30000,
            backoff_multiplier: 2.0,
            retry_on_server_error: true,
            retry_on_timeout: true,
            retry_on_network_error: true,
            retry_on_rate_limit: false,
        }
    }
}

/// Fallback orchestrator
pub struct FallbackOrchestrator {
    router: Arc<Router>,
    config: FallbackConfig,
    retry_policy: RetryPolicy,
}

impl FallbackOrchestrator {
    pub fn new(router: Arc<Router>, config: FallbackConfig) -> Self {
        let retry_policy = RetryPolicy {
            max_attempts: config.max_attempts,
            initial_delay_ms: config.initial_delay_ms,
            max_delay_ms: config.max_delay_ms,
            backoff_multiplier: config.backoff_multiplier,
            jitter: true,
        };

        Self {
            router,
            config,
            retry_policy,
        }
    }

    /// Execute request with fallback
    pub async fn execute(
        &self,
        request: ChatCompletionRequest,
        context: RequestContext,
    ) -> Result<ProviderResponse, ErrorClassification> {
        let mut last_error = None;
        let mut attempt = 0;

        while self.retry_policy.should_retry(attempt) {
            attempt += 1;

            // Calculate delay before retry
            if attempt > 1 {
                let delay = self.retry_policy.delay_for_attempt(attempt - 1);
                sleep(Duration::from_millis(delay)).await;
            }

            // Try to execute request
            match self.router.execute(request.clone(), context.clone()).await {
                Ok(response) => return Ok(response),
                Err(error) => {
                    last_error = Some(error.clone());
                    
                    // Check if we should retry
                    if !self.should_retry(&error) {
                        return Err(error);
                    }
                }
            }
        }

        // All retries exhausted
        Err(last_error.unwrap_or_else(|| {
            ErrorClassification::new(
                ErrorCategory::InternalError,
                "All retry attempts exhausted"
            )
        }))
    }

    /// Execute streaming request with fallback
    pub async fn execute_stream(
        &self,
        request: ChatCompletionRequest,
        context: RequestContext,
    ) -> Result<ProviderStream, ErrorClassification> {
        let mut last_error = None;
        let mut attempt = 0;

        while self.retry_policy.should_retry(attempt) {
            attempt += 1;

            // Calculate delay before retry
            if attempt > 1 {
                let delay = self.retry_policy.delay_for_attempt(attempt - 1);
                sleep(Duration::from_millis(delay)).await;
            }

            // Try to execute streaming request
            match self.router.execute_stream(request.clone(), context.clone()).await {
                Ok(stream) => return Ok(stream),
                Err(error) => {
                    last_error = Some(error.clone());
                    
                    // Check if we should retry
                    if !self.should_retry(&error) {
                        return Err(error);
                    }
                }
            }
        }

        // All retries exhausted
        Err(last_error.unwrap_or_else(|| {
            ErrorClassification::new(
                ErrorCategory::InternalError,
                "All retry attempts exhausted"
            )
        }))
    }

    /// Check if error should be retried
    fn should_retry(&self, error: &ErrorClassification) -> bool {
        if !error.retryable {
            return false;
        }

        match error.category {
            ErrorCategory::ServerError => self.config.retry_on_server_error,
            ErrorCategory::Timeout => self.config.retry_on_timeout,
            ErrorCategory::NetworkError => self.config.retry_on_network_error,
            ErrorCategory::RateLimit => self.config.retry_on_rate_limit,
            _ => false,
        }
    }
}
